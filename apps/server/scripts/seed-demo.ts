/**
 * Demo seed (docs/04 task 5.8): three people, three languages, one room with a little history.
 *
 * It uses only the public API — HTTP for identity and membership, `message:send` over the socket
 * because the product has no REST send route — so it behaves the same against `STORE=memory` and
 * Postgres. Safe to re-run: every run creates a new room with a new join code.
 *
 *   API_URL=http://127.0.0.1:3001 bun apps/server/scripts/seed-demo.ts
 */

import type { ClientToServerEvents, GuestSessionDto, ServerToClientEvents } from '@babelbridge/shared';
import { io as connect, type Socket } from 'socket.io-client';

type Client = Socket<ServerToClientEvents, ClientToServerEvents>;

const BASE = (process.env.API_URL ?? 'http://127.0.0.1:3001').replace(/\/+$/, '');
const ROOM_NAME = 'Demo — three languages';
const ACK_TIMEOUT_MS = 10_000;

async function post<T>(path: string, body: unknown, token?: string): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const detail =
      typeof payload === 'object' && payload !== null && 'error' in payload
        ? JSON.stringify((payload as { error: unknown }).error)
        : `HTTP ${response.status}`;
    throw new Error(`${path} failed: ${detail}`);
  }
  return payload as T;
}

const people = [
  { name: 'Mira', language: 'en' },
  { name: 'Kenji', language: 'ja' },
  { name: 'Ana', language: 'pt-BR' },
] as const;

const lines: Record<string, readonly string[]> = {
  Mira: [
    'Good morning! Ready for the demo?',
    'Write in your own language — everyone else reads it in theirs.',
  ],
  Kenji: ['おはよう。デモの準備はできています。', 'このメッセージは英語とポルトガル語で読めます。'],
  Ana: ['Bom dia! Vamos começar a demonstração.', 'A tradução chega um instante depois da mensagem.'],
};

/** Connect, join, send in order, disconnect. Each ack is the same contract the UI uses. */
async function seedMessages(guest: GuestSessionDto, roomId: string, texts: readonly string[]): Promise<void> {
  const socket: Client = connect(BASE, {
    path: '/socket.io',
    transports: ['websocket'],
    auth: { token: guest.token },
  });

  const acked = (send: (done: (error?: Error) => void) => void): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ack timed out')), ACK_TIMEOUT_MS);
      send((error) => {
        clearTimeout(timer);
        if (error === undefined) resolve();
        else reject(error);
      });
    });

  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', (error: Error) => reject(error));
    });

    await acked((done) => {
      socket.emit('room:join', { roomId, sinceSeq: null }, (response) => {
        done(response.ok ? undefined : new Error(`room:join ${response.error.code}`));
      });
    });

    for (const text of texts) {
      await acked((done) => {
        socket.emit(
          'message:send',
          { clientId: crypto.randomUUID(), roomId, text },
          (response) => {
            done(response.ok ? undefined : new Error(`message:send ${response.error.code}`));
          },
        );
      });
    }
  } finally {
    socket.disconnect();
  }
}

const guests: GuestSessionDto[] = [];
for (const person of people) {
  guests.push(
    await post<GuestSessionDto>('/api/auth/guest', {
      displayName: person.name,
      language: person.language,
    }),
  );
}

const owner = guests[0];
if (owner === undefined) throw new Error('no guests created');
const created = await post<{ room: { id: string; code: string } }>(
  '/api/rooms',
  { name: ROOM_NAME, defaultLanguage: 'en' },
  owner.token,
);

for (const guest of guests.slice(1)) {
  await post(`/api/rooms/${encodeURIComponent(created.room.code)}/join`, {}, guest.token);
}

for (const [index, guest] of guests.entries()) {
  const person = people[index];
  if (person === undefined) continue;
  await seedMessages(guest, created.room.id, lines[person.name] ?? []);
}

process.stdout.write(
  [
    '',
    'Demo room seeded.',
    `  Room:   ${ROOM_NAME}`,
    `  Code:   ${created.room.code}`,
    `  People: ${people.map((person) => `${person.name} (${person.language})`).join(', ')}`,
    '',
    `Open ${BASE.replace(/:\d+$/, ':5173')} and join with the code once per person.`,
    '',
  ].join('\n'),
);
