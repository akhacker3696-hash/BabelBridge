/**
 * Accounts: sign up, sign in, sign out everywhere (Phase 6.3, ADR-018).
 *
 * No email, no password reset, no refresh token. A passphrase and a revocable
 * session row cover what the product needs today; recovery is a documented gap.
 */

import {
  AppError,
  type ClaimAccountInput,
  type SessionDto,
  type SessionUser,
  type SignInInput,
  type SignUpInput,
} from '@babelbridge/shared';
import { DUMMY_HASH, hashPassphrase, verifyPassphrase } from '../auth/passphrase.js';
import { ACCOUNT_TOKEN_TTL_SECONDS, type TokenService } from '../auth/tokens.js';
import type { Logger } from '../logger.js';
import { HandleTakenError, type Store } from '../store/ports.js';
import { toSessionUser, toUserDto } from './mappers.js';

export type AccountService = {
  signUp(input: SignUpInput): Promise<SessionDto>;
  signIn(input: SignInInput): Promise<SessionDto>;
  /** Adds credentials to the caller's existing row: rooms, messages and read state stay. */
  claim(user: SessionUser, input: ClaimAccountInput): Promise<SessionDto>;
  signOutEverywhere(userId: string): Promise<void>;
};

export function createAccountService(deps: {
  store: Store;
  tokens: TokenService;
  logger: Logger;
}): AccountService {
  const { store, tokens, logger } = deps;

  /** Creates the session row, then the token that points at it. */
  const startSession = async (userId: string): Promise<SessionDto> => {
    const user = await store.getUser(userId);
    if (user === null) throw new AppError('AUTH_INVALID');

    const expiresAt = new Date(Date.now() + ACCOUNT_TOKEN_TTL_SECONDS * 1000);
    const sessionId = await store.createSession(userId, expiresAt);
    const issued = await tokens.sign(toSessionUser(user), {
      sessionId,
      ttlSeconds: ACCOUNT_TOKEN_TTL_SECONDS,
    });

    return {
      token: issued.token,
      expiresAt: issued.expiresAt.toISOString(),
      user: toUserDto(user),
    };
  };

  return {
    async signUp(input) {
      const created = await store.createUser({
        displayName: input.displayName,
        language: input.language,
      });

      try {
        const passphraseHash = await hashPassphrase(input.passphrase);
        await store.setAccount(created.id, { handle: input.handle, passphraseHash });
      } catch (error) {
        // The guest row has no credentials and no rooms, so it can never be signed in
        // to; leaving it costs one dead row and keeps this path short.
        if (error instanceof HandleTakenError) throw new AppError('HANDLE_TAKEN');
        throw error;
      }

      logger.info('account.created', { userId: created.id });
      return startSession(created.id);
    },

    async signIn(input) {
      const found = await store.findAuthUser(input.handle);

      // Always run one scrypt, even for an unknown handle: identical cost, identical
      // error, so timing does not reveal which handles exist (ADR-018 rule 3).
      const matches =
        found === null
          ? await verifyPassphrase(input.passphrase, DUMMY_HASH)
          : await verifyPassphrase(input.passphrase, found.passphraseHash);

      if (found === null || !matches) {
        // The handle is public by nature (it is the login id); the passphrase is not logged.
        logger.warn('account.signin_failed', { handle: input.handle });
        throw new AppError('AUTH_BAD_CREDENTIALS');
      }

      logger.info('account.signed_in', { userId: found.user.id });
      return startSession(found.user.id);
    },

    async claim(user, input) {
      const existing = await store.getUser(user.id);
      if (existing === null) throw new AppError('AUTH_INVALID');
      // Claiming an account again is a conflict, not a silent passphrase change.
      if (!existing.isGuest) throw new AppError('FORBIDDEN');

      try {
        const passphraseHash = await hashPassphrase(input.passphrase);
        await store.setAccount(user.id, { handle: input.handle, passphraseHash });
      } catch (error) {
        if (error instanceof HandleTakenError) throw new AppError('HANDLE_TAKEN');
        throw error;
      }

      logger.info('account.claimed', { userId: user.id });
      return startSession(user.id);
    },

    async signOutEverywhere(userId) {
      await store.revokeUserSessions(userId);
      logger.info('account.signed_out', { userId });
    },
  };
}
