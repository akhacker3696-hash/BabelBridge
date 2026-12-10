import {
  ClaimAccountSchema,
  GuestAuthSchema,
  RecoverAccountSchema,
  SignInSchema,
  SignUpSchema,
} from '@babelbridge/shared';
import { Router } from 'express';
import type { TokenService } from '../../auth/tokens.js';
import type { AccountService } from '../../services/accounts.js';
import type { UserService } from '../../services/users.js';
import { asyncHandler } from '../async-handler.js';
import { currentUser, requireAuth } from '../auth.js';

export function authRoutes(deps: {
  users: UserService;
  tokens: TokenService;
  /** Absent only in tests that build the app without the account slice. */
  accounts?: AccountService;
}): Router {
  const router = Router();
  const { users, tokens, accounts } = deps;

  router.post(
    '/guest',
    asyncHandler(async (req, res) => {
      const input = GuestAuthSchema.parse(req.body);
      const session = await users.createGuest(input);
      // No cookies, nothing cacheable (docs/06 §2.1).
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json(session);
    }),
  );

  if (accounts !== undefined) {
    router.post(
      '/sign-up',
      asyncHandler(async (req, res) => {
        const session = await accounts.signUp(SignUpSchema.parse(req.body));
        res.setHeader('Cache-Control', 'no-store');
        res.status(201).json(session);
      }),
    );

    router.post(
      '/sign-in',
      asyncHandler(async (req, res) => {
        const session = await accounts.signIn(SignInSchema.parse(req.body));
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json(session);
      }),
    );

    /** Turns the caller's guest row into an account, keeping every room (ADR-018). */
    router.post(
      '/claim',
      requireAuth(tokens),
      asyncHandler(async (req, res) => {
        const session = await accounts.claim(currentUser(req), ClaimAccountSchema.parse(req.body));
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json(session);
      }),
    );

    /**
     * The way back in without email: handle + recovery code + a new passphrase.
     * No token is required, because the caller has none. Answers a fresh session and a
     * new recovery code, and kills every session issued before it.
     */
    router.post(
      '/recover',
      asyncHandler(async (req, res) => {
        const session = await accounts.recover(RecoverAccountSchema.parse(req.body));
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json(session);
      }),
    );

    /** Revokes every session of the caller. The token in hand dies with them. */
    router.post(
      '/sign-out',
      requireAuth(tokens),
      asyncHandler(async (req, res) => {
        await accounts.signOutEverywhere(currentUser(req).id);
        res.status(204).end();
      }),
    );
  }

  return router;
}
