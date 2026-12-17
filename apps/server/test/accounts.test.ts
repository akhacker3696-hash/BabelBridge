/**
 * Accounts (Phase 6.3, ADR-018): passphrase sign-up, sign-in and revocation.
 *
 * Real HTTP against the memory store. The Postgres adapter implements the same port and
 * is covered by no test here — this machine has no database.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AppError,
  type AccountSessionDto,
  type GuestSessionDto,
  type MeDto,
  type SessionDto,
  type SessionInfoDto,
} from '@babelbridge/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTokenService } from '../src/auth/tokens.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/http/app.js';
import { createLogger } from '../src/logger.js';
import { createAccountService } from '../src/services/accounts.js';
import { createMessageService } from '../src/services/messages.js';
import { createRoomService } from '../src/services/rooms.js';
import { createGlossaryService } from '../src/services/glossary.js';
import { createUserService } from '../src/services/users.js';
import {
  createMemoryIdempotency,
  createMemorySequence,
  createMemoryStore,
} from '../src/store/memory.js';
import { generousLimiter } from './support/generous-limits.js';

const logger = createLogger({ level: 'error', sink: () => undefined });
const config = loadConfig({
  DATABASE_URL: 'postgresql://babel:babel@localhost:5432/babelbridge',
  REDIS_URL: 'redis://localhost:6379/0',
  JWT_SECRET: 'local-dev-only-3f9c1a7e5b2d8c4f6a0e9b7d5c3a1f8e',
  STORE: 'memory',
  APP_ENV: 'local',
} as NodeJS.ProcessEnv);

const store = createMemoryStore();

let server: Server;
let baseUrl = '';

beforeAll(async () => {
  // The session check is what makes sign-out mean anything.
  const tokens = createTokenService(config.jwtSecret, {
    isActive: (sessionId) => store.isSessionActive(sessionId),
  });

  const app = createApp({
    config,
    logger,
    startedAt: Date.now(),
    providerName: 'fake',
    probes: {
      db: async () => ({ ok: true }),
      redis: async () => ({ ok: true }),
      provider: async () => ({ ok: true }),
      budgetUsedToday: async () => null,
    },
    tokens,
    users: createUserService({ store, tokens }),
    accounts: createAccountService({ store, tokens, logger }),
    rooms: createRoomService({ store }),
    glossary: createGlossaryService({ store }),
    messages: createMessageService({
      store,
      sequence: createMemorySequence(),
      idempotency: createMemoryIdempotency(),
      logger,
    }),
    rateLimiter: generousLimiter(),
  });

  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected an IP listener');
  baseUrl = `http://127.0.0.1:${(address as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

type ErrorBody = { error: { code: string } };

async function call<T>(
  path: string,
  init: { method?: string; body?: unknown; token?: string } = {},
): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.token !== undefined) headers.authorization = `Bearer ${init.token}`;

  const response = await fetch(`${baseUrl}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const body = (await response.json().catch(() => null)) as T;
  return { status: response.status, body };
}

const PASSPHRASE = 'correct-horse-battery';

async function signUp(handle: string): Promise<SessionDto> {
  const result = await call<SessionDto>('/api/auth/sign-up', {
    method: 'POST',
    body: { handle, passphrase: PASSPHRASE, displayName: handle, language: 'en' },
  });
  expect(result.status).toBe(201);
  return result.body;
}

/** A fresh sign-in, the way a returning user on another device arrives. */
async function signIn(handle: string): Promise<SessionDto> {
  const result = await call<SessionDto>('/api/auth/sign-in', {
    method: 'POST',
    body: { handle, passphrase: PASSPHRASE },
  });
  expect(result.status).toBe(200);
  return result.body;
}

describe('sign-up', () => {
  it('creates an account whose token works and is not a guest', async () => {
    const session = await signUp('mira');

    expect(session.user.isGuest).toBe(false);
    const me = await call<MeDto>('/api/me', { token: session.token });
    expect(me.status).toBe(200);
    expect(me.body.user.isGuest).toBe(false);
  });

  it('refuses a duplicate handle with 409', async () => {
    await signUp('kenji');
    const again = await call<ErrorBody>('/api/auth/sign-up', {
      method: 'POST',
      body: { handle: 'kenji', passphrase: PASSPHRASE, displayName: 'Kenji', language: 'ja' },
    });

    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('HANDLE_TAKEN');
  });

  it('rejects a short passphrase before creating anything', async () => {
    const result = await call<ErrorBody>('/api/auth/sign-up', {
      method: 'POST',
      body: { handle: 'ana', passphrase: 'short', displayName: 'Ana', language: 'pt-BR' },
    });

    expect(result.status).toBe(400);
    expect(result.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('sign-in', () => {
  it('treats the handle as case-insensitive', async () => {
    await signUp('Nao');
    const session = await signIn('NAO');

    expect(session.user.id).toBeTypeOf('string');
  });

  it('answers the same error for a wrong passphrase and an unknown handle', async () => {
    await signUp('dev');

    const wrong = await call<ErrorBody>('/api/auth/sign-in', {
      method: 'POST',
      body: { handle: 'dev', passphrase: 'not-the-passphrase' },
    });
    const missing = await call<ErrorBody>('/api/auth/sign-in', {
      method: 'POST',
      body: { handle: 'nobody', passphrase: 'not-the-passphrase' },
    });

    expect(wrong.status).toBe(401);
    expect(missing.status).toBe(401);
    expect(wrong.body.error.code).toBe('AUTH_BAD_CREDENTIALS');
    expect(missing.body.error.code).toBe('AUTH_BAD_CREDENTIALS');
  });
});

describe('claiming a guest', () => {
  it('keeps the room the guest already has, and signs in to it', async () => {
    const guest = await call<GuestSessionDto>('/api/auth/guest', {
      method: 'POST',
      body: { displayName: 'Ana', language: 'pt-BR' },
    });
    const created = await call<{ room: { id: string } }>('/api/rooms', {
      method: 'POST',
      token: guest.body.token,
      body: { name: 'Kept room' },
    });

    const claimed = await call<SessionDto>('/api/auth/claim', {
      method: 'POST',
      token: guest.body.token,
      body: { handle: 'ana', passphrase: PASSPHRASE },
    });
    expect(claimed.status).toBe(200);
    expect(claimed.body.user.isGuest).toBe(false);
    expect(claimed.body.user.displayName).toBe('Ana');

    // The new token still points at the same user, so the room is still there.
    const me = await call<MeDto>('/api/me', { token: claimed.body.token });
    expect(me.body.rooms.map((room) => room.id)).toContain(created.body.room.id);

    // And the account can sign in later and see it again.
    const signedIn = await signIn('ana');
    const after = await call<MeDto>('/api/me', { token: signedIn.token });
    expect(after.body.rooms.map((room) => room.id)).toContain(created.body.room.id);
  });

  it('refuses a second claim and a used handle', async () => {
    await signUp('taken_handle');
    const guest = await call<GuestSessionDto>('/api/auth/guest', {
      method: 'POST',
      body: { displayName: 'Dev', language: 'en' },
    });

    const conflict = await call<ErrorBody>('/api/auth/claim', {
      method: 'POST',
      token: guest.body.token,
      body: { handle: 'taken_handle', passphrase: PASSPHRASE },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('HANDLE_TAKEN');

    await call<SessionDto>('/api/auth/claim', {
      method: 'POST',
      token: guest.body.token,
      body: { handle: 'dev_claim', passphrase: PASSPHRASE },
    });
    const twice = await call<ErrorBody>('/api/auth/claim', {
      method: 'POST',
      token: guest.body.token,
      body: { handle: 'dev_claim2', passphrase: PASSPHRASE },
    });
    expect(twice.status).toBe(403);
  });
});

describe('the account is the durable identity', () => {
  it('brings the rooms back after a sign-out and a fresh sign-in', async () => {
    const first = await signUp('keeper');
    const created = await call<{ room: { id: string } }>('/api/rooms', {
      method: 'POST',
      token: first.token,
      body: { name: 'Kept room' },
    });
    expect(created.status).toBe(201);

    expect((await call<null>('/api/auth/sign-out', { method: 'POST', token: first.token })).status).toBe(204);

    const second = await signIn('keeper');
    const me = await call<MeDto>('/api/me', { token: second.token });
    expect(me.body.rooms.map((room) => room.id)).toContain(created.body.room.id);
  });
});

describe('revocation', () => {
  it('kills every session of the account on sign-out', async () => {
    await signUp('revoked');
    const first = await signIn('revoked');
    const second = await signIn('revoked');

    expect((await call<MeDto>('/api/me', { token: first.token })).status).toBe(200);
    const out = await call<null>('/api/auth/sign-out', {
      method: 'POST',
      token: first.token,
    });
    expect(out.status).toBe(204);

    // Both tokens are dead, not just the one that asked.
    const afterFirst = await call<ErrorBody>('/api/me', { token: first.token });
    const afterSecond = await call<ErrorBody>('/api/me', { token: second.token });
    expect(afterFirst.status).toBe(401);
    expect(afterFirst.body.error.code).toBe('SESSION_REVOKED');
    expect(afterSecond.body.error.code).toBe('SESSION_REVOKED');
  });

  it('leaves guest tokens stateless, so they still work', async () => {
    const guest = await call<GuestSessionDto>('/api/auth/guest', {
      method: 'POST',
      body: { displayName: 'Guest', language: 'en' },
    });

    expect((await call<MeDto>('/api/me', { token: guest.body.token })).status).toBe(200);
  });
});

describe('recovery codes', () => {
  const CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/;

  it('returns one code at sign-up and resets the passphrase with it', async () => {
    const created = await call<AccountSessionDto>('/api/auth/sign-up', {
      method: 'POST',
      body: { handle: 'reset_me', passphrase: PASSPHRASE, displayName: 'Reset', language: 'en' },
    });
    expect(created.status).toBe(201);
    expect(created.body.recoveryCode).toMatch(CODE_PATTERN);

    const recovered = await call<AccountSessionDto>('/api/auth/recover', {
      method: 'POST',
      // Lowercase and extra spaces must still work: people copy from paper.
      body: {
        handle: 'reset_me',
        recoveryCode: ` ${created.body.recoveryCode.toLowerCase()} `,
        newPassphrase: 'a-brand-new-secret',
      },
    });
    expect(recovered.status).toBe(200);
    expect(recovered.body.recoveryCode).not.toBe(created.body.recoveryCode);

    // The token from sign-up is dead: every session was revoked.
    expect((await call<ErrorBody>('/api/me', { token: created.body.token })).status).toBe(401);
    // The new token works, the new passphrase works, the old one does not.
    expect((await call<MeDto>('/api/me', { token: recovered.body.token })).status).toBe(200);
    const withNew = await call<SessionDto>('/api/auth/sign-in', {
      method: 'POST',
      body: { handle: 'reset_me', passphrase: 'a-brand-new-secret' },
    });
    expect(withNew.status).toBe(200);
    const withOld = await call<ErrorBody>('/api/auth/sign-in', {
      method: 'POST',
      body: { handle: 'reset_me', passphrase: PASSPHRASE },
    });
    expect(withOld.status).toBe(401);

    // A code is one use only: the same code cannot reset the account twice.
    const reused = await call<ErrorBody>('/api/auth/recover', {
      method: 'POST',
      body: {
        handle: 'reset_me',
        recoveryCode: created.body.recoveryCode,
        newPassphrase: 'a-third-secret-here',
      },
    });
    expect(reused.status).toBe(401);
    expect(reused.body.error.code).toBe('AUTH_BAD_CREDENTIALS');
  });

  it('answers the same error for a wrong code and an unknown handle', async () => {
    await signUp('guarded');

    const wrong = await call<ErrorBody>('/api/auth/recover', {
      method: 'POST',
      body: { handle: 'guarded', recoveryCode: 'AAAA-BBBB-CCCC-DDDD', newPassphrase: PASSPHRASE },
    });
    const missing = await call<ErrorBody>('/api/auth/recover', {
      method: 'POST',
      body: { handle: 'no_such_one', recoveryCode: 'AAAA-BBBB-CCCC-DDDD', newPassphrase: PASSPHRASE },
    });

    expect(wrong.status).toBe(401);
    expect(missing.status).toBe(401);
    expect(wrong.body.error.code).toBe('AUTH_BAD_CREDENTIALS');
    expect(missing.body.error.code).toBe('AUTH_BAD_CREDENTIALS');
  });

  it('rejects a malformed code or a short new passphrase before touching anything', async () => {
    await signUp('careful');

    const short = await call<ErrorBody>('/api/auth/recover', {
      method: 'POST',
      body: { handle: 'careful', recoveryCode: 'AAAA-BBBB-CCCC-DDDD', newPassphrase: 'short' },
    });
    const malformed = await call<ErrorBody>('/api/auth/recover', {
      method: 'POST',
      body: { handle: 'careful', recoveryCode: 'nope', newPassphrase: PASSPHRASE },
    });

    expect(short.status).toBe(400);
    expect(malformed.status).toBe(400);
    expect(short.body.error.code).toBe('VALIDATION_ERROR');
    expect(malformed.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('devices (per-session sign-out)', () => {
  type SessionsBody = { sessions: SessionInfoDto[] };

  const currentSidOf = (body: SessionsBody): string | undefined =>
    body.sessions.find((session) => session.current)?.sid;

  it('lists both live sessions and marks a different one for each caller', async () => {
    const first = await signUp('devices_a');
    const second = await signIn('devices_a');

    const fromFirst = await call<SessionsBody>('/api/me/sessions', { token: first.token });
    const fromSecond = await call<SessionsBody>('/api/me/sessions', { token: second.token });

    expect(fromFirst.status).toBe(200);
    expect(fromFirst.body.sessions).toHaveLength(2);
    expect(fromFirst.body.sessions.filter((session) => session.current)).toHaveLength(1);
    expect(fromSecond.body.sessions).toHaveLength(2);
    expect(currentSidOf(fromFirst.body)).not.toBe(currentSidOf(fromSecond.body));
  });

  it('revokes one device and leaves the caller signed in', async () => {
    const first = await signUp('devices_b');
    const second = await signIn('devices_b');
    const listed = await call<SessionsBody>('/api/me/sessions', { token: first.token });
    const otherSid = listed.body.sessions.find((session) => !session.current)?.sid;
    expect(otherSid).toBeTypeOf('string');

    const revoked = await call<null>(`/api/me/sessions/${String(otherSid)}/revoke`, {
      method: 'POST',
      token: first.token,
    });
    expect(revoked.status).toBe(204);

    // The other device's token is dead; the caller's own session still works.
    const dead = await call<ErrorBody>('/api/me', { token: second.token });
    expect(dead.status).toBe(401);
    expect(dead.body.error.code).toBe('SESSION_REVOKED');
    expect((await call<MeDto>('/api/me', { token: first.token })).status).toBe(200);

    // The list no longer offers it, and revoking it again is a miss.
    const after = await call<SessionsBody>('/api/me/sessions', { token: first.token });
    expect(after.body.sessions).toHaveLength(1);
    const again = await call<ErrorBody>(`/api/me/sessions/${String(otherSid)}/revoke`, {
      method: 'POST',
      token: first.token,
    });
    expect(again.status).toBe(404);
  });

  it("refuses another account's session id with 404", async () => {
    const owner = await signUp('devices_owner');
    const stranger = await signUp('devices_stranger');
    const strangerList = await call<SessionsBody>('/api/me/sessions', { token: stranger.token });
    const strangerSid = strangerList.body.sessions[0]?.sid;
    expect(strangerSid).toBeTypeOf('string');

    const attempt = await call<ErrorBody>(`/api/me/sessions/${String(strangerSid)}/revoke`, {
      method: 'POST',
      token: owner.token,
    });
    expect(attempt.status).toBe(404);
    expect(attempt.body.error.code).toBe('NOT_FOUND');
    // The stranger is untouched.
    expect((await call<MeDto>('/api/me', { token: stranger.token })).status).toBe(200);
  });

  it('rejects a session id that is not a UUID', async () => {
    const owner = await signUp('devices_uuid');
    const bad = await call<ErrorBody>('/api/me/sessions/not-a-uuid/revoke', {
      method: 'POST',
      token: owner.token,
    });

    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('answers an empty list for a guest, who has no session rows', async () => {
    const guest = await call<GuestSessionDto>('/api/auth/guest', {
      method: 'POST',
      body: { displayName: 'Visitor', language: 'en' },
    });
    const listed = await call<SessionsBody>('/api/me/sessions', { token: guest.body.token });

    expect(listed.status).toBe(200);
    expect(listed.body.sessions).toEqual([]);
  });
});

describe('fail closed', () => {
  it('refuses a `sid` token when no session checker is configured', async () => {
    const tokens = createTokenService(config.jwtSecret);
    const issued = await tokens.sign(
      { id: '6f1c2a10-8f5e-4b8e-9c1a-1f2b3c4d5e6f', displayName: 'Mira', language: 'en', isGuest: false },
      { sessionId: '0b7f4a52-7d0e-4c65-9a1b-2c3d4e5f6a7b' },
    );

    await expect(tokens.verify(issued.token)).rejects.toBeInstanceOf(AppError);
  });
});
