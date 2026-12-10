/**
 * Transport plumbing only: no business logic (02-RULES §8).
 * Errors leave in the documented envelope and never leak provider or SQL detail (C-10).
 */

import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError } from 'zod';
import { AppError, formatIssues } from '@babelbridge/shared';
import type { Logger } from '../logger.js';
import type { RateLimitScope, RateLimiter } from '../security/rate-limit.js';

const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export function requestId(): RequestHandler {
  return (req, res, next) => {
    const incoming = req.header('x-request-id');
    req.id = incoming !== undefined && ID_PATTERN.test(incoming) ? incoming : randomUUID().replace(/-/g, '').slice(0, 16);
    res.setHeader('x-request-id', req.id);
    next();
  };
}

/**
 * Explicit origin allowlist (C-18). A mismatch is rejected rather than silently
 * served, so a misconfigured deployment fails visibly in dev instead of in prod.
 */
export function corsAllowlist(allowed: readonly string[], logger: Logger): RequestHandler {
  const allowlist = new Set(allowed);
  return (req, res, next) => {
    const origin = req.header('origin');
    if (origin === undefined) {
      // Same-origin navigations and non-browser clients send no Origin.
      next();
      return;
    }
    res.setHeader('Vary', 'Origin');
    if (!allowlist.has(origin)) {
      logger.warn('cors.rejected', { origin, path: req.path });
      const error = new AppError('FORBIDDEN');
      res.status(error.httpStatus).json(error.toBody(req.id));
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization, x-request-id');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  };
}

/** The socket shares the API's origin, so `'self'` alone would not cover a split deploy. */
function webSocketOrigin(appOrigin: string): string {
  const url = new URL(appOrigin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.origin;
}

/**
 * Security headers (C-19). The API serves JSON, not HTML, but the headers are checked on
 * the response an operator inspects and they also apply to any static asset mounted later.
 * `'unsafe-inline'` for styles is the documented Tailwind/Vite compromise; `'unsafe-eval'`
 * is never allowed.
 */
export function securityHeaders(
  options: { readonly appOrigin?: string; readonly hsts?: boolean } = {},
): RequestHandler {
  const connectSources = ["'self'"];
  if (options.appOrigin !== undefined) {
    connectSources.push(options.appOrigin, webSocketOrigin(options.appOrigin));
  }

  const policy = [
    "default-src 'self'",
    `connect-src ${connectSources.join(' ')}`,
    "img-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');

  return (_req, res, next) => {
    res.setHeader('Content-Security-Policy', policy);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    // HSTS on plain http is ignored by browsers and wrong for local development.
    if (options.hsts === true) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  };
}

/**
 * Per-route limiter (C-08). Keyed by the caller's identity, never the payload: an IP
 * before authentication, `user.id` after it.
 */
export function rateLimit(
  limiter: RateLimiter,
  scope: RateLimitScope,
  keyOf: (req: Request) => string = (req) => req.ip ?? 'unknown',
): RequestHandler {
  return (req, res, next) => {
    const decision = limiter.check(scope, keyOf(req));
    if (decision.allowed) {
      next();
      return;
    }

    const error = new AppError('RATE_LIMITED', undefined, { retryAfterMs: decision.retryAfterMs });
    res.setHeader('Retry-After', String(Math.ceil(decision.retryAfterMs / 1000)));
    res.status(error.httpStatus).json(error.toBody(req.id));
  };
}

export function notFound(): RequestHandler {
  return (req, res) => {
    res.status(404).json(new AppError('NOT_FOUND').toBody(req.id));
  };
}

type JsonError = Error & { type?: string; status?: number };

export function errorHandler(logger: Logger) {
  return (error: unknown, req: Request, res: Response, _next: NextFunction): void => {
    if (res.headersSent) return;

    if (error instanceof ZodError) {
      const appError = new AppError('VALIDATION_ERROR', undefined, {
        issues: formatIssues(error),
      });
      res.status(appError.httpStatus).json(appError.toBody(req.id));
      return;
    }

    if (error instanceof AppError) {
      if (appErrorIsServerFault(error)) {
        logger.error('request.failed', { requestId: req.id, code: error.code, path: req.path });
      }
      res.status(error.httpStatus).json(error.toBody(req.id));
      return;
    }

    const jsonError = error as JsonError;
    if (jsonError.type === 'entity.too.large') {
      const appError = new AppError('PAYLOAD_TOO_LARGE');
      res.status(appError.httpStatus).json(appError.toBody(req.id));
      return;
    }
    if (error instanceof SyntaxError) {
      const appError = new AppError('VALIDATION_ERROR', "That request wasn't valid JSON.");
      res.status(appError.httpStatus).json(appError.toBody(req.id));
      return;
    }

    logger.error('request.unhandled', {
      requestId: req.id,
      path: req.path,
      detail: error instanceof Error ? error.message : 'unknown error',
    });
    res.status(500).json(new AppError('INTERNAL').toBody(req.id));
  };
}

function appErrorIsServerFault(error: AppError): boolean {
  return error.httpStatus >= 500;
}
