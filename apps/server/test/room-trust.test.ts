/**
 * Trust loop (T-TR-09, T-TR-10, FR-27, Phase 6.6): a room can name its translator, and
 * a reader can say that a translation is wrong.
 *
 * The two parts are tested apart. A provider choice that the server cannot serve is
 * refused at the door; a flag is only accepted for a translation that actually exists,
 * and the owner is the only person who reads the list.
 */

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ReportTranslationSchema,
  SetRoomSettingsSchema,
  type ProviderPreference,
  type SessionUser,
} from '@babelbridge/shared';
import { createRoomSettingsService } from '../src/services/room-settings.js';
import { createTranslationFeedbackService } from '../src/services/translation-feedback.js';
import { createMemoryStore } from '../src/store/memory.js';
import type { Store } from '../src/store/ports.js';

type Fixture = {
  store: Store;
  settings: ReturnType<typeof createRoomSettingsService>;
  feedback: ReturnType<typeof createTranslationFeedbackService>;
  roomId: string;
  otherRoomId: string;
  mira: SessionUser;
  kenji: SessionUser;
  outsider: SessionUser;
};

async function setup(): Promise<Fixture> {
  const store = createMemoryStore();
  const available: ProviderPreference[] = ['default', 'deepl'];
  const settings = createRoomSettingsService({ store, available });
  const feedback = createTranslationFeedbackService({ store });

  const miraRow = await store.createUser({ displayName: 'Mira', language: 'pt-BR' });
  const kenjiRow = await store.createUser({ displayName: 'Kenji', language: 'ja' });
  const outsiderRow = await store.createUser({ displayName: 'Sam', language: 'de' });

  const room = await store.createRoomWithOwner({
    name: 'Design sync',
    code: 'TRUST234',
    defaultLanguage: 'pt-BR',
    ownerId: miraRow.id,
  });
  await store.addMember(room.id, kenjiRow.id, 'member');

  const other = await store.createRoomWithOwner({
    name: 'Other room',
    code: 'OTHER678',
    defaultLanguage: 'pt-BR',
    ownerId: miraRow.id,
  });

  const toSession = (row: typeof miraRow): SessionUser => ({
    id: row.id,
    displayName: row.displayName,
    language: row.language,
    isGuest: row.isGuest,
  });

  return {
    store,
    settings,
    feedback,
    roomId: room.id,
    otherRoomId: other.id,
    mira: toSession(miraRow),
    kenji: toSession(kenjiRow),
    outsider: toSession(outsiderRow),
  };
}

/** One stored original plus one stored translation, as a real fan-out would leave them. */
async function seedTranslatedMessage(
  fixture: Fixture,
  text = 'The release train leaves on Friday.',
): Promise<string> {
  const message = await fixture.store.createMessage({
    id: randomUUID(),
    roomId: fixture.roomId,
    authorId: fixture.mira.id,
    clientId: randomUUID(),
    seq: (await fixture.store.maxSeq(fixture.roomId)) + 1,
    text,
    detectedSourceLang: 'en',
  });
  await fixture.store.saveTranslation({
    messageId: message.record.id,
    targetLang: 'ja',
    text: 'リリース列車は金曜日に出発します。',
    provider: 'fake',
    status: 'translated',
  });
  return message.record.id;
}

describe('room settings:provider', () => {
  it('lets the owner choose a translator and every member read the choice', async () => {
    const fixture = await setup();

    const before = await fixture.settings.get(fixture.kenji.id, fixture.roomId);
    expect(before).toEqual({ provider: 'default', available: ['default', 'deepl'] });

    const after = await fixture.settings.setProvider(fixture.mira.id, fixture.roomId, 'deepl');
    expect(after).toEqual({ provider: 'deepl', available: ['default', 'deepl'] });
    expect((await fixture.store.findRoomById(fixture.roomId))?.provider).toBe('deepl');

    // The member sees the owner's choice without being able to make it.
    expect((await fixture.settings.get(fixture.kenji.id, fixture.roomId)).provider).toBe('deepl');
    await expect(
      fixture.settings.setProvider(fixture.mira.id, fixture.roomId, 'default'),
    ).resolves.toMatchObject({ provider: 'default' });
  });

  it('refuses a member, a stranger and a translator this server cannot reach', async () => {
    const fixture = await setup();

    await expect(
      fixture.settings.setProvider(fixture.kenji.id, fixture.roomId, 'deepl'),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Same answer as any non-owner: the setter does not reveal who else is in the room.
    await expect(
      fixture.settings.setProvider(fixture.outsider.id, fixture.roomId, 'deepl'),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      fixture.settings.get(fixture.outsider.id, fixture.roomId),
    ).rejects.toMatchObject({ code: 'ROOM_NOT_MEMBER' });

    // A vendor this server cannot reach is refused, and so is any name outside the
    // shared list (Google was removed: DeepL is the only translator).
    const unavailable = createRoomSettingsService({ store: fixture.store, available: ['default'] });
    await expect(
      unavailable.setProvider(fixture.mira.id, fixture.roomId, 'deepl'),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(SetRoomSettingsSchema.safeParse({ provider: 'google' }).success).toBe(false);

    // None of the refusals changed the room.
    expect((await fixture.store.findRoomById(fixture.roomId))?.provider).toBe('default');
  });

  it('rejects an unknown provider name and an unknown key on the wire', () => {
    expect(SetRoomSettingsSchema.parse({ provider: 'deepl' }).provider).toBe('deepl');
    expect(SetRoomSettingsSchema.safeParse({ provider: 'bing' }).success).toBe(false);
    expect(SetRoomSettingsSchema.safeParse({ provider: 'deepl', roomId: 'x' }).success).toBe(false);
  });
});

describe('translation feedback', () => {
  it('stores one flag per reader and translation, and the owner reads what was shown', async () => {
    const fixture = await setup();
    const messageId = await seedTranslatedMessage(fixture);

    await fixture.feedback.report(fixture.kenji.id, fixture.roomId, messageId, 'ja');
    // A second click is the same row, not a second signal.
    await fixture.feedback.report(fixture.kenji.id, fixture.roomId, messageId, 'ja');

    const { reports } = await fixture.feedback.list(fixture.mira.id, fixture.roomId);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      messageId,
      messageText: 'The release train leaves on Friday.',
      targetLang: 'ja',
      translatedText: 'リリース列車は金曜日に出発します。',
      reporterId: fixture.kenji.id,
      reporterName: 'Kenji',
    });
    expect(Number.isNaN(Date.parse(reports[0]?.createdAt ?? ''))).toBe(false);
  });

  it('refuses a language that has no stored translation', async () => {
    const fixture = await setup();
    const messageId = await seedTranslatedMessage(fixture);

    await expect(
      fixture.feedback.report(fixture.kenji.id, fixture.roomId, messageId, 'de'),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('refuses a stranger, another room and a non-owner reader', async () => {
    const fixture = await setup();
    const messageId = await seedTranslatedMessage(fixture);

    await expect(
      fixture.feedback.report(fixture.outsider.id, fixture.roomId, messageId, 'ja'),
    ).rejects.toMatchObject({ code: 'ROOM_NOT_MEMBER' });

    // A member of the other room still cannot flag a message from this one: the room in
    // the URL must be the message's own room, or the membership check proves nothing.
    await fixture.store.addMember(fixture.otherRoomId, fixture.kenji.id, 'member');
    await expect(
      fixture.feedback.report(fixture.kenji.id, fixture.otherRoomId, messageId, 'ja'),
    ).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });

    await expect(
      fixture.feedback.list(fixture.kenji.id, fixture.roomId),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('drops a flag with the message, and rejects a bad language on the wire', async () => {
    const fixture = await setup();
    const messageId = await seedTranslatedMessage(fixture);
    await fixture.feedback.report(fixture.kenji.id, fixture.roomId, messageId, 'ja');

    const deleted = await fixture.store.deleteMessage({
      messageId,
      authorId: fixture.mira.id,
    });
    expect(deleted).not.toBeNull();

    expect((await fixture.feedback.list(fixture.mira.id, fixture.roomId)).reports).toEqual([]);
    expect(ReportTranslationSchema.safeParse({ targetLang: 'xx' }).success).toBe(false);
    expect(ReportTranslationSchema.safeParse({ targetLang: 'ja', messageId: 'x' }).success).toBe(
      false,
    );
  });
});
