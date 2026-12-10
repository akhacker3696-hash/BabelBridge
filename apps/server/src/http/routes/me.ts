import { PatchMeSchema } from '@babelbridge/shared';
import { Router } from 'express';
import type { UserService } from '../../services/users.js';
import { asyncHandler } from '../async-handler.js';
import { currentUser } from '../auth.js';

export function meRoutes(users: UserService): Router {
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

  return router;
}
