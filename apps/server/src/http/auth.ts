/**
 * Bearer-token transport for REST (05-SECURITY C-01). Identity always comes from the
 * verified token, never from a body or query parameter (C-04).
 */

import { AppError, type SessionUser } from '@babelbridge/shared';
import type { Request, RequestHandler } from 'express';
import type { TokenService } from '../auth/tokens.js';

const BEARER_PREFIX = 'bearer ';

export function bearerToken(req: Request): string {
  const header = req.header('authorization') ?? '';
  if (!header.toLowerCase().startsWith(BEARER_PREFIX)) return '';
  return header.slice(BEARER_PREFIX.length).trim();
}

export function requireAuth(tokens: TokenService): RequestHandler {
  return (req, res, next) => {
    void (async () => {
      try {
        req.user = await tokens.verify(bearerToken(req));
        // Every authenticated response is personalized (C-03).
        res.setHeader('Cache-Control', 'no-store');
        next();
      } catch (error) {
        const appError = error instanceof AppError ? error : new AppError('AUTH_INVALID');
        res.status(appError.httpStatus).json(appError.toBody(req.id));
      }
    })();
  };
}

/** For handlers mounted behind `requireAuth`; the compiler cannot see the middleware. */
export function currentUser(req: Request): SessionUser {
  if (req.user === undefined) throw new AppError('AUTH_REQUIRED');
  return req.user;
}
