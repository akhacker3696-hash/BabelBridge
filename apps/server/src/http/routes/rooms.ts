import {
  CreateRoomSchema,
  IdSchema,
  MessageHistoryQuerySchema,
  MuteMemberSchema,
  ReportMessageSchema,
  ReportTranslationSchema,
  SetRoomSettingsSchema,
  RoomCodeSchema,
  SetGlossarySchema,
} from '@babelbridge/shared';
import { Router } from 'express';
import type { RoomEvictor } from '../../realtime/eviction.js';
import type { GlossaryService } from '../../services/glossary.js';
import type { MessageService } from '../../services/messages.js';
import type { RateLimiter } from '../../security/rate-limit.js';
import type { RoomService } from '../../services/rooms.js';
import type { RoomSettingsService } from '../../services/room-settings.js';
import type { TranslationFeedbackService } from '../../services/translation-feedback.js';
import { asyncHandler } from '../async-handler.js';
import { currentUser } from '../auth.js';
import { rateLimit } from '../middleware.js';

export function roomRoutes(deps: {
  rooms: RoomService;
  messages: MessageService;
  glossary: GlossaryService;
  eviction: RoomEvictor;
  rateLimiter: RateLimiter;
  /** Phase 6.6; absent in an HTTP test that does not exercise the trust loop. */
  settings?: RoomSettingsService;
  feedback?: TranslationFeedbackService;
}): Router {
  const { rooms, messages, glossary, eviction, settings, feedback } = deps;
  const router = Router();

  router.post(
    '/',
    // Room creation is the expensive one: five an hour per user (docs/05 §5).
    rateLimit(deps.rateLimiter, 'roomCreate', (req) => currentUser(req).id),
    asyncHandler(async (req, res) => {
      const input = CreateRoomSchema.parse(req.body);
      const room = await rooms.create(currentUser(req).id, input);
      res.status(201).json({ room });
    }),
  );

  router.post(
    '/:code/join',
    // Keyed by IP and answered identically for a good and a bad code, so the limit is
    // not an oracle for which codes exist (C-05).
    rateLimit(deps.rateLimiter, 'join'),
    asyncHandler(async (req, res) => {
      // Normalizes case; rejects anything outside the code alphabet before any lookup.
      const code = RoomCodeSchema.parse(req.params.code);
      res.status(200).json(await rooms.joinByCode(currentUser(req).id, code));
    }),
  );

  router.get(
    '/:id',
    asyncHandler(async (req, res) => {
      const roomId = IdSchema.parse(req.params.id);
      res.status(200).json(await rooms.getForMember(currentUser(req).id, roomId));
    }),
  );

  router.get(
    '/:id/messages',
    asyncHandler(async (req, res) => {
      const roomId = IdSchema.parse(req.params.id);
      const user = currentUser(req);
      const query = MessageHistoryQuerySchema.parse(req.query);
      const page = await messages.history(user.id, roomId, {
        ...(query.beforeSeq === undefined ? {} : { beforeSeq: query.beforeSeq }),
        limit: query.limit,
        readerLanguage: user.language,
      });
      res.status(200).json(page);
    }),
  );

  /** Every earlier version of one message (FR-43). Any member of the room may read it. */
  router.get(
    '/:id/messages/:messageId/edits',
    asyncHandler(async (req, res) => {
      const roomId = IdSchema.parse(req.params.id);
      const messageId = IdSchema.parse(req.params.messageId);
      res.status(200).json(await messages.listEdits(currentUser(req).id, roomId, messageId));
    }),
  );

  /** The room's own words, which are never translated (FR-44). Members read, owner writes. */
  router.get(
    '/:id/glossary',
    asyncHandler(async (req, res) => {
      const roomId = IdSchema.parse(req.params.id);
      res.status(200).json(await glossary.getForMember(currentUser(req).id, roomId));
    }),
  );

  router.put(
    '/:id/glossary',
    asyncHandler(async (req, res) => {
      const roomId = IdSchema.parse(req.params.id);
      const input = SetGlossarySchema.parse(req.body);
      res.status(200).json(await glossary.replace(currentUser(req).id, roomId, input.terms));
    }),
  );

  if (settings !== undefined) {
    /** The room's translator for new messages (FR-27, Phase 6.6). Members read, owner sets. */
    router.get(
      '/:id/settings',
      asyncHandler(async (req, res) => {
        const roomId = IdSchema.parse(req.params.id);
        res.status(200).json(await settings.get(currentUser(req).id, roomId));
      }),
    );

    router.put(
      '/:id/settings',
      asyncHandler(async (req, res) => {
        const roomId = IdSchema.parse(req.params.id);
        const input = SetRoomSettingsSchema.parse(req.body);
        res.status(200).json(await settings.setProvider(currentUser(req).id, roomId, input.provider));
      }),
    );
  }

  if (feedback !== undefined) {
    /** A reader flags a translation they read; the answer is 204 either way (Phase 6.6). */
    router.post(
      '/:id/messages/:messageId/translation-report',
      asyncHandler(async (req, res) => {
        const roomId = IdSchema.parse(req.params.id);
        const messageId = IdSchema.parse(req.params.messageId);
        const input = ReportTranslationSchema.parse(req.body);
        await feedback.report(currentUser(req).id, roomId, messageId, input.targetLang);
        res.status(204).end();
      }),
    );

    /** Owner-only: every flagged translation in this room, newest first (Phase 6.6). */
    router.get(
      '/:id/translation-reports',
      asyncHandler(async (req, res) => {
        const roomId = IdSchema.parse(req.params.id);
        res.status(200).json(await feedback.list(currentUser(req).id, roomId));
      }),
    );
  }

  /** Owner-only mute switch for one member (FR-46). `muted` is the state, not a toggle. */
  router.put(
    '/:id/members/:userId/mute',
    asyncHandler(async (req, res) => {
      const roomId = IdSchema.parse(req.params.id);
      const targetId = IdSchema.parse(req.params.userId);
      const input = MuteMemberSchema.parse(req.body);
      res
        .status(200)
        .json(
          await rooms.setMemberMuted(currentUser(req).id, roomId, targetId, input.muted),
        );
    }),
  );

  /** A member flags one message; the answer is 204 whether or not this is the first time. */
  router.post(
    '/:id/messages/:messageId/report',
    asyncHandler(async (req, res) => {
      const roomId = IdSchema.parse(req.params.id);
      const messageId = IdSchema.parse(req.params.messageId);
      const input = ReportMessageSchema.parse(req.body);
      await rooms.reportMessage(currentUser(req).id, roomId, messageId, input.reason);
      res.status(204).end();
    }),
  );

  /** Owner-only: the room's flags, newest first (FR-45). */
  router.get(
    '/:id/reports',
    asyncHandler(async (req, res) => {
      const roomId = IdSchema.parse(req.params.id);
      res.status(200).json(await rooms.listReports(currentUser(req).id, roomId));
    }),
  );

  router.post(
    '/:id/leave',
    asyncHandler(async (req, res) => {
      const roomId = IdSchema.parse(req.params.id);
      const userId = currentUser(req).id;
      await rooms.leave(userId, roomId);
      // Membership is gone; the sockets must go too, or the tab keeps receiving events
      // for a room it is no longer allowed to read (FR-08, docs/06 §2.8).
      await eviction.evict(roomId, userId);
      // 204: nothing to say beyond "it worked".
      res.status(204).end();
    }),
  );

  router.post(
    '/:id/code/rotate',
    asyncHandler(async (req, res) => {
      const roomId = IdSchema.parse(req.params.id);
      const code = await rooms.rotateCode(currentUser(req).id, roomId);
      res.status(200).json({ code });
    }),
  );

  return router;
}
