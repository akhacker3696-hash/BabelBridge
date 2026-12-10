import {
  CreateRoomSchema,
  IdSchema,
  MessageHistoryQuerySchema,
  RoomCodeSchema,
} from '@babelbridge/shared';
import { Router } from 'express';
import type { RoomEvictor } from '../../realtime/eviction.js';
import type { MessageService } from '../../services/messages.js';
import type { RateLimiter } from '../../security/rate-limit.js';
import type { RoomService } from '../../services/rooms.js';
import { asyncHandler } from '../async-handler.js';
import { currentUser } from '../auth.js';
import { rateLimit } from '../middleware.js';

export function roomRoutes(deps: {
  rooms: RoomService;
  messages: MessageService;
  eviction: RoomEvictor;
  rateLimiter: RateLimiter;
}): Router {
  const { rooms, messages, eviction } = deps;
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
