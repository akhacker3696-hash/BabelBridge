/**
 * Socket.IO transport (docs/06 §3, 02-RULES §8).
 *
 * Handlers validate, call a service, ack. Membership and ordering live in the services.
 * The ack is sent after persistence and before any broadcast or translation work.
 */

import type { Server as HttpServer } from 'node:http';
import {
  AppError,
  DeleteMessageSchema,
  EditMessageSchema,
  ERROR_MESSAGES,
  JoinRoomSchema,
  LeaveRoomSchema,
  PresenceHeartbeatSchema,
  ReadRoomSchema,
  SendMessageSchema,
  TranslateMessageSchema,
  TypingSchema,
  formatIssues,
  type Ack,
  type ClientToServerEvents,
  type ErrorCode,
  type InterServerEvents,
  type MessageDto,
  type ServerToClientEvents,
  type SocketData,
} from '@babelbridge/shared';
import { Server } from 'socket.io';
import { ZodError } from 'zod';
import type { TokenService } from '../auth/tokens.js';
import type { AppConfig } from '../config.js';
import { allowedOrigins } from '../http/origins.js';
import type { Logger } from '../logger.js';
import type { MessageService } from '../services/messages.js';
import { clientIp } from '../security/client-ip.js';
import { assertWithinLimit, createRateLimiter, type RateLimiter } from '../security/rate-limit.js';
import type { MessageTranslationService } from '../services/message-translation.js';
import type { RoomService } from '../services/rooms.js';
import { createTranslationRetryQueue } from '../translation/retry.js';
import type { TranslationService } from '../translation/service.js';
import type { InFlightTracker } from '../util/in-flight.js';
import type { RoomEvictionHub } from './eviction.js';
import { PRESENCE_TTL_MS, createMemoryPresence, type PresencePort } from './presence.js';

export type ChatServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

/**
 * The multi-node seam: P3 passes the Redis adapter factory here. Keeping it a
 * parameter means adding nodes is a switch, not a rewrite of the handlers.
 */
export type RealtimeAdapterFactory = (io: ChatServer) => Promise<void>;

export type RealtimeDeps = {
  readonly httpServer: HttpServer;
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly tokens: TokenService;
  readonly rooms: RoomService;
  readonly messages: MessageService;
  readonly translation: TranslationService;
  /** On-demand `message:translate` (FR-20). */
  readonly messageTranslation: MessageTranslationService;
  /** Overridable so tests can drive the clock; one instance per process by default. */
  readonly presence?: PresencePort;
  /** Lets a REST leave evict that user's sockets (docs/06 §2.8, FR-08). */
  readonly eviction?: RoomEvictionHub;
  readonly adapterFactory?: RealtimeAdapterFactory;
  /** Background retry backoff (FR-19); tests shorten it. Defaults to `RETRY_DELAYS_MS`. */
  readonly retryDelaysMs?: readonly number[];
  /** Shared with the HTTP layer so a caller cannot double their allowance (C-08). */
  readonly rateLimiter?: RateLimiter;
  /** Lets shutdown wait for a send that is already persisting (NFR-11). */
  readonly inFlight?: InFlightTracker;
};

export type RealtimeHandle = {
  readonly io: ChatServer;
  close(): Promise<void>;
};

/** RT5: these are the only two room naming conventions. */
export function roomKey(roomId: string): string {
  return `room:${roomId}`;
}

export function userKey(userId: string): string {
  return `user:${userId}`;
}

/** Carries a machine-readable reason to `connect_error` without leaking a message. */
class AuthHandshakeError extends Error {
  readonly data: { readonly code: ErrorCode };

  constructor(code: ErrorCode) {
    super(code);
    this.name = 'AuthHandshakeError';
    this.data = { code };
  }
}

function extractToken(auth: unknown): string {
  if (typeof auth !== 'object' || auth === null) return '';
  const token = (auth as Record<string, unknown>).token;
  return typeof token === 'string' ? token : '';
}

/** Every failure caused by an event leaves through that event's ack (02-RULES §6). */
function failure(error: unknown, logger: Logger): Ack<never> {
  if (error instanceof ZodError) {
    return {
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: ERROR_MESSAGES.VALIDATION_ERROR,
        details: { issues: formatIssues(error) },
      },
    };
  }

  if (error instanceof AppError) {
    if (error.httpStatus >= 500) {
      logger.error('socket.handler_failed', { code: error.code });
    }
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    };
  }

  logger.error('socket.unhandled', {
    detail: error instanceof Error ? error.message : 'unknown error',
  });
  return { ok: false, error: { code: 'INTERNAL', message: ERROR_MESSAGES.INTERNAL } };
}

export async function attachRealtime(deps: RealtimeDeps): Promise<RealtimeHandle> {
  const origins = allowedOrigins(deps.config.appOrigin, deps.config.appEnv);
  const io: ChatServer = new Server(deps.httpServer, {
    path: '/socket.io',
    // Explicit origin list, never `*` (C-18, AI9).
    cors: {
      origin: origins,
      methods: ['GET', 'POST'],
    },
    // The cors option only guards HTTP polling. Browsers send Origin on the WebSocket
    // upgrade too, so check it here as well; a client with no Origin header (native
    // tools, server tests) still has to present a valid token.
    allowRequest: (req, callback) => {
      const origin = req.headers.origin;
      if (origin === undefined || origins.includes(origin)) callback(null, true);
      else callback('origin not allowed', false);
    },
    maxHttpBufferSize: 32 * 1024,
  });

  const presence = deps.presence ?? createMemoryPresence();
  const rateLimiter = deps.rateLimiter ?? createRateLimiter({ limits: deps.config.rateLimits });

  /**
   * A failed language is retried out of band (FR-19). The retry only ever emits a
   * follow-up translation for an existing message — it never inserts a message row, so
   * a recovery can never duplicate the message. Delays are injected so a test can watch
   * a recovery without waiting a real minute.
   */
  const translationRetry = createTranslationRetryQueue({
    translation: deps.translation,
    logger: deps.logger,
    ...(deps.retryDelaysMs === undefined ? {} : { delaysMs: deps.retryDelaysMs }),
    deliver: ({ messageId, roomId, targetLang, translation }) => {
      io.to(roomKey(roomId)).emit('message:translated', {
        messageId,
        roomId,
        translations: { [targetLang]: translation },
      });
    },
  });

  /**
   * Presence is a full snapshot, never a delta (docs/06 §3.4). It is built from the room's
   * membership, not from the caller's, so a leave can broadcast it to the people who
   * stayed (a caller who just left is no longer allowed to read the member list).
   */
  const emitPresence = async (roomId: string): Promise<void> => {
    try {
      const members = await deps.rooms.listMembers(roomId);
      io.to(roomKey(roomId)).emit('presence:update', {
        roomId,
        members: presence.snapshot(roomId, members),
      });
    } catch (error) {
      // Presence is cosmetic: a failed snapshot must not break joins or sends.
      deps.logger.warn('presence.snapshot_failed', {
        roomId,
        detail: error instanceof Error ? error.message.slice(0, 120) : 'unknown error',
      });
    }
  };

  /**
   * A REST leave removes membership; this removes the sockets. Without it the tab keeps
   * receiving `message:new` until it closes, which is a leak of a room the user left.
   */
  deps.eviction?.bind(async (roomId, userId) => {
    const sockets = await io.in(userKey(userId)).fetchSockets();
    const displayName = sockets[0]?.data.user.displayName ?? '';

    for (const remote of sockets) {
      presence.leave(roomId, userId, remote.id);
      remote.leave(roomKey(roomId));
    }
    presence.clearTyping(roomId, userId);

    if (displayName !== '') {
      io.to(roomKey(roomId)).except(userKey(userId)).emit('typing:update', {
        roomId,
        userId,
        displayName,
        isTyping: false,
      });
    }

    await emitPresence(roomId);
  });

  if (deps.adapterFactory !== undefined) await deps.adapterFactory(io);

  io.use((socket, next) => {
    void (async () => {
      try {
        // Before the token: a handshake flood should not cost a JWT verification each.
        const decision = rateLimiter.check(
          'connect',
          clientIp(
            socket.handshake.address,
            socket.handshake.headers['x-forwarded-for'],
            deps.config.trustProxy,
          ),
        );
        if (!decision.allowed) {
          throw new AppError('RATE_LIMITED', undefined, {
            retryAfterMs: decision.retryAfterMs,
          });
        }
        socket.data.user = await deps.tokens.verify(extractToken(socket.handshake.auth));
        next();
      } catch (error) {
        next(new AuthHandshakeError(error instanceof AppError ? error.code : 'AUTH_INVALID'));
      }
    })();
  });

  io.on('connection', (socket) => {
    const user = socket.data.user;
    const logger = deps.logger.child({ socketId: socket.id, userId: user.id });
    logger.info('socket.connected', {});

    /** Rooms this socket is actually in, so disconnect can release each one (FR-31). */
    const joinedRooms = new Set<string>();

    /**
     * After the ack and the broadcast: fan out, persist, then emit one
     * `message:translated` per message with every language that resolved (docs/06 §3.4).
     * Failures ride along in `failed`, and the original has already been delivered.
     */
    const deliverTranslations = async (input: {
      message: MessageDto;
      sourceLang: string;
      roomId: string;
    }): Promise<void> => {
      try {
        const result = await deps.translation.translateForRoom({
          messageId: input.message.id,
          text: input.message.text,
          sourceLang: input.sourceLang,
          roomId: input.roomId,
          // `user` is the socket's sender: they are the one whose message causes the calls.
          authorId: user.id,
          authorIsGuest: user.isGuest,
          // Long messages reach the reader sentence by sentence (FR-48). The final event
          // below still carries the whole text, so a lost partial only costs a wait.
          onPartial: (targetLang, text) => {
            io.to(roomKey(input.roomId)).emit('message:partial', {
              messageId: input.message.id,
              roomId: input.roomId,
              targetLang,
              text,
            });
          },
        });

        const hasTranslations = Object.keys(result.translations).length > 0;
        const hasFailures = Object.keys(result.failed).length > 0;
        if (!hasTranslations && !hasFailures) return;

        io.to(roomKey(input.roomId)).emit('message:translated', {
          messageId: input.message.id,
          roomId: input.roomId,
          translations: result.translations,
          ...(hasFailures ? { failed: result.failed } : {}),
        });

        // Failures are not the end of the story: the reader keeps the original and a
        // background attempt may still fill in the translation (FR-19).
        for (const [targetLang, failure] of Object.entries(result.failed)) {
          translationRetry.enqueueFailure({
            messageId: input.message.id,
            roomId: input.roomId,
            text: input.message.text,
            sourceLang: input.sourceLang,
            targetLang,
            authorId: user.id,
            authorIsGuest: user.isGuest,
            code: failure.code,
          });
        }

        // The author is the spender, so every tab of theirs hears about the cap (FR-28).
        if (result.warning !== null) {
          io.to(userKey(user.id)).emit('usage:warning', result.warning);
        }
      } catch (error) {
        // A provider problem is not a send failure (FR-19): the message is already out.
        logger.warn('translation.dispatch_failed', {
          messageId: input.message.id,
          roomId: input.roomId,
          detail: error instanceof Error ? error.message.slice(0, 120) : 'unknown error',
        });
      }
    };

    socket.on('room:join', (payload, ack) => {
      void (async () => {
        try {
          const input = JoinRoomSchema.parse(payload);
          // Membership first: a non-member must never enter the socket room (RT4).
          const { room, members } = await deps.rooms.getForMember(user.id, input.roomId);
          const history = await deps.messages.backfill(
            user.id,
            input.roomId,
            input.sinceSeq ?? null,
            user.language,
          );

          await socket.join(roomKey(input.roomId));
          await socket.join(userKey(user.id));
          joinedRooms.add(input.roomId);
          presence.enter(input.roomId, user.id, socket.id);

          ack({
            ok: true,
            data: { room, members, messages: history.messages, lastSeq: history.lastSeq },
          });

          // After the ack: the joiner's first render must not wait on presence.
          void emitPresence(input.roomId);
          for (const typer of presence.typers(input.roomId, user.id)) {
            socket.emit('typing:update', {
              roomId: input.roomId,
              userId: typer.userId,
              displayName: typer.displayName,
              isTyping: true,
            });
          }
          logger.info('room.joined', { roomId: input.roomId, sinceSeq: input.sinceSeq ?? null });
        } catch (error) {
          ack(failure(error, logger));
        }
      })();
    });

    socket.on('room:leave', (payload, ack) => {
      void (async () => {
        try {
          const input = LeaveRoomSchema.parse(payload);
          await deps.messages.requireMember(user.id, input.roomId);
          await socket.leave(roomKey(input.roomId));
          joinedRooms.delete(input.roomId);
          presence.leave(input.roomId, user.id, socket.id);
          presence.clearTyping(input.roomId, user.id);
          ack({ ok: true, data: { left: true } });

          // Leaving stops every event for that room, presence included (FR-08).
          void emitPresence(input.roomId);
          logger.info('room.left', { roomId: input.roomId });
        } catch (error) {
          ack(failure(error, logger));
        }
      })();
    });

    /** `typing:start` / `typing:stop` (FR-32). Never echoed back to the typist. */
    const onTyping = (isTyping: boolean) => (payload: unknown, ack: (response: Ack<{ ok: true }>) => void) => {
      void (async () => {
        try {
          const input = TypingSchema.parse(payload);
          await deps.messages.requireMember(user.id, input.roomId);

          const shouldBroadcast = presence.setTyping({
            roomId: input.roomId,
            userId: user.id,
            displayName: user.displayName,
            isTyping,
          });
          ack({ ok: true, data: { ok: true } });

          if (shouldBroadcast) {
            io.to(roomKey(input.roomId))
              .except(userKey(user.id))
              .emit('typing:update', {
                roomId: input.roomId,
                userId: user.id,
                displayName: user.displayName,
                isTyping,
              });
          }
        } catch (error) {
          ack(failure(error, logger));
        }
      })();
    };

    socket.on('typing:start', onTyping(true));
    socket.on('typing:stop', onTyping(false));

    /** Refreshes the 30 s presence TTL; sent every 15 s while the tab is visible (FR-31). */
    socket.on('presence:heartbeat', (payload, ack) => {
      void (async () => {
        try {
          const input = PresenceHeartbeatSchema.parse(payload);
          await deps.messages.requireMember(user.id, input.roomId);

          // A heartbeat also re-registers presence after a sweep, so one missed beat
          // never leaves a member invisible until they reload.
          presence.enter(input.roomId, user.id, socket.id);
          presence.heartbeat(input.roomId, user.id);
          ack({ ok: true, data: { ttlSec: Math.round(PRESENCE_TTL_MS / 1000) } });
        } catch (error) {
          ack(failure(error, logger));
        }
      })();
    });

    /**
     * Phase 6.7 — "seen" markers. A member reports the newest `seq` they have read; the
     * server clamps it to the room and stores it monotonically, then tells the others.
     * Never echoed to the reader's own sockets, who already know.
     */
    socket.on('room:read', (payload, ack) => {
      void (async () => {
        try {
          const input = ReadRoomSchema.parse(payload);
          const upToSeq = await deps.rooms.markRead(user.id, input.roomId, input.upToSeq);
          ack({ ok: true, data: { upToSeq } });

          io.to(roomKey(input.roomId)).except(userKey(user.id)).emit('room:read', {
            roomId: input.roomId,
            userId: user.id,
            upToSeq,
          });
        } catch (error) {
          ack(failure(error, logger));
        }
      })();
    });

    /** On-demand single-message translation, used by the per-message language switch. */
    socket.on('message:translate', (payload, ack) => {
      void (async () => {
        try {
          const input = TranslateMessageSchema.parse(payload);
          // One message can be re-read in many languages; that is a paid call each time.
          assertWithinLimit(rateLimiter, 'translate', user.id);
          const result = await deps.messageTranslation.translate(user, input);
          ack({ ok: true, data: result });
          logger.info('message.translated_on_demand', {
            messageId: input.messageId,
            targetLang: input.targetLang,
            status: result.status,
          });
        } catch (error) {
          ack(failure(error, logger));
        }
      })();
    });

    socket.on('message:send', (payload, ack) => {
      void (async () => {
        try {
          const input = SendMessageSchema.parse(payload);
          // Per sender, then per room: one loud member must not silence the room, and a
          // room full of members must not be able to push past the room's own ceiling.
          assertWithinLimit(rateLimiter, 'send', user.id);
          assertWithinLimit(rateLimiter, 'roomMessage', input.roomId);

          // Registered for the drain: this is the one operation a SIGTERM must not cut
          // off, because the client would keep the message as "sending" forever.
          const done = deps.inFlight?.begin();
          const outcome = await deps.messages.send(user, input).finally(() => done?.());

          // Ack first (RT9): the sender has its row and can reconcile, and nothing
          // here waits on translation, which does not exist yet.
          ack({
            ok: true,
            data: {
              messageId: outcome.messageId,
              seq: outcome.seq,
              serverAt: outcome.serverAt,
              duplicate: outcome.duplicate,
            },
          });

          if (!outcome.duplicate) {
            // Sending ends typing immediately (FR-32); the TTL is only a safety net.
            if (presence.clearTyping(input.roomId, user.id)) {
              io.to(roomKey(input.roomId))
                .except(userKey(user.id))
                .emit('typing:update', {
                  roomId: input.roomId,
                  userId: user.id,
                  displayName: user.displayName,
                  isTyping: false,
                });
            }

            // `socket.to` excludes the emitting socket; its other tabs still receive it.
            socket.to(roomKey(input.roomId)).emit('message:new', { message: outcome.message });

            // Deliberately not awaited: the ack is already sent, so a slow provider can
            // never make chat feel slow (RT9, ADR-002).
            void deliverTranslations({
              message: outcome.message,
              sourceLang: user.language,
              roomId: input.roomId,
            });
          }
        } catch (error) {
          ack(failure(error, logger));
        }
      })();
    });

    /**
     * Phase 6.4 — author replaces their own text. The broadcast carries the new original
     * with no translations; the re-fan-out follows, exactly like a send (RT9).
     */
    socket.on('message:edit', (payload, ack) => {
      void (async () => {
        try {
          const input = EditMessageSchema.parse(payload);
          assertWithinLimit(rateLimiter, 'send', user.id);
          const result = await deps.messages.editMessage(user, input);
          ack({ ok: true, data: result });
          io.to(roomKey(input.roomId)).emit('message:edited', result);
          logger.info('message.edit_broadcast', { roomId: input.roomId, seq: result.message.seq });

          // The old translations are gone, so every reader language is translated again.
          // Re-translate from the message's own source language, not the editor's profile
          // language: a profile change after sending must not change how an old message is
          // translated (6.4). Rows written before the language was stored fall back to it.
          void deliverTranslations({
            message: result.message,
            sourceLang: result.message.detectedSourceLang ?? user.language,
            roomId: input.roomId,
          });
        } catch (error) {
          ack(failure(error, logger));
        }
      })();
    });

    /**
     * Phase 6.4 — author removes their own message. Same write budget as a send, so a
     * script cannot hammer deletes any harder than messages.
     */
    socket.on('message:delete', (payload, ack) => {
      void (async () => {
        try {
          const input = DeleteMessageSchema.parse(payload);
          assertWithinLimit(rateLimiter, 'send', user.id);
          const result = await deps.messages.deleteMessage(user, input);
          ack({ ok: true, data: result });
          // Every tab, including the author's: the local copy is idempotent to remove.
          io.to(roomKey(result.roomId)).emit('message:deleted', result);
          logger.info('message.delete_broadcast', { roomId: result.roomId, seq: result.seq });
        } catch (error) {
          ack(failure(error, logger));
        }
      })();
    });

    socket.on('disconnect', (reason) => {
      // Every room this socket held loses one socket; the user goes offline only when
      // their last tab is gone, and a typing indicator dies with them (FR-31, FR-32).
      for (const roomId of joinedRooms) {
        presence.leave(roomId, user.id, socket.id);
        const wasTyping = presence.clearTyping(roomId, user.id);

        if (wasTyping) {
          io.to(roomKey(roomId))
            .except(userKey(user.id))
            .emit('typing:update', {
              roomId,
              userId: user.id,
              displayName: user.displayName,
              isTyping: false,
            });
        }

        if (!presence.isOnline(roomId, user.id)) void emitPresence(roomId);
      }
      joinedRooms.clear();
      logger.info('socket.disconnected', { reason });
    });
  });

  return {
    io,
    async close() {
      // Pending retries would otherwise outlive the sockets they broadcast to.
      translationRetry.close();
      await new Promise<void>((resolve) => {
        io.close(() => resolve());
      });
    },
  };
}
