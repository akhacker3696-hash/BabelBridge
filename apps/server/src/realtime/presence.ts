/**
 * Presence and typing (FR-31, FR-32).
 *
 * Both are ephemeral by definition (docs/07 §6): presence is a TTL, never a row. This
 * module owns the state machine so the socket handlers stay "parse, call, emit".
 *
 * The `PresencePort` interface is the multi-node seam: a Redis implementation can replace
 * `createMemoryPresence` without touching a handler (NFR-04). Memory state is per process,
 * so two nodes each know only their own sockets until that adapter lands.
 */

import type { MemberDto, PresenceMemberDto } from '@babelbridge/shared';

/** Presence expires without a heartbeat (docs/07 §6, FR-31). */
export const PRESENCE_TTL_MS = 30_000;
/** A typing indicator dies on its own, so a crashed tab cannot leave one stuck (FR-32). */
export const TYPING_TTL_MS = 3_000;
/** At most one `typing:update(true)` per user per window (docs/06 §3.3). */
export const TYPING_COALESCE_MS = 2_000;

type Clock = () => number;

type PresenceEntry = {
  /** Every socket of this user in this room; one tab closing must not go offline. */
  readonly sockets: Set<string>;
  expiresAt: number;
};

type TypingEntry = {
  readonly displayName: string;
  expiresAt: number;
  lastBroadcastAt: number;
};

export type TypingBroadcast = {
  readonly userId: string;
  readonly displayName: string;
  readonly isTyping: boolean;
};

export type PresencePort = {
  enter(roomId: string, userId: string, socketId: string): void;
  leave(roomId: string, userId: string, socketId: string): void;
  heartbeat(roomId: string, userId: string): void;
  isOnline(roomId: string, userId: string): boolean;
  snapshot(roomId: string, members: readonly MemberDto[]): PresenceMemberDto[];
  /**
   * Records typing and reports whether it is worth broadcasting. `typing:start` is
   * coalesced; `typing:stop` always reports when something was actually typing.
   */
  setTyping(input: {
    roomId: string;
    userId: string;
    displayName: string;
    isTyping: boolean;
  }): boolean;
  clearTyping(roomId: string, userId: string): boolean;
  typers(roomId: string, excludeUserId: string): TypingBroadcast[];
  /** Drops expired entries. Reads sweep, so no timer keeps the process alive. */
  sweep(): void;
};

const presenceKey = (roomId: string, userId: string): string => `${roomId}:${userId}`;

export function createMemoryPresence(clock: Clock = Date.now): PresencePort {
  const presence = new Map<string, PresenceEntry>();
  const typing = new Map<string, TypingEntry>();

  const isLive = (entry: PresenceEntry, now: number): boolean => entry.expiresAt > now;

  const sweep = (): void => {
    const now = clock();
    for (const [key, entry] of presence) {
      if (!isLive(entry, now)) presence.delete(key);
    }
    for (const [key, entry] of typing) {
      if (entry.expiresAt <= now) typing.delete(key);
    }
  };

  return {
    enter(roomId, userId, socketId) {
      const now = clock();
      const key = presenceKey(roomId, userId);
      const entry = presence.get(key);
      if (entry === undefined || !isLive(entry, now)) {
        presence.set(key, { sockets: new Set([socketId]), expiresAt: now + PRESENCE_TTL_MS });
        return;
      }
      entry.sockets.add(socketId);
      entry.expiresAt = now + PRESENCE_TTL_MS;
    },

    leave(roomId, userId, socketId) {
      const key = presenceKey(roomId, userId);
      const entry = presence.get(key);
      if (entry === undefined) return;
      entry.sockets.delete(socketId);
      // The last tab closing means offline; other tabs keep the user present.
      if (entry.sockets.size === 0) presence.delete(key);
    },

    heartbeat(roomId, userId) {
      const entry = presence.get(presenceKey(roomId, userId));
      if (entry === undefined) return;
      // A heartbeat for an already-expired entry is a new presence, not a resurrection
      // of the old one: the socket set is stale by definition.
      const now = clock();
      if (!isLive(entry, now)) {
        presence.delete(presenceKey(roomId, userId));
        return;
      }
      entry.expiresAt = now + PRESENCE_TTL_MS;
    },

    isOnline(roomId, userId) {
      const entry = presence.get(presenceKey(roomId, userId));
      return entry !== undefined && isLive(entry, clock());
    },

    snapshot(roomId, members) {
      sweep();
      const now = clock();
      return members.map((member) => {
        const entry = presence.get(presenceKey(roomId, member.userId));
        return {
          userId: member.userId,
          displayName: member.displayName,
          language: member.language,
          online: entry !== undefined && isLive(entry, now),
        };
      });
    },

    setTyping(input) {
      const now = clock();
      const key = presenceKey(input.roomId, input.userId);
      const existing = typing.get(key);

      if (!input.isTyping) {
        if (existing === undefined || existing.expiresAt <= now) {
          typing.delete(key);
          return false;
        }
        typing.delete(key);
        return true;
      }

      // Already broadcasting: refresh the TTL and stay quiet until the window opens.
      if (
        existing !== undefined &&
        existing.expiresAt > now &&
        now - existing.lastBroadcastAt < TYPING_COALESCE_MS
      ) {
        existing.expiresAt = now + TYPING_TTL_MS;
        return false;
      }

      typing.set(key, {
        displayName: input.displayName,
        expiresAt: now + TYPING_TTL_MS,
        lastBroadcastAt: now,
      });
      return true;
    },

    clearTyping(roomId, userId) {
      return typing.delete(presenceKey(roomId, userId));
    },

    typers(roomId, excludeUserId) {
      sweep();
      const now = clock();
      const prefix = `${roomId}:`;
      const result: TypingBroadcast[] = [];
      for (const [key, entry] of typing) {
        if (!key.startsWith(prefix)) continue;
        if (entry.expiresAt <= now) continue;
        const userId = key.slice(prefix.length);
        if (userId === excludeUserId) continue;
        result.push({ userId, displayName: entry.displayName, isTyping: true });
      }
      return result;
    },

    sweep,
  };
}
