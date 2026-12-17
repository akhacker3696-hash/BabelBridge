/**
 * Moderation tests (T-MOD-01…04, FR-45…47, Phase 6.5).
 *
 * The three parts are one feature: a room has a size, the owner can stop one voice, and a
 * member can flag a message. Each has to hold on its own, so they are tested apart.
 */

import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  MAX_ROOM_MEMBERS,
  MuteMemberSchema,
  ReportMessageSchema,
  type SessionUser,
} from '@babelbridge/shared';
import { createLogger } from '../src/logger.js';
import { createMessageService } from '../src/services/messages.js';
import { createRoomService, type RoomService } from '../src/services/rooms.js';
import {
  createMemoryIdempotency,
  createMemorySequence,
  createMemoryStore,
} from '../src/store/memory.js';
import type { Store } from '../src/store/ports.js';

const logger = createLogger({ level: 'error', sink: () => undefined });

type Fixture = {
  store: Store;
  rooms: RoomService;
  messages: ReturnType<typeof createMessageService>;
  roomId: string;
  mira: SessionUser;
  kenji: SessionUser;
  outsider: SessionUser;
};

async function setup(): Promise<Fixture> {
  const store = createMemoryStore();
  const rooms = createRoomService({ store });
  const messages = createMessageService({
    store,
    sequence: createMemorySequence(),
    idempotency: createMemoryIdempotency(),
    logger,
  });

  const miraRow = await store.createUser({ displayName: 'Mira', language: 'pt-BR' });
  const kenjiRow = await store.createUser({ displayName: 'Kenji', language: 'ja' });
  const outsiderRow = await store.createUser({ displayName: 'Sam', language: 'de' });

  const room = await store.createRoomWithOwner({
    name: 'Design sync',
    code: 'MODER234',
    defaultLanguage: 'pt-BR',
    ownerId: miraRow.id,
  });
  await store.addMember(room.id, kenjiRow.id, 'member');

  const toSession = (row: typeof miraRow): SessionUser => ({
    id: row.id,
    displayName: row.displayName,
    language: row.language,
    isGuest: row.isGuest,
  });

  return {
    store,
    rooms,
    messages,
    roomId: room.id,
    mira: toSession(miraRow),
    kenji: toSession(kenjiRow),
    outsider: toSession(outsiderRow),
  };
}

function payload(roomId: string, text: string): {
  clientId: string;
  roomId: string;
  text: string;
} {
  return { clientId: randomUUID(), roomId, text };
}

describe('moderation:room cap', () => {
  it(`stops a new member at ${MAX_ROOM_MEMBERS} and still lets a member back in`, async () => {
    const fixture = await setup();

    // The owner and Kenji are the first two seats, so fill the rest.
    for (let index = 1; index < MAX_ROOM_MEMBERS - 1; index += 1) {
      const row = await fixture.store.createUser({
        displayName: `Guest ${index}`,
        language: 'en',
      });
      await fixture.store.addMember(fixture.roomId, row.id, 'member');
    }
    expect(await fixture.store.countMembers(fixture.roomId)).toBe(MAX_ROOM_MEMBERS);

    const late = await fixture.store.createUser({ displayName: 'Late', language: 'en' });
    await expect(fixture.rooms.joinByCode(late.id, 'MODER234')).rejects.toMatchObject({
      code: 'ROOM_FULL',
    });

    // A member who is already inside keeps their seat: joining is idempotent.
    await expect(fixture.rooms.joinByCode(fixture.kenji.id, 'MODER234')).resolves.toMatchObject({
      room: { id: fixture.roomId },
    });
  });
});

describe('moderation:mute', () => {
  it('stops a muted member from sending or editing, and lifting it restores both', async () => {
    const fixture = await setup();
    const before = await fixture.messages.send(fixture.kenji, payload(fixture.roomId, 'hello'));
    const own = await fixture.store.findMessageById(before.messageId);
    expect(own).not.toBeNull();

    const muted = await fixture.rooms.setMemberMuted(
      fixture.mira.id,
      fixture.roomId,
      fixture.kenji.id,
      true,
    );
    expect(muted).toEqual({ userId: fixture.kenji.id, muted: true });

    await expect(
      fixture.messages.send(fixture.kenji, payload(fixture.roomId, 'still here?')),
    ).rejects.toMatchObject({ code: 'MUTED' });
    await expect(
      fixture.messages.editMessage(fixture.kenji, {
        roomId: fixture.roomId,
        messageId: before.messageId,
        text: 'edited while muted',
      }),
    ).rejects.toMatchObject({ code: 'MUTED' });

    // The list the owner reads says who is muted.
    const members = await fixture.rooms.listMembers(fixture.roomId);
    expect(members.find((member) => member.userId === fixture.kenji.id)?.muted).toBe(true);

    await fixture.rooms.setMemberMuted(
      fixture.mira.id,
      fixture.roomId,
      fixture.kenji.id,
      false,
    );
    await expect(
      fixture.messages.send(fixture.kenji, payload(fixture.roomId, 'back again')),
    ).resolves.toMatchObject({ duplicate: false });
  });

  it('refuses a member, a stranger, a self-mute and an unknown target', async () => {
    const fixture = await setup();

    await expect(
      fixture.rooms.setMemberMuted(fixture.kenji.id, fixture.roomId, fixture.mira.id, true),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      fixture.rooms.setMemberMuted(fixture.outsider.id, fixture.roomId, fixture.kenji.id, true),
    ).rejects.toMatchObject({ code: 'ROOM_NOT_MEMBER' });

    await expect(
      fixture.rooms.setMemberMuted(fixture.mira.id, fixture.roomId, fixture.mira.id, true),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      fixture.rooms.setMemberMuted(fixture.mira.id, fixture.roomId, fixture.outsider.id, true),
    ).rejects.toMatchObject({ code: 'MEMBER_NOT_FOUND' });

    // Nothing was changed by any of the refusals.
    expect(await fixture.store.isMuted(fixture.roomId, fixture.kenji.id)).toBe(false);
  });

  it('keeps a mute through a rejoin', async () => {
    const fixture = await setup();
    await fixture.rooms.setMemberMuted(fixture.mira.id, fixture.roomId, fixture.kenji.id, true);

    await fixture.rooms.joinByCode(fixture.kenji.id, 'MODER234');
    expect(await fixture.store.isMuted(fixture.roomId, fixture.kenji.id)).toBe(true);
  });
});

describe('moderation:reports', () => {
  it('stores one flag per member and message, and the owner reads it newest first', async () => {
    const fixture = await setup();
    const sent = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'spam text'));

    await fixture.rooms.reportMessage(
      fixture.kenji.id,
      fixture.roomId,
      sent.messageId,
      'spam',
    );
    // A second flag on the same message is the same row, and the first reason stands.
    await fixture.rooms.reportMessage(
      fixture.kenji.id,
      fixture.roomId,
      sent.messageId,
      'abuse',
    );

    const { reports } = await fixture.rooms.listReports(fixture.mira.id, fixture.roomId);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      messageId: sent.messageId,
      messageText: 'spam text',
      reporterId: fixture.kenji.id,
      reporterName: 'Kenji',
      reason: 'spam',
    });
    expect(Number.isNaN(Date.parse(reports[0]?.createdAt ?? ''))).toBe(false);
  });

  it('refuses your own message, a stranger, another room and a non-owner reader', async () => {
    const fixture = await setup();
    const sent = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'mine'));
    const other = await fixture.store.createRoomWithOwner({
      name: 'Other',
      code: 'OTHER345',
      defaultLanguage: 'en',
      ownerId: fixture.mira.id,
    });

    await expect(
      fixture.rooms.reportMessage(fixture.mira.id, fixture.roomId, sent.messageId, 'spam'),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      fixture.rooms.reportMessage(fixture.outsider.id, fixture.roomId, sent.messageId, 'spam'),
    ).rejects.toMatchObject({ code: 'ROOM_NOT_MEMBER' });

    // Mira owns both rooms, so her membership passes and the room match is what refuses.
    await expect(
      fixture.rooms.reportMessage(fixture.mira.id, other.id, sent.messageId, 'spam'),
    ).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });

    await expect(fixture.rooms.listReports(fixture.kenji.id, fixture.roomId)).rejects.toMatchObject(
      { code: 'FORBIDDEN' },
    );
  });

  it('goes with the message when it is deleted', async () => {
    const fixture = await setup();
    const sent = await fixture.messages.send(fixture.mira, payload(fixture.roomId, 'gone soon'));
    await fixture.rooms.reportMessage(fixture.kenji.id, fixture.roomId, sent.messageId, 'spam');

    await fixture.messages.deleteMessage(fixture.mira, {
      roomId: fixture.roomId,
      messageId: sent.messageId,
    });

    expect((await fixture.rooms.listReports(fixture.mira.id, fixture.roomId)).reports).toEqual([]);
  });
});

describe('moderation:schema', () => {
  it('rejects an unknown reason and an unknown key', () => {
    expect(ReportMessageSchema.safeParse({ reason: 'boring' }).success).toBe(false);
    expect(ReportMessageSchema.safeParse({ reason: 'spam', messageId: 'x' }).success).toBe(false);
    expect(ReportMessageSchema.parse({ reason: 'other' }).reason).toBe('other');
    expect(MuteMemberSchema.safeParse({ muted: 'yes' }).success).toBe(false);
    expect(MuteMemberSchema.parse({ muted: true }).muted).toBe(true);
  });
});
