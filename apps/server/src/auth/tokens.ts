/**
 * Guest sessions (ADR-005, 05-SECURITY C-01/C-02).
 *
 * HS256 only, 24 h, no refresh token. The token carries identity claims but is never
 * trusted for authorization: membership is always re-read from the store (RT4).
 */

import { AppError, LanguageCodeSchema, type SessionUser } from '@babelbridge/shared';
import { errors as joseErrors, SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';

const ISSUER = 'babelbridge';
const AUDIENCE = 'babelbridge-app';
export const GUEST_TOKEN_TTL_SECONDS = 24 * 60 * 60;
/** Seven days, revoked on demand by the session row (ADR-018). */
export const ACCOUNT_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

export type IssuedToken = {
  readonly token: string;
  readonly expiresAt: Date;
};

export type TokenService = {
  sign(user: SessionUser, options?: SignOptions): Promise<IssuedToken>;
  verify(token: string): Promise<SessionUser>;
};

/**
 * Accounts get a session row and a `sid` claim, so the token can be revoked before it
 * expires (ADR-018). Guests keep the stateless 24 h token (ADR-005).
 */
export type SignOptions = {
  readonly sessionId?: string;
  readonly ttlSeconds?: number;
};

/** The store-backed off switch. Absence of this checker fails closed for `sid` tokens. */
export type SessionCheck = {
  isActive(sessionId: string): Promise<boolean>;
};

/**
 * Only the claims we wrote are read. The payload also carries registered claims
 * (`iss`, `aud`, `iat`, `exp`), which is why this is not `.strict()` — those are
 * verified by `jwtVerify`, not by this schema.
 */
const ClaimsSchema = z.object({
  sub: z.string().uuid(),
  name: z.string().min(1).max(40),
  lang: LanguageCodeSchema,
  isGuest: z.boolean(),
  sid: z.string().uuid().optional(),
});

export function createTokenService(secret: string, sessions?: SessionCheck): TokenService {
  const key = new TextEncoder().encode(secret);

  return {
    async sign(user, options = {}) {
      const issuedAt = Math.floor(Date.now() / 1000);
      const expiresAt = issuedAt + (options.ttlSeconds ?? GUEST_TOKEN_TTL_SECONDS);
      const token = await new SignJWT({
        name: user.displayName,
        lang: user.language,
        isGuest: user.isGuest,
        ...(options.sessionId === undefined ? {} : { sid: options.sessionId }),
      })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setSubject(user.id)
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setIssuedAt(issuedAt)
        .setExpirationTime(expiresAt)
        .sign(key);

      return { token, expiresAt: new Date(expiresAt * 1000) };
    },

    async verify(token) {
      if (token.trim() === '') throw new AppError('AUTH_REQUIRED');

      let payload: unknown;
      try {
        const result = await jwtVerify(token, key, {
          // Explicit algorithm list is the `alg:none` defence (C-02).
          algorithms: ['HS256'],
          issuer: ISSUER,
          audience: AUDIENCE,
          clockTolerance: 5,
          // `exp` is authoritative: `sign` always sets it, and it is the only TTL that
          // differs between a guest (24 h) and an account (7 days).
        });
        payload = result.payload;
      } catch (error) {
        if (error instanceof joseErrors.JWTExpired) throw new AppError('AUTH_EXPIRED');
        throw new AppError('AUTH_INVALID');
      }

      const claims = ClaimsSchema.safeParse(payload);
      if (!claims.success) throw new AppError('AUTH_INVALID');

      // A session token without a way to check it must not be trusted.
      if (claims.data.sid !== undefined) {
        if (sessions === undefined) throw new AppError('AUTH_INVALID');
        if (!(await sessions.isActive(claims.data.sid))) throw new AppError('SESSION_REVOKED');
      }

      return {
        id: claims.data.sub,
        displayName: claims.data.name,
        language: claims.data.lang,
        isGuest: claims.data.isGuest,
        // Only present for an account token; a guest has no session row.
        ...(claims.data.sid === undefined ? {} : { sessionId: claims.data.sid }),
      };
    },
  };
}
