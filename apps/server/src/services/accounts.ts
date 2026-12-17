/**
 * Accounts: sign up, sign in, recovery, sign out everywhere (Phase 6.3, ADR-018).
 *
 * No email and no refresh token. A passphrase, a one-time recovery code and a revocable
 * session row cover what the product needs. Recovery replaces both secrets and revokes
 * every session, so a stolen code cannot be used twice and an old token cannot survive.
 */

import {
  AppError,
  type AccountSessionDto,
  type ClaimAccountInput,
  type RecoverAccountInput,
  type SessionDto,
  type SessionInfoDto,
  type SessionUser,
  type SignInInput,
  type SignUpInput,
  normalizeRecoveryCode,
} from '@babelbridge/shared';
import { DUMMY_HASH, hashPassphrase, verifyPassphrase } from '../auth/passphrase.js';
import { generateRecoveryCode } from '../auth/recovery.js';
import { ACCOUNT_TOKEN_TTL_SECONDS, type TokenService } from '../auth/tokens.js';
import type { Logger } from '../logger.js';
import { HandleTakenError, type Store } from '../store/ports.js';
import { toSessionUser, toUserDto } from './mappers.js';

export type AccountService = {
  /** The recovery code is returned once, here, and only its hash is stored. */
  signUp(input: SignUpInput): Promise<AccountSessionDto>;
  signIn(input: SignInInput): Promise<SessionDto>;
  /** Adds credentials to the caller's existing row: rooms, messages and read state stay. */
  claim(user: SessionUser, input: ClaimAccountInput): Promise<AccountSessionDto>;
  /** Forgot the passphrase: the code buys one reset, and a fresh code comes back. */
  recover(input: RecoverAccountInput): Promise<AccountSessionDto>;
  signOutEverywhere(userId: string): Promise<void>;
  /** The caller's live sign-ins, newest first, with the current one marked. */
  listSessions(userId: string, currentSid: string | undefined): Promise<SessionInfoDto[]>;
  /** Revokes one device. A session that is not the caller's is a 404, never a 403. */
  revokeSession(userId: string, sessionId: string): Promise<void>;
};

export function createAccountService(deps: {
  store: Store;
  tokens: TokenService;
  logger: Logger;
}): AccountService {
  const { store, tokens, logger } = deps;

  /**
   * The stored form is the normalized code, because that is what the schema hands to
   * `recover`: the dashes and case the user sees must not change the hash.
   */
  const hashRecoveryCode = (code: string): Promise<string> =>
    hashPassphrase(normalizeRecoveryCode(code));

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

      const recoveryCode = generateRecoveryCode();
      try {
        const [passphraseHash, recoveryCodeHash] = await Promise.all([
          hashPassphrase(input.passphrase),
          hashRecoveryCode(recoveryCode),
        ]);
        await store.setAccount(created.id, {
          handle: input.handle,
          passphraseHash,
          recoveryCodeHash,
        });
      } catch (error) {
        // The guest row has no credentials and no rooms, so it can never be signed in
        // to; leaving it costs one dead row and keeps this path short.
        if (error instanceof HandleTakenError) throw new AppError('HANDLE_TAKEN');
        throw error;
      }

      logger.info('account.created', { userId: created.id });
      return { ...(await startSession(created.id)), recoveryCode };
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

      const recoveryCode = generateRecoveryCode();
      try {
        const [passphraseHash, recoveryCodeHash] = await Promise.all([
          hashPassphrase(input.passphrase),
          hashRecoveryCode(recoveryCode),
        ]);
        await store.setAccount(user.id, {
          handle: input.handle,
          passphraseHash,
          recoveryCodeHash,
        });
      } catch (error) {
        if (error instanceof HandleTakenError) throw new AppError('HANDLE_TAKEN');
        throw error;
      }

      logger.info('account.claimed', { userId: user.id });
      return { ...(await startSession(user.id)), recoveryCode };
    },

    async recover(input) {
      const found = await store.findAuthUser(input.handle);

      // Same cost for an unknown handle and a wrong code, same error for both.
      const matches =
        found === null || found.recoveryCodeHash === null
          ? await verifyPassphrase(input.recoveryCode, DUMMY_HASH)
          : await verifyPassphrase(input.recoveryCode, found.recoveryCodeHash);

      if (found === null || found.recoveryCodeHash === null || !matches) {
        logger.warn('account.recover_failed', { handle: input.handle });
        throw new AppError('AUTH_BAD_CREDENTIALS');
      }

      const recoveryCode = generateRecoveryCode();
      const [passphraseHash, recoveryCodeHash] = await Promise.all([
        hashPassphrase(input.newPassphrase),
        hashRecoveryCode(recoveryCode),
      ]);

      await store.updateCredentials(found.user.id, { passphraseHash, recoveryCodeHash });
      // A recovery is a security event: every other device has to sign in again.
      await store.revokeUserSessions(found.user.id);

      logger.info('account.recovered', { userId: found.user.id });
      return { ...(await startSession(found.user.id)), recoveryCode };
    },

    async signOutEverywhere(userId) {
      await store.revokeUserSessions(userId);
      logger.info('account.signed_out', { userId });
    },

    async listSessions(userId, currentSid) {
      const rows = await store.listSessions(userId);
      return rows.map((row) => ({
        sid: row.id,
        createdAt: row.createdAt.toISOString(),
        current: row.id === currentSid,
      }));
    },

    async revokeSession(userId, sessionId) {
      const revoked = await store.revokeSession(userId, sessionId);
      // Same answer for "not yours" and "already gone": the sid is not a probe target.
      if (!revoked) throw new AppError('NOT_FOUND');
      logger.info('account.session_revoked', { userId });
    },
  };
}
