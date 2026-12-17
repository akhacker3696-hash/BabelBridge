import { beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { SendMessageInput, SessionUser } from '@babelbridge/shared';
import { createLogger } from '../src/logger.js';
import { createMessageService, type MessageService } from '../src/services/messages.js';
import { createMemoryIdempotency, createMemorySequence, createMemoryStore } from '../src/store/memory.js';
import type { Store } from '../src/store/ports.js';

const logger = createLogger({ level: 'error', sink: () => undefined });

type Fixture = {
  store: Store;
  messages: MessageService;
  roomId: string;
  mira: SessionUser;
  kenji: SessionUser;
  outsider: SessionUser;
};

async function setup(): Promise<Fixture> {
  const store = createMemoryStore();
  const miraRow = await store.createUser({ displayName: 'Mira', language: 'pt-BR' });
  const kenjiRow = await store.createUser({ displayName: 'Kenji', language: 'ja' });
  const outsiderRow = await store.createUser({ displayName: 'Sam', language: 'de' });

  const room = await store.createRoomWithOwner({
    name: 'Design sync',
    code: 'DEMO2026',
    defaultLanguage: 'pt-BR',
    ownerId: miraRow.id,
  });
  await store.addMember(room.id, kenjiRow.id, 'member');

  const messages = createMessageService({
    store,
    sequence: createMemorySequence(),
    idempotency: createMemoryIdempotency(),
    logger,
  });

  const toSession = (row: typeof miraRow): SessionUser => ({
    id: row.id,
    displayName: row.displayName,
    language: row.language,
    isGuest: row.isGuest,
  });

  return {
    store,
    messages,
    roomId: room.id,
    mira: toSession(miraRow),
    kenji: toSession(kenjiRow),
    outsider: toSession(outsiderRow),
  };
}

function payload(roomId: string, text: string, clientId = randomUUID()): SendMessageInput {
  return { clientId, roomId, text };
}

describe('message:send', () => {
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await setup();
  });

  /** T-MSG-02 */
  it('returns the original row and duplicate:true for a repeated clientId', async () => {
    const clientId = randomUUID();
    const first = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'Bom dia', clientId));
    const second = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'Bom dia', clientId));

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.messageId).toBe(first.messageId);
    expect(second.seq).toBe(first.seq);
    expect(await fixture.store.listMessages(fixture.roomId, { limit: 50 })).toHaveLength(1);
  });

  it('finds the duplicate through Postgres even after the fast path is lost', async () => {
    const clientId = randomUUID();
    const first = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'Bom dia', clientId));

    // A second service instance with a cold idempotency cache (Redis flushed).
    const cold = createMessageService({
      store: fixture.store,
      sequence: createMemorySequence(),
      idempotency: createMemoryIdempotency(),
      logger,
    });
    const second = await cold.send(fixture.mira, payload(fixture.roomId, 'Bom dia', clientId));

    expect(second.duplicate).toBe(true);
    expect(second.messageId).toBe(first.messageId);
    expect(await fixture.store.listMessages(fixture.roomId, { limit: 50 })).toHaveLength(1);
  });

  it('rejects a clientId reused in another room instead of echoing that room content', async () => {
    const other = await fixture.store.createRoomWithOwner({
      name: 'Other',
      code: 'OTHER234',
      defaultLanguage: 'en',
      ownerId: fixture.mira.id,
    });
    const clientId = randomUUID();
    await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'secret', clientId));

    await expect(
      fixture.messages.send(fixture.mira, payload(other.id, 'secret', clientId)),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  /** T-MSG-01 */
  it('assigns strictly increasing seq per room across senders', async () => {
    const sent = [];
    for (let index = 0; index < 6; index += 1) {
      const user = index % 2 === 0 ? fixture.mira : fixture.kenji;
      sent.push(await fixture.messages.send(user, payload(fixture.roomId, `m${index}`, randomUUID())));
    }

    const seqs = sent.map((outcome) => outcome.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs[0]).toBe(1);
  });

  it('keeps seq counters per room', async () => {
    const other = await fixture.store.createRoomWithOwner({
      name: 'Other',
      code: 'OTHER234',
      defaultLanguage: 'en',
      ownerId: fixture.mira.id,
    });

    const here = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'one'));
    const there = await fixture.messages.send(fixture.mira, payload(other.id, 'two'));

    expect(here.seq).toBe(1);
    expect(there.seq).toBe(1);
  });

  it('refuses a non-member', async () => {
    await expect(
      fixture.messages.send(fixture.outsider, payload(fixture.roomId, 'hello')),
    ).rejects.toMatchObject({ code: 'ROOM_NOT_MEMBER' });
  });

  it('stores the original text untouched and keeps the sender language as the source language', async () => {
    const text = '  Olá\nmundo  ';
    const outcome = await fixture.messages.send(fixture.mira, payload(fixture.roomId, text));

    expect(outcome.message.text).toBe(text);
    expect(outcome.message.detectedSourceLang).toBe('pt-BR');
    expect(outcome.message.translations).toEqual({});
  });
});

describe('message:edit', () => {
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await setup();
  });

  it('replaces the text in place, keeps the seq, and drops stale translations', async () => {
    const sent = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'first text'));
    await fixture.store.saveTranslation({
      messageId: sent.messageId,
      targetLang: 'ja',
      text: '（旧）',
      provider: 'fake',
      status: 'translated',
    });

    const edited = await fixture.messages.editMessage(fixture.mira, {
      roomId: fixture.roomId,
      messageId: sent.messageId,
      text: 'second text',
    });

    expect(edited.message.text).toBe('second text');
    expect(edited.message.seq).toBe(sent.seq);
    expect(edited.message.editedAt).not.toBeNull();
    expect(edited.message.translations).toEqual({});

    const [stored] = await fixture.store.listMessages(fixture.roomId, { limit: 50 });
    expect(stored?.text).toBe('second text');
    expect(stored?.seq).toBe(sent.seq);
    expect(await fixture.store.listTranslations([sent.messageId], 'ja')).toEqual(new Map());

    // What a reader reloads is the new text.
    const history = await fixture.messages.history(fixture.kenji.id, fixture.roomId, {
      limit: 50,
      readerLanguage: 'ja',
    });
    expect(history.messages[0]?.text).toBe('second text');
  });

  it('refuses another member, a non-member and a message from another room', async () => {
    const sent = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'mine'));
    const other = await fixture.store.createRoomWithOwner({
      name: 'Other',
      code: 'OTHER234',
      defaultLanguage: 'en',
      ownerId: fixture.mira.id,
    });

    await expect(
      fixture.messages.editMessage(fixture.kenji, {
        roomId: fixture.roomId,
        messageId: sent.messageId,
        text: 'hijacked',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      fixture.messages.editMessage(fixture.outsider, {
        roomId: fixture.roomId,
        messageId: sent.messageId,
        text: 'hijacked',
      }),
    ).rejects.toMatchObject({ code: 'ROOM_NOT_MEMBER' });

    await expect(
      fixture.messages.editMessage(fixture.mira, {
        roomId: other.id,
        messageId: sent.messageId,
        text: 'hijacked',
      }),
    ).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });

    // Nothing changed.
    const [stored] = await fixture.store.listMessages(fixture.roomId, { limit: 50 });
    expect(stored?.text).toBe('mine');
    expect(stored?.editedAt).toBeNull();
  });

  it('keeps the message source language when the editing session uses another language', async () => {
    const sent = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'first text'));

    // Same author and message, but a session whose language changed after the send.
    const edited = await fixture.messages.editMessage(
      { ...fixture.mira, language: 'en' },
      { roomId: fixture.roomId, messageId: sent.messageId, text: 'second text' },
    );

    expect(edited.message.detectedSourceLang).toBe('pt-BR');
    const [stored] = await fixture.store.listMessages(fixture.roomId, { limit: 50 });
    expect(stored?.detectedSourceLang).toBe('pt-BR');
  });

  it('refuses a message that was deleted', async () => {
    const sent = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'gone'));
    await fixture.messages.deleteMessage(fixture.mira, {
      roomId: fixture.roomId,
      messageId: sent.messageId,
    });

    await expect(
      fixture.messages.editMessage(fixture.mira, {
        roomId: fixture.roomId,
        messageId: sent.messageId,
        text: 'too late',
      }),
    ).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
  });
});

describe('message:edits (history)', () => {
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await setup();
  });

  it('keeps every replaced version, oldest first, and leaves the current text out', async () => {
    const sent = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'v1'));
    await fixture.messages.editMessage(fixture.mira, {
      roomId: fixture.roomId,
      messageId: sent.messageId,
      text: 'v2',
    });
    await fixture.messages.editMessage(fixture.mira, {
      roomId: fixture.roomId,
      messageId: sent.messageId,
      text: 'v3',
    });

    // Any member may read it, not only the author.
    const history = await fixture.messages.listEdits(
      fixture.kenji.id,
      fixture.roomId,
      sent.messageId,
    );
    expect(history.edits.map((edit) => edit.text)).toEqual(['v1', 'v2']);
    expect(history.edits.every((edit) => !Number.isNaN(Date.parse(edit.editedAt)))).toBe(true);
  });

  it('answers an empty list before the first edit', async () => {
    const sent = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'never edited'));

    expect(await fixture.messages.listEdits(fixture.kenji.id, fixture.roomId, sent.messageId)).toEqual({
      edits: [],
    });
  });

  it('refuses a non-member, another room and an unknown message', async () => {
    const sent = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'v1'));
    await fixture.messages.editMessage(fixture.mira, {
      roomId: fixture.roomId,
      messageId: sent.messageId,
      text: 'v2',
    });
    const other = await fixture.store.createRoomWithOwner({
      name: 'Other',
      code: 'OTHER999',
      defaultLanguage: 'en',
      ownerId: fixture.mira.id,
    });

    await expect(
      fixture.messages.listEdits(fixture.outsider.id, fixture.roomId, sent.messageId),
    ).rejects.toMatchObject({ code: 'ROOM_NOT_MEMBER' });

    // The room in the URL must be the message's own room, or the membership check is useless.
    await expect(
      fixture.messages.listEdits(fixture.mira.id, other.id, sent.messageId),
    ).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });

    await expect(
      fixture.messages.listEdits(fixture.mira.id, fixture.roomId, randomUUID()),
    ).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
  });

  it('goes with the message when it is deleted', async () => {
    const sent = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'v1'));
    await fixture.messages.editMessage(fixture.mira, {
      roomId: fixture.roomId,
      messageId: sent.messageId,
      text: 'v2',
    });
    await fixture.messages.deleteMessage(fixture.mira, {
      roomId: fixture.roomId,
      messageId: sent.messageId,
    });

    await expect(
      fixture.messages.listEdits(fixture.kenji.id, fixture.roomId, sent.messageId),
    ).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    expect(await fixture.store.listMessageEdits(sent.messageId)).toEqual([]);
  });
});

describe('message:delete', () => {
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await setup();
  });

  it('removes the author\'s own message and its translations', async () => {
    const sent = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'Bom dia'));
    await fixture.store.saveTranslation({
      messageId: sent.messageId,
      targetLang: 'ja',
      text: 'おはよう',
      provider: 'fake',
      status: 'translated',
    });

    const removed = await fixture.messages.deleteMessage(fixture.mira, {
      roomId: fixture.roomId,
      messageId: sent.messageId,
    });

    expect(removed).toEqual({
      messageId: sent.messageId,
      roomId: fixture.roomId,
      seq: sent.seq,
    });
    expect(await fixture.store.listMessages(fixture.roomId, { limit: 50 })).toEqual([]);
    expect(
      await fixture.store.listTranslations([sent.messageId], 'ja'),
    ).toEqual(new Map());
  });

  it('refuses another member and leaves the message in place', async () => {
    const sent = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'Bom dia'));

    await expect(
      fixture.messages.deleteMessage(fixture.kenji, {
        roomId: fixture.roomId,
        messageId: sent.messageId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await fixture.store.listMessages(fixture.roomId, { limit: 50 })).toHaveLength(1);
  });

  it('refuses a non-member and a message from another room', async () => {
    const sent = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'Bom dia'));
    const other = await fixture.store.createRoomWithOwner({
      name: 'Other',
      code: 'OTHER234',
      defaultLanguage: 'en',
      ownerId: fixture.mira.id,
    });

    await expect(
      fixture.messages.deleteMessage(fixture.outsider, {
        roomId: fixture.roomId,
        messageId: sent.messageId,
      }),
    ).rejects.toMatchObject({ code: 'ROOM_NOT_MEMBER' });

    // The message exists, but not in the room the caller named.
    await expect(
      fixture.messages.deleteMessage(fixture.mira, {
        roomId: other.id,
        messageId: sent.messageId,
      }),
    ).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
  });

  it('is not repeatable and never reuses the seq', async () => {
    const first = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'one'));
    const second = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'two'));

    await fixture.messages.deleteMessage(fixture.mira, {
      roomId: fixture.roomId,
      messageId: first.messageId,
    });
    await expect(
      fixture.messages.deleteMessage(fixture.mira, {
        roomId: fixture.roomId,
        messageId: first.messageId,
      }),
    ).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });

    // The gap stays; the next message gets seq 3, not the empty 1.
    const third = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'three'));
    expect(second.seq).toBe(2);
    expect(third.seq).toBe(3);
    expect(
      (await fixture.store.listMessages(fixture.roomId, { limit: 50 })).map((m) => m.seq),
    ).toEqual([2, 3]);
  });
});

describe('history', () => {
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await setup();
    for (let index = 1; index <= 12; index += 1) {
      await fixture.messages.send(fixture.mira, payload(fixture.roomId, `m${index}`));
    }
  });

  it('returns the last 50 ascending by seq for a cold start', async () => {
    const backfill = await fixture.messages.backfill(fixture.kenji.id, fixture.roomId, null, 'ja');

    expect(backfill.messages).toHaveLength(12);
    expect(backfill.messages.map((message) => message.seq)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(backfill.lastSeq).toBe(12);
  });

  it('returns only messages newer than sinceSeq', async () => {
    const backfill = await fixture.messages.backfill(fixture.kenji.id, fixture.roomId, 9, 'ja');

    expect(backfill.messages.map((message) => message.seq)).toEqual([10, 11, 12]);
    expect(backfill.lastSeq).toBe(12);
  });

  it('returns an empty page and the room lastSeq when nothing is new', async () => {
    const backfill = await fixture.messages.backfill(fixture.kenji.id, fixture.roomId, 12, 'ja');
    expect(backfill.messages).toEqual([]);
    expect(backfill.lastSeq).toBe(12);
  });

  it('paginates backwards without gaps or duplicates', async () => {
    const newest = await fixture.messages.history(fixture.kenji.id, fixture.roomId, { limit: 5, readerLanguage: 'ja' });
    expect(newest.messages.map((message) => message.seq)).toEqual([8, 9, 10, 11, 12]);
    expect(newest.hasMore).toBe(true);
    expect(newest.nextBeforeSeq).toBe(8);

    const older = await fixture.messages.history(fixture.kenji.id, fixture.roomId, {
      limit: 5,
      readerLanguage: 'ja',
      beforeSeq: newest.nextBeforeSeq ?? 0,
    });
    expect(older.messages.map((message) => message.seq)).toEqual([3, 4, 5, 6, 7]);

    const oldest = await fixture.messages.history(fixture.kenji.id, fixture.roomId, {
      limit: 5,
      readerLanguage: 'ja',
      beforeSeq: older.nextBeforeSeq ?? 0,
    });
    expect(oldest.messages.map((message) => message.seq)).toEqual([1, 2]);
    expect(oldest.hasMore).toBe(false);
    expect(oldest.nextBeforeSeq).toBeNull();
  });

  it('refuses history to a non-member', async () => {
    await expect(
      fixture.messages.history(fixture.outsider.id, fixture.roomId, {
        limit: 50,
        readerLanguage: 'de',
      }),
    ).rejects.toMatchObject({ code: 'ROOM_NOT_MEMBER' });
  });
});
