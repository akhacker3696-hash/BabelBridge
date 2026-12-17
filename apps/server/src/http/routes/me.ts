import { PatchMeSchema } from '@babelbridge/shared';
import { Router } from 'express';
import { z } from 'zod';
import type { AccountService } from '../../services/accounts.js';
import type { UserService } from '../../services/users.js';
import { asyncHandler } from '../async-handler.js';
import { currentUser } from '../auth.js';

/** A `sid` is a UUID column: reject anything else before it reaches the store. */
const SessionIdSchema = z.string().uuid();

export function meRoutes(users: UserService, accounts?: AccountService): Router {
  const router = Router();

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      res.status(200).json(await users.getMe(currentUser(req).id));
    }),
  );

  router.patch(
    '/',
    asyncHandler(async (req, res) => {
      const patch = PatchMeSchema.parse(req.body);
      res.status(200).json(await users.updateMe(currentUser(req).id, patch));
    }),
  );

  // Phase 6.3 follow-up: the devices list and one-device sign-out. A guest gets an empty
  // list because it has no session row; the guard is for a test that builds the app
  // without the account slice at all.
  if (accounts !== undefined) {
    router.get(
      '/sessions',
      asyncHandler(async (req, res) => {
        const user = currentUser(req);
        res.status(200).json({ sessions: await accounts.listSessions(user.id, user.sessionId) });
      }),
    );

    router.post(
      '/sessions/:sid/revoke',
      asyncHandler(async (req, res) => {
        const sid = SessionIdSchema.parse(req.params.sid);
        await accounts.revokeSession(currentUser(req).id, sid);
        res.status(204).end();
      }),
    );
  }

  return router;
}
