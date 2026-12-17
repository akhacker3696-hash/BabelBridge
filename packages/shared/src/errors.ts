/**
 * Stable, client-branchable error codes (docs/06-API-CONTRACT.md §1.3).
 *
 * A code is permanent: never rename or reuse one. Add new codes at the end.
 * The HTTP status mapping lives here so REST and socket paths cannot disagree.
 */

export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'MESSAGE_EMPTY',
  'MESSAGE_TOO_LONG',
  'TEXT_REJECTED',
  'AUTH_REQUIRED',
  'AUTH_INVALID',
  'AUTH_EXPIRED',
  'FORBIDDEN',
  'ROOM_NOT_MEMBER',
  'ROOM_NOT_FOUND',
  'MESSAGE_NOT_FOUND',
  'RATE_LIMITED',
  'PAYLOAD_TOO_LARGE',
  'BUDGET_EXHAUSTED',
  'TRANSLATION_FAILED',
  'PROVIDER_TIMEOUT',
  'PROVIDER_RATE_LIMITED',
  'PROVIDER_UNAVAILABLE',
  'PROVIDER_QUOTA_EXCEEDED',
  'SERVICE_UNAVAILABLE',
  'INTERNAL',
  // Additive in P0: any HTTP service needs a 404 for an unknown route.
  'NOT_FOUND',
  // Additive in Phase 6.3 (ADR-018): accounts.
  'HANDLE_TAKEN',
  'AUTH_BAD_CREDENTIALS',
  'SESSION_REVOKED',
  // Additive in Phase 6.5 (moderation): the room and its owner have teeth.
  'MUTED',
  'ROOM_FULL',
  'MEMBER_NOT_FOUND',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const ERROR_HTTP_STATUS: Record<ErrorCode, number> = {
  VALIDATION_ERROR: 400,
  MESSAGE_EMPTY: 400,
  MESSAGE_TOO_LONG: 400,
  TEXT_REJECTED: 400,
  AUTH_REQUIRED: 401,
  AUTH_INVALID: 401,
  AUTH_EXPIRED: 401,
  FORBIDDEN: 403,
  ROOM_NOT_MEMBER: 403,
  ROOM_NOT_FOUND: 404,
  MESSAGE_NOT_FOUND: 404,
  RATE_LIMITED: 429,
  PAYLOAD_TOO_LARGE: 413,
  BUDGET_EXHAUSTED: 429,
  TRANSLATION_FAILED: 502,
  PROVIDER_TIMEOUT: 504,
  PROVIDER_RATE_LIMITED: 503,
  PROVIDER_UNAVAILABLE: 503,
  PROVIDER_QUOTA_EXCEEDED: 503,
  SERVICE_UNAVAILABLE: 503,
  INTERNAL: 500,
  NOT_FOUND: 404,
  HANDLE_TAKEN: 409,
  AUTH_BAD_CREDENTIALS: 401,
  SESSION_REVOKED: 401,
  MUTED: 403,
  ROOM_FULL: 409,
  MEMBER_NOT_FOUND: 404,
};

/**
 * User-facing copy. Written by us, never assembled from provider output (C-10).
 * One sentence, no jargon, no blame.
 */
export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  VALIDATION_ERROR: "That request didn't look right. Check the details and try again.",
  MESSAGE_EMPTY: 'Type a message before sending.',
  MESSAGE_TOO_LONG: 'That message is too long. Shorten it and try again.',
  TEXT_REJECTED: "That message contains characters we can't display safely.",
  AUTH_REQUIRED: 'Sign in to continue.',
  AUTH_INVALID: 'Your session is not valid. Rejoin to continue.',
  AUTH_EXPIRED: 'Your session ended. Rejoin to keep chatting.',
  FORBIDDEN: "You don't have access to that.",
  ROOM_NOT_MEMBER: "You're not in that room.",
  ROOM_NOT_FOUND: "That room doesn't exist. Check the code with whoever invited you.",
  MESSAGE_NOT_FOUND: 'That message is no longer available.',
  RATE_LIMITED: 'Slow down a moment, then try again.',
  PAYLOAD_TOO_LARGE: 'That request was too large.',
  BUDGET_EXHAUSTED: 'Translation is paused for now.',
  TRANSLATION_FAILED: "We couldn't translate that message.",
  PROVIDER_TIMEOUT: 'The translation service took too long. Try again.',
  PROVIDER_RATE_LIMITED: 'The translation service is busy. Try again shortly.',
  PROVIDER_UNAVAILABLE: 'The translation service is unavailable. Try again shortly.',
  PROVIDER_QUOTA_EXCEEDED: 'Translation is paused until the account limit resets.',
  SERVICE_UNAVAILABLE: "We can't reach our servers right now. Try again shortly.",
  INTERNAL: 'Something went wrong on our side. Try again.',
  NOT_FOUND: "That page doesn't exist.",
  HANDLE_TAKEN: 'That name is already in use. Try another.',
  AUTH_BAD_CREDENTIALS: 'That name and passphrase do not match.',
  SESSION_REVOKED: 'You signed out of this session. Sign in again.',
  MUTED: 'The room owner muted you. You cannot send messages right now.',
  ROOM_FULL: 'That room is full. Ask the owner to make space.',
  MEMBER_NOT_FOUND: 'That person is not in this room.',
};

export type ErrorBody = {
  error: {
    code: ErrorCode;
    message: string;
    requestId?: string;
    details?: Record<string, unknown>;
  };
};

/**
 * The one error type that crosses layers. Services throw it; the transport maps it
 * to an HTTP status or a socket ack. It must never carry provider payloads.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message?: string, details?: Record<string, unknown>) {
    super(message ?? ERROR_MESSAGES[code]);
    this.name = 'AppError';
    this.code = code;
    this.httpStatus = ERROR_HTTP_STATUS[code];
    if (details !== undefined) this.details = details;
  }

  toBody(requestId?: string): ErrorBody {
    const body: ErrorBody = { error: { code: this.code, message: this.message } };
    if (requestId !== undefined) body.error.requestId = requestId;
    if (this.details !== undefined) body.error.details = this.details;
    return body;
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}
