/**
 * REST client. One place builds requests, reads the error envelope, and maps it to
 * `ApiError` so components never parse an HTTP body themselves (05-SECURITY C-10).
 */

import type {
  AccountSessionDto,
  GuestSessionDto,
  MeDto,
  MessageEditsDto,
  MemberMuteDto,
  MessagePageDto,
  ProviderPreference,
  ReportReason,
  RoomGlossaryDto,
  RoomReportsDto,
  RoomMembersDto,
  RoomSettingsDto,
  RoomSummaryDto,
  RoomTranslationReportsDto,
  SessionDto,
  SessionInfoDto,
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

/** The account's live sign-ins, newest first, with the current one marked. */
export function listSessions(token: string): Promise<{ sessions: SessionInfoDto[] }> {
  return request('/api/me/sessions', { token });
}

/** Revokes one device. The caller's own session is not offered in the UI. */
export async function revokeSession(token: string, sid: string): Promise<void> {
  const response = await fetch(`/api/me/sessions/${encodeURIComponent(sid)}/revoke`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    const error = readError(await response.json().catch(() => null));
    throw new ApiError(response.status, error.code, error.message);
  }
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
/** Owner only: stops or allows one member's messages (FR-46). */
export function setMemberMuted(
  token: string,
  roomId: string,
  userId: string,
  muted: boolean,
): Promise<MemberMuteDto> {
  return request(`/api/rooms/${roomId}/members/${userId}/mute`, {
    token,
    method: 'PUT',
    body: { muted },
  });
}

/** Any member may flag one message; flagging again changes nothing (FR-45). */
export async function reportMessage(
  token: string,
  roomId: string,
  messageId: string,
  reason: ReportReason,
): Promise<void> {
  await request(`/api/rooms/${roomId}/messages/${messageId}/report`, {
    token,
    method: 'POST',
    body: { reason },
  });
}

/** Owner only: every flag in the room, newest first (FR-45). */
export function fetchReports(token: string, roomId: string): Promise<RoomReportsDto> {
  return request(`/api/rooms/${roomId}/reports`, { token });
}

/** The room's own words, which are never translated (FR-44). */
export function fetchGlossary(token: string, roomId: string): Promise<RoomGlossaryDto> {
  return request(`/api/rooms/${roomId}/glossary`, { token });
}

/** Owner only: the whole list replaces what the room had (FR-44). */
export function saveGlossary(
  token: string,
  roomId: string,
  terms: readonly string[],
): Promise<RoomGlossaryDto> {
  return request(`/api/rooms/${roomId}/glossary`, { token, method: 'PUT', body: { terms } });
}

/** The room's translator for new messages; members read the choice (Phase 6.6). */
export function fetchRoomSettings(token: string, roomId: string): Promise<RoomSettingsDto> {
  return request(`/api/rooms/${roomId}/settings`, { token });
}

/** Owner only; applies to messages sent from now on (Phase 6.6). */
export function saveRoomProvider(
  token: string,
  roomId: string,
  provider: ProviderPreference,
): Promise<RoomSettingsDto> {
  return request(`/api/rooms/${roomId}/settings`, { token, method: 'PUT', body: { provider } });
}

/** A reader flags one translation they read; a repeat flag changes nothing (Phase 6.6). */
export async function reportTranslation(
  token: string,
  roomId: string,
  messageId: string,
  targetLang: string,
): Promise<void> {
  await request(`/api/rooms/${roomId}/messages/${messageId}/translation-report`, {
    token,
    method: 'POST',
    body: { targetLang },
  });
}

/** Owner only: every flagged translation, newest first (Phase 6.6). */
export function fetchTranslationReports(
  token: string,
  roomId: string,
): Promise<RoomTranslationReportsDto> {
  return request(`/api/rooms/${roomId}/translation-reports`, { token });
}

/** Every earlier version of one message, oldest first (FR-43). */
export function fetchMessageEdits(
  token: string,
  roomId: string,
  messageId: string,
): Promise<MessageEditsDto> {
  return request(`/api/rooms/${roomId}/messages/${messageId}/edits`, { token });
}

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
