/**
 * REST client. One place builds requests, reads the error envelope, and maps it to
 * `ApiError` so components never parse an HTTP body themselves (05-SECURITY C-10).
 */

import type {
  AccountSessionDto,
  GuestSessionDto,
  MeDto,
  MessagePageDto,
  RoomMembersDto,
  RoomSummaryDto,
  SessionDto,
} from '@babelbridge/shared';

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

type RequestOptions = {
  readonly method?: string;
  readonly body?: unknown;
  readonly token?: string;
};

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;

  const response = await fetch(path, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });

  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = readError(payload);
    throw new ApiError(response.status, error.code, error.message);
  }

  // Same-origin response from our own API: the shape is the shared contract (G1).
  return payload as T;
}

function readError(payload: unknown): { code: string; message: string } {
  if (typeof payload !== 'object' || payload === null || !('error' in payload)) {
    return { code: 'INTERNAL', message: 'Something went wrong. Try again.' };
  }
  const envelope = (payload as { error?: { code?: unknown; message?: unknown } }).error;
  if (typeof envelope?.code !== 'string' || typeof envelope.message !== 'string') {
    return { code: 'INTERNAL', message: 'Something went wrong. Try again.' };
  }
  return { code: envelope.code, message: envelope.message };
}

export function createGuest(input: {
  displayName: string;
  language: string;
}): Promise<GuestSessionDto> {
  return request<GuestSessionDto>('/api/auth/guest', { method: 'POST', body: input });
}

export function signIn(input: { handle: string; passphrase: string }): Promise<SessionDto> {
  return request<SessionDto>('/api/auth/sign-in', { method: 'POST', body: input });
}

export function signUp(input: {
  handle: string;
  passphrase: string;
  displayName: string;
  language: string;
}): Promise<AccountSessionDto> {
  return request<AccountSessionDto>('/api/auth/sign-up', { method: 'POST', body: input });
}

/** Forgot the passphrase. The recovery code is spent and a new one comes back. */
export function recoverAccount(input: {
  handle: string;
  recoveryCode: string;
  newPassphrase: string;
}): Promise<AccountSessionDto> {
  return request<AccountSessionDto>('/api/auth/recover', { method: 'POST', body: input });
}

/** Adds credentials to the caller's guest row, so the current room and history stay. */
export function claimAccount(
  token: string,
  input: { handle: string; passphrase: string },
): Promise<AccountSessionDto> {
  return request<AccountSessionDto>('/api/auth/claim', { method: 'POST', token, body: input });
}

/** Revokes every session of this account; the token in hand stops working (ADR-018). */
export async function signOut(token: string): Promise<void> {
  await fetch('/api/auth/sign-out', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
}

export async function createRoom(
  token: string,
  input: { name: string; defaultLanguage: string },
): Promise<RoomSummaryDto> {
  const result = await request<{ room: RoomSummaryDto }>('/api/rooms', {
    method: 'POST',
    token,
    body: input,
  });
  return result.room;
}

export function joinRoom(token: string, code: string): Promise<RoomMembersDto> {
  return request<RoomMembersDto>(`/api/rooms/${encodeURIComponent(code)}/join`, {
    method: 'POST',
    token,
  });
}

export function fetchMessages(
  token: string,
  roomId: string,
  beforeSeq?: number,
): Promise<MessagePageDto> {
  const query = beforeSeq === undefined ? '' : `?beforeSeq=${beforeSeq}`;
  return request<MessagePageDto>(`/api/rooms/${roomId}/messages${query}`, { token });
}

export function fetchMe(token: string): Promise<MeDto> {
  return request<MeDto>('/api/me', { token });
}

/** Room + members for a room the caller already belongs to (docs/06 §2.6). */
export function fetchRoom(token: string, roomId: string): Promise<RoomMembersDto> {
  return request<RoomMembersDto>(`/api/rooms/${roomId}`, { token });
}

/** Profile edits apply to new messages only; history is never rewritten (FR-03). */
export function patchMe(
  token: string,
  input: { displayName?: string; language?: string },
): Promise<MeDto> {
  return request<MeDto>('/api/me', { method: 'PATCH', token, body: input });
}

/** Removes membership; the room and its history stay for everyone else (FR-08). */
export async function leaveRoom(token: string, roomId: string): Promise<void> {
  const response = await fetch(`/api/rooms/${roomId}/leave`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    const error = readError(payload);
    throw new ApiError(response.status, error.code, error.message);
  }
}

/** Owner only; the old code stops resolving immediately (FR-10). */
export async function rotateRoomCode(token: string, roomId: string): Promise<string> {
  const result = await request<{ code: string }>(`/api/rooms/${roomId}/code/rotate`, {
    method: 'POST',
    token,
  });
  return result.code;
}
