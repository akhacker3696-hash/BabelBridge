/**
 * Durable-path verification (docs/08 §5): drives the real Postgres + Redis adapters
 * through the public HTTP and socket API, then reports what it saw.
 *
 * It is not a unit test. It needs a running server with `STORE=postgres` and a reachable
 * Postgres + Redis. Every other suite builds the memory store, so this is the only check
 * that proves the durable path.
 *
 * Run:
 *   BASE_URL=http://127.0.0.1:3002 npm --prefix apps/server run verify:durable
 *   RESUME_CODE=ABCD1234 BASE_URL=http://127.0.0.1:3002 npm --prefix apps/server run verify:durable
 *
 * The second form is the restart check: it rejoins the room the first run created and
 * asserts that the history survived and that the next message continues the `seq`
 * sequence instead of restarting at 1.
 */

import { randomUUID } from 'node:crypto';
import type {
  AccountSessionDto,
  Ack,
  ClientToServerEvents,
  GuestSessionDto,
  MemberDto,
  MessageDto,
  RoomSummaryDto,
  ServerToClientEvents,
  SessionDto,
  TranslationDto,
} from '@babelbridge/shared';
import { io as connect, type Socket } from 'socket.io-client';

type Client = Socket<ServerToClientEvents, ClientToServerEvents>;

type JoinData = {
  readonly room: RoomSummaryDto;
  readonly members: MemberDto[];
  readonly messages: MessageDto[];
};

const BASE_URL = (process.env.BASE_URL ?? 'http://127.0.0.1:3001').replace(/\/$/, '');
const RESUME_CODE = (process.env.RESUME_CODE ?? '').trim();
const ACK_TIMEOUT_MS = 10_000;
const EVENT_TIMEOUT_MS = 20_000;

function fail(message: string): never {
  throw new Error(message);
}

async function post<T>(path: string, body: unknown, token?: string): Promise<T> {
  const response = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  const payload = (await response.json()) as unknown;
  if (!response.ok) fail(`${path} returned HTTP ${response.status}: ${JSON.stringify(payload)}`);
  return payload as T;
}

function openSocket(token: string): Client {
  return connect(BASE_URL, {
    path: '/socket.io',
    transports: ['websocket'],
    auth: { token },
  });
}

function join(socket: Client, roomId: string, sinceSeq: number | null): Promise<JoinData> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('room:join ack timed out')), ACK_TIMEOUT_MS);
    socket.emit('room:join', { roomId, sinceSeq }, (response: Ack<JoinData>) => {
      clearTimeout(timer);
      if (response.ok) resolve(response.data);
      else reject(new Error(`room:join failed: ${response.error.code}`));
    });
  });
}

function send(socket: Client, roomId: string, text: string): Promise<{ messageId: string; seq: number }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('message:send ack timed out')), ACK_TIMEOUT_MS);
    socket.emit('message:send', { clientId: randomUUID(), roomId, text }, (response) => {
      clearTimeout(timer);
      if (response.ok) resolve(response.data);
      else reject(new Error(`message:send failed: ${response.error.code}`));
    });
  });
}

function edit(socket: Client, roomId: string, messageId: string, text: string): Promise<MessageDto> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('message:edit ack timed out')), ACK_TIMEOUT_MS);
    socket.emit('message:edit', { roomId, messageId, text }, (response) => {
      clearTimeout(timer);
      if (response.ok) resolve(response.data.message);
      else reject(new Error(`message:edit failed: ${response.error.code}`));
    });
  });
}

function remove(socket: Client, roomId: string, messageId: string): Promise<{ seq: number }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('message:delete ack timed out')), ACK_TIMEOUT_MS);
    socket.emit('message:delete', { roomId, messageId }, (response) => {
      clearTimeout(timer);
      if (response.ok) resolve(response.data);
      else reject(new Error(`message:delete failed: ${response.error.code}`));
    });
  });
}

/** Resolves with the first payload the predicate accepts, or rejects on timeout. */
function waitFor<T>(
  register: (accept: (payload: T) => void) => () => void,
  predicate: (payload: T) => boolean,
  label: string,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unregister();
      reject(new Error(`timed out waiting for ${label}`));
    }, EVENT_TIMEOUT_MS);
    const unregister = register((payload) => {
      if (!predicate(payload)) return;
      clearTimeout(timer);
      unregister();
      resolve(payload);
    });
  });
}

function waitForNew(socket: Client, text: string): Promise<MessageDto> {
  return waitFor<{ message: MessageDto }>(
    (accept) => {
      const handler = (payload: { message: MessageDto }): void => accept(payload);
      socket.on('message:new', handler);
      return () => socket.off('message:new', handler);
    },
    (payload) => payload.message.text === text,
    `message:new "${text}"`,
  ).then((payload) => payload.message);
}

function waitForEdited(socket: Client, text: string): Promise<MessageDto> {
  return waitFor<{ message: MessageDto }>(
    (accept) => {
      const handler = (payload: { message: MessageDto }): void => accept(payload);
      socket.on('message:edited', handler);
      return () => socket.off('message:edited', handler);
    },
    (payload) => payload.message.text === text,
    `message:edited "${text}"`,
  ).then((payload) => payload.message);
}

function waitForDeleted(socket: Client, messageId: string): Promise<{ seq: number }> {
  return waitFor<{ messageId: string; seq: number }>(
    (accept) => {
      const handler = (payload: { messageId: string; seq: number }): void => accept(payload);
      socket.on('message:deleted', handler);
      return () => socket.off('message:deleted', handler);
    },
    (payload) => payload.messageId === messageId,
    `message:deleted ${messageId}`,
  );
}

/**
 * Records every `message:translated` from now on, so a translation that lands between the
 * ack and the assertion is not missed. `forget` drops a message's old translations before
 * an edit, which is what makes the re-translation observable.
 */
function collectTranslations(socket: Client): {
  waitFor(messageId: string, lang: string): Promise<TranslationDto>;
  forget(messageId: string): void;
  stop(): void;
} {
  const seen = new Map<string, Record<string, TranslationDto>>();
  const waiters: { messageId: string; lang: string; resolve: (value: TranslationDto) => void }[] = [];

  const handler = (payload: {
    messageId: string;
    translations: Record<string, TranslationDto>;
  }): void => {
    seen.set(payload.messageId, { ...(seen.get(payload.messageId) ?? {}), ...payload.translations });
    for (const waiter of [...waiters]) {
      const value = seen.get(waiter.messageId)?.[waiter.lang];
      if (value === undefined) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(value);
    }
  };
  socket.on('message:translated', handler);

  return {
    waitFor: (messageId, lang) =>
      new Promise((resolve, reject) => {
        const existing = seen.get(messageId)?.[lang];
        if (existing !== undefined) {
          resolve(existing);
          return;
        }
        const timer = setTimeout(() => {
          reject(new Error(`timed out waiting for the ${lang} translation of ${messageId}`));
        }, EVENT_TIMEOUT_MS);
        waiters.push({
          messageId,
          lang,
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
        });
      }),
    forget: (messageId) => {
      seen.delete(messageId);
    },
    stop: () => socket.off('message:translated', handler),
  };
}

function expect(condition: boolean, message: string): void {
  if (!condition) fail(message);
}

async function freshRun(): Promise<Record<string, unknown>> {
  const mira = await post<GuestSessionDto>('/api/auth/guest', {
    displayName: 'Mira',
    language: 'en',
  });
  const kenji = await post<GuestSessionDto>('/api/auth/guest', {
    displayName: 'Kenji',
    language: 'ja',
  });
  const created = await post<{ room: RoomSummaryDto }>(
    '/api/rooms',
    { name: 'Durable check', defaultLanguage: 'en' },
    mira.token,
  );
  await post(`/api/rooms/${encodeURIComponent(created.room.code)}/join`, {}, kenji.token);

  const miraSocket = openSocket(mira.token);
  const kenjiSocket = openSocket(kenji.token);
  await Promise.all([
    join(miraSocket, created.room.id, null),
    join(kenjiSocket, created.room.id, null),
  ]);
  const translations = collectTranslations(kenjiSocket);

  // Listeners go up before the emit: the broadcast follows the ack, so a listener added
  // after the ack can miss the event it is waiting for.

  // 1. Send → ack → the other member hears it, then the translation follows.
  const heardPromise = waitForNew(kenjiSocket, 'durable hello');
  const first = await send(miraSocket, created.room.id, 'durable hello');
  expect(first.seq === 1, `first message should be seq 1, got ${first.seq}`);
  const heard = await heardPromise;
  expect(heard.seq === 1, `Kenji should hear seq 1, got ${heard.seq}`);
  const translated = await translations.waitFor(first.messageId, 'ja');
  expect(translated.text === '[ja] durable hello', `unexpected translation: ${translated.text}`);

  // 2. Edit replaces the text in place and re-translates it.
  const editedPromise = waitForEdited(kenjiSocket, 'durable hello v2');
  translations.forget(first.messageId);
  const edited = await edit(miraSocket, created.room.id, first.messageId, 'durable hello v2');
  expect(edited.seq === 1, 'an edit must not change seq');
  expect(edited.editedAt !== null, 'an edit must set editedAt');
  const editedHeard = await editedPromise;
  expect(editedHeard.id === first.messageId, 'the edit must keep the message id');
  const reTranslated = await translations.waitFor(first.messageId, 'ja');
  expect(
    reTranslated.text === '[ja] durable hello v2',
    `unexpected re-translation: ${reTranslated.text}`,
  );

  // 3. Delete removes the row and keeps the gap; the next message continues the sequence.
  const secondHeard = waitForNew(kenjiSocket, 'second');
  const second = await send(miraSocket, created.room.id, 'second');
  expect(second.seq === 2, `second message should be seq 2, got ${second.seq}`);
  await secondHeard;
  const deletedPromise = waitForDeleted(kenjiSocket, second.messageId);
  const deleted = await remove(miraSocket, created.room.id, second.messageId);
  expect(deleted.seq === 2, 'the delete must report the removed seq');
  await deletedPromise;
  const third = await send(miraSocket, created.room.id, 'third');
  expect(third.seq === 3, `the seq gap must not be reused: expected 3, got ${third.seq}`);

  // 4. Accounts: sign-up, recover with the code, sign in with the new passphrase.
  const handle = `durable_${Date.now().toString(36)}`;
  const signedUp = await post<AccountSessionDto>('/api/auth/sign-up', {
    handle,
    passphrase: 'first-passphrase-1',
    displayName: 'Durable',
    language: 'en',
  });
  expect(signedUp.recoveryCode.length > 0, 'sign-up must return a recovery code');
  const recovered = await post<AccountSessionDto>('/api/auth/recover', {
    handle,
    recoveryCode: signedUp.recoveryCode.toLowerCase().replace(/-/g, ''),
    newPassphrase: 'second-passphrase-2',
  });
  expect(recovered.token !== signedUp.token, 'recovery must issue a new token');
  const signedIn = await post<SessionDto>('/api/auth/sign-in', {
    handle,
    passphrase: 'second-passphrase-2',
  });
  expect(signedIn.user.id === signedUp.user.id, 'sign-in must return the same account');

  translations.stop();
  miraSocket.disconnect();
  kenjiSocket.disconnect();

  return {
    mode: 'fresh',
    roomCode: created.room.code,
    seqs: [first.seq, second.seq, third.seq],
    translation: translated.text,
    reTranslation: reTranslated.text,
    editedAtSet: edited.editedAt !== null,
    deleteKeptGap: third.seq === 3,
    account: handle,
    recovery: 'ok',
  };
}

async function resumeRun(): Promise<Record<string, unknown>> {
  const guest = await post<GuestSessionDto>('/api/auth/guest', {
    displayName: 'After restart',
    language: 'en',
  });
  const joined = await post<{ room: RoomSummaryDto }>(
    `/api/rooms/${encodeURIComponent(RESUME_CODE)}/join`,
    {},
    guest.token,
  );
  const socket = openSocket(guest.token);
  const data = await join(socket, joined.room.id, null);

  const texts = data.messages.map((message) => message.text);
  const maxSeq = data.messages.reduce((max, message) => Math.max(max, message.seq), 0);
  expect(texts.includes('durable hello v2'), `history lost the edited message: ${texts.join(' | ')}`);
  expect(texts.includes('third'), `history lost the last message: ${texts.join(' | ')}`);
  expect(!texts.includes('second'), 'the deleted message came back after the restart');

  const next = await send(socket, joined.room.id, 'after restart');
  expect(
    next.seq === maxSeq + 1,
    `seq must continue after a restart: history max ${maxSeq}, new ${next.seq}`,
  );

  socket.disconnect();
  return {
    mode: 'resume',
    roomCode: RESUME_CODE,
    historyCount: data.messages.length,
    historyMaxSeq: maxSeq,
    newSeq: next.seq,
    seqContinued: next.seq === maxSeq + 1,
  };
}

const report = RESUME_CODE === '' ? await freshRun() : await resumeRun();
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
