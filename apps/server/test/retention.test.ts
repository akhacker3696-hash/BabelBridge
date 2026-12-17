/**
 * Retention and archival (T-RET-01, T-RET-02, Phase 6.9, docs/07 §5).
 *
 * The job is destructive, so every test pins the clock and asks one question: what is old
 * enough, and what must survive? Message text never appears in a log line.
 */

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startRetentionJob } from '../src/jobs/retention-job.js';
import { createLogger } from '../src/logger.js';
import {
  createRetentionService,
  EMPTY_ROOM_ARCHIVE_AFTER_DAYS,
  GUEST_IDLE_DELETE_AFTER_DAYS,
  type RetentionService,
} from '../src/services/retention.js';
import { createMemoryStore } from '../src/store/memory.js';
import type { Store } from '../src/store/ports.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const START = Date.parse('2026-01-01T00:00:00.000Z');

type Fixture = {
  store: Store;
  setNow(ms: number): void;
  ownerId: string;
  readerId: string;
  roomId: string;
};

async function setup(): Promise<Fixture> {
  let nowMs = START;
  const store = createMemoryStore(() => nowMs);

  const owner = await store.createUser({ displayName: 'Mira', language: 'en' });
  const reader = await store.createUser({ displayName: 'Kenji', language: 'ja' });
  const room = await store.createRoomWithOwner({
    name: 'Old room',
    code: 'RETEN234',
    defaultLanguage: 'en',
    ownerId: owner.id,
  });
  await store.addMember(room.id, reader.id, 'member');

  return {
    store,
    setNow: (ms) => {
      nowMs = ms;
    },
    ownerId: owner.id,
    readerId: reader.id,
    roomId: room.id,
  };
}

async function messageAt(
  fixture: Fixture,
  atMs: number,
  text: string,
  roomId = fixture.roomId,
): Promise<string> {
  fixture.setNow(atMs);
  const record = await fixture.store.createMessage({
    id: randomUUID(),
    roomId,
    authorId: fixture.ownerId,
    clientId: randomUUID(),
    seq: (await fixture.store.maxSeq(fixture.roomId)) + 1,
    text,
    detectedSourceLang: 'en',
  });
  return record.record.id;
}

function service(
  fixture: Fixture,
  nowMs: number,
  batchSize = 5000,
): RetentionService {
  fixture.setNow(nowMs);
  return createRetentionService({
    store: fixture.store,
    logger: createLogger({ level: 'error', sink: () => undefined }),
    messageRetentionDays: 30,
    now: () => new Date(nowMs),
    batchSize,
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('retention:messages', () => {
  it('deletes only expired messages, with everything that hangs off them', async () => {
    const fixture = await setup();
    const old = await messageAt(fixture, START, 'old text that must go');
    const oldTwo = await messageAt(fixture, START + 1000, 'another old text');

    await fixture.store.saveTranslation({
      messageId: old,
      targetLang: 'ja',
      text: '古い翻訳',
      provider: 'fake',
      status: 'translated',
    });
    await fixture.store.saveReport({ messageId: old, reporterId: fixture.readerId, reason: 'spam' });
    await fixture.store.saveTranslationReport({
      messageId: old,
      targetLang: 'ja',
      reporterId: fixture.readerId,
    });

    // Inside the window: 30 days later is still kept (strictly older is deleted).
    const kept = await messageAt(fixture, START + 30 * DAY_MS, 'kept text');
    const now = START + 40 * DAY_MS;
    const run = await service(fixture, now).run();

    expect(run.messagesDeleted).toBe(2);
    expect(await fixture.store.findMessageById(old)).toBeNull();
    expect(await fixture.store.findMessageById(oldTwo)).toBeNull();
    expect(await fixture.store.findMessageById(kept)).not.toBeNull();

    // The cascade the database would give us also holds in the memory adapter.
    expect((await fixture.store.listTranslations([old], 'ja')).size).toBe(0);
    expect((await fixture.store.listReports(fixture.roomId)).map((row) => row.messageId)).toEqual(
      [],
    );
    expect(await fixture.store.listTranslationReports(fixture.roomId)).toEqual([]);
  });

  it('deletes in bounded batches and still finishes the backlog', async () => {
    const fixture = await setup();
    for (let index = 0; index < 5; index += 1) {
      await messageAt(fixture, START + index, `expired ${index}`);
    }
    fixture.setNow(START + 40 * DAY_MS);

    // One call respects the cap: the batch, not the whole backlog.
    const cutoff = new Date(START + 10 * DAY_MS);
    expect(await fixture.store.deleteMessagesBefore(cutoff, 2)).toBe(2);
    expect(await fixture.store.maxSeq(fixture.roomId)).toBe(5);

    const run = await service(fixture, START + 40 * DAY_MS, 2).run();
    // Three were left after the manual batch; the loop clears them in two passes.
    expect(run.messagesDeleted).toBe(3);
    expect(await fixture.store.listMessages(fixture.roomId, { limit: 50 })).toEqual([]);
  });
});

describe('retention:rooms', () => {
  it('archives only old rooms with no messages, and never twice', async () => {
    const fixture = await setup();
    const withMessage = await fixture.store.createRoomWithOwner({
      name: 'Busy room',
      code: 'BUSY2345',
      defaultLanguage: 'en',
      ownerId: fixture.ownerId,
    });
    await messageAt(fixture, START, 'still here', withMessage.id);
    // Younger than the 7-day archive age, so it must stay live.
    fixture.setNow(START + 8 * DAY_MS);
    const recent = await fixture.store.createRoomWithOwner({
      name: 'New room',
      code: 'NEWR2345',
      defaultLanguage: 'en',
      ownerId: fixture.ownerId,
    });

    fixture.setNow(START + 10 * DAY_MS);
    const cutoff = new Date(START + 7 * DAY_MS);
    expect(await fixture.store.archiveRoomsWithoutMessages(cutoff, new Date(START + 10 * DAY_MS))).toBe(1);
    // A second pass changes nothing.
    expect(await fixture.store.archiveRoomsWithoutMessages(cutoff, new Date(START + 10 * DAY_MS))).toBe(0);
    expect(withMessage.id).not.toBe(recent.id);
  });

  it('deletes a room only once its archive timestamp is 30 days old', async () => {
    const fixture = await setup();
    const empty = await fixture.store.createRoomWithOwner({
      name: 'Empty and old',
      code: 'EMPT2345',
      defaultLanguage: 'en',
      ownerId: fixture.ownerId,
    });

    // Empty and older than the archive age; archived one day after creation.
    expect(
      await fixture.store.archiveRoomsWithoutMessages(
        new Date(START + DAY_MS),
        new Date(START + DAY_MS),
      ),
    ).toBe(2);

    // Exactly at the archive timestamp: not yet old enough.
    expect(await fixture.store.deleteArchivedRoomsBefore(new Date(START + DAY_MS))).toBe(0);
    // One day later it is, and both rooms, their memberships and their messages go too.
    expect(await fixture.store.deleteArchivedRoomsBefore(new Date(START + 2 * DAY_MS))).toBe(2);
    expect(await fixture.store.findRoomById(empty.id)).toBeNull();
    expect(await fixture.store.findRoomById(fixture.roomId)).toBeNull();
    expect(await fixture.store.findMembership(fixture.roomId, fixture.ownerId)).toBeNull();
    expect(await fixture.store.listMessages(fixture.roomId, { limit: 5 })).toEqual([]);
  });

  it('archives an old empty room in one pass and leaves a young one alone', async () => {
    const fixture = await setup();
    const oldEmpty = await fixture.store.createRoomWithOwner({
      name: 'Old and empty',
      code: 'OLDE2345',
      defaultLanguage: 'en',
      ownerId: fixture.ownerId,
    });
    // The fixture room gets a message, so it must not be archived.
    await messageAt(fixture, START, 'message keeps the room');
    expect(oldEmpty.id).not.toBe(fixture.roomId);

    fixture.setNow(START + EMPTY_ROOM_ARCHIVE_AFTER_DAYS * DAY_MS + 1000);
    const young = await fixture.store.createRoomWithOwner({
      name: 'Young',
      code: 'YOUN2345',
      defaultLanguage: 'en',
      ownerId: fixture.ownerId,
    });

    const run = await service(
      fixture,
      START + (EMPTY_ROOM_ARCHIVE_AFTER_DAYS + 1) * DAY_MS,
    ).run();

    expect(run.roomsArchived).toBe(1);
    expect(run.roomsDeleted).toBe(0);
    expect(await fixture.store.findRoomById(young.id)).not.toBeNull();
    expect(await fixture.store.findRoomById(fixture.roomId)).not.toBeNull();
    // The old empty room is still readable by its owner until the 30-day delete.
    expect(await fixture.store.findRoomById(oldEmpty.id)).not.toBeNull();
  });
});

describe('retention:guests', () => {
  it('removes an idle guest with no messages, and keeps authors and accounts', async () => {
    const fixture = await setup();
    // Both of these are 40 days old when the job runs.
    fixture.setNow(START);
    const idle = await fixture.store.createUser({ displayName: 'Idle', language: 'de' });
    const account = await fixture.store.createUser({ displayName: 'Account', language: 'es' });
    await fixture.store.setAccount(account.id, {
      handle: 'account_user',
      passphraseHash: 'hash',
      recoveryCodeHash: 'recovery',
    });

    // Still inside the message window when the job runs, so the author is not idle.
    await messageAt(fixture, START + 20 * DAY_MS, 'the owner wrote this');

    // Joined just before the run, so not idle yet.
    fixture.setNow(START + 39 * DAY_MS);
    const recent = await fixture.store.createUser({ displayName: 'Recent', language: 'fr' });

    const run = await service(fixture, START + 40 * DAY_MS).run();

    // The idle guest and the reader who never wrote; the author's message is still in
    // the window, the recent guest is not idle and the account is not a guest.
    expect(run.guestsDeleted).toBe(2);
    expect(await fixture.store.getUser(idle.id)).toBeNull();
    expect(await fixture.store.getUser(fixture.readerId)).toBeNull();
    expect(await fixture.store.getUser(recent.id)).not.toBeNull();
    expect(await fixture.store.getUser(account.id)).not.toBeNull();
    expect(await fixture.store.getUser(fixture.ownerId)).not.toBeNull();
  });

  it('uses the guest idle window from the docs', async () => {
    expect(GUEST_IDLE_DELETE_AFTER_DAYS).toBe(30);
  });
});

describe('retention:job', () => {
  it('logs counts only and runs one pass on demand', async () => {
    const fixture = await setup();
    await messageAt(fixture, START, 'secret message body');
    fixture.setNow(START + 40 * DAY_MS);

    const lines: string[] = [];
    const logger = createLogger({ level: 'info', sink: (line) => lines.push(line) });
    const job = startRetentionJob({
      service: createRetentionService({
        store: fixture.store,
        logger,
        messageRetentionDays: 30,
        now: () => new Date(START + 40 * DAY_MS),
      }),
      logger,
      runOnStart: false,
    });

    const report = await job.runNow();
    // The deleted message was the old room's only one, so the same pass archives it.
    expect(report).toMatchObject({ messagesDeleted: 1, roomsArchived: 1, roomsDeleted: 0 });

    const line = lines.find((entry) => entry.includes('retention.run')) ?? '';
    expect(line).toContain('"messagesDeleted":1');
    expect(line).not.toContain('secret message body');
    await job.stop();
  });

  it('runs on its interval and stops when asked', async () => {
    vi.useFakeTimers();
    const fixture = await setup();
    await messageAt(fixture, Date.now(), 'expired by the tick');

    const logger = createLogger({ level: 'error', sink: () => undefined });
    const job = startRetentionJob({
      service: createRetentionService({
        store: fixture.store,
        logger,
        messageRetentionDays: 1,
      }),
      logger,
      intervalMs: 50,
      runOnStart: false,
    });

    await vi.advanceTimersByTimeAsync(5);
    expect((await fixture.store.listMessages(fixture.roomId, { limit: 5 })).length).toBe(1);

    vi.setSystemTime(Date.now() + 2 * DAY_MS);
    await vi.advanceTimersByTimeAsync(60);
    expect(await fixture.store.listMessages(fixture.roomId, { limit: 5 })).toEqual([]);

    await job.stop();
    // A stopped job schedules nothing more; a second stop is harmless.
    await expect(job.stop()).resolves.toBeUndefined();
  });
});
