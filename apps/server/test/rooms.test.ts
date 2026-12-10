import { beforeEach, describe, expect, it } from 'vitest';
import { ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH } from '@babelbridge/shared';
import { createRoomService, generateRoomCode, type RoomService } from '../src/services/rooms.js';
import { createMemoryStore } from '../src/store/memory.js';
import type { Store } from '../src/store/ports.js';

async function setup(deps: { codes?: () => string } = {}): Promise<{
  store: Store;
  rooms: RoomService;
  mira: string;
  kenji: string;
}> {
  const store = createMemoryStore();
  const mira = (await store.createUser({ displayName: 'Mira', language: 'pt-BR' })).id;
  const kenji = (await store.createUser({ displayName: 'Kenji', language: 'ja' })).id;
  const rooms = createRoomService({
    store,
    ...(deps.codes === undefined ? {} : { generateCode: deps.codes }),
  });
  return { store, rooms, mira, kenji };
}

/** T-ROOM-01 */
describe('room codes', () => {
  it('has the documented length and alphabet only', () => {
    for (let index = 0; index < 200; index += 1) {
      const code = generateRoomCode();
      expect(code).toHaveLength(ROOM_CODE_LENGTH);
      for (const character of code) expect(ROOM_CODE_ALPHABET).toContain(character);
      expect(code).not.toMatch(/[01OI]/);
    }
  });

  it('retries on collision and still returns a room with the owner membership', async () => {
    const codes = ['AAAAAAAA', 'BBBBBBBB'];
    let call = 0;
    const { store, rooms, mira } = await setup({ codes: () => codes[call++] ?? 'CCCCCCCC' });

    // Occupy the first code the generator will try, so the service must retry.
    await store.createRoomWithOwner({
      name: 'Taken',
      code: 'AAAAAAAA',
      defaultLanguage: 'en',
      ownerId: mira,
    });

    const room = await rooms.create(mira, { name: 'Design sync' });
    expect(room.code).toBe('BBBBBBBB');
    expect(room.memberCount).toBe(1);
    expect(room.ownerId).toBe(mira);
  });

  it('fails with INTERNAL after exhausting code attempts', async () => {
    const { rooms, mira } = await setup({ codes: () => 'AAAAAAAA' });
    await rooms.create(mira, { name: 'First' });

    await expect(rooms.create(mira, { name: 'Second' })).rejects.toMatchObject({
      code: 'INTERNAL',
    });
  });
});

describe('room membership', () => {
  let store: Store;
  let rooms: RoomService;
  let mira: string;
  let kenji: string;

  beforeEach(async () => {
    ({ store, rooms, mira, kenji } = await setup());
  });

  /** T-ROOM-02 */
  it('returns ROOM_NOT_FOUND for an unknown code', async () => {
    await expect(rooms.joinByCode(kenji, 'ZZZZZZZZ')).rejects.toMatchObject({
      code: 'ROOM_NOT_FOUND',
    });
  });

  it('joins twice without duplicating the membership', async () => {
    const created = await rooms.create(mira, { name: 'Design sync' });

    const first = await rooms.joinByCode(kenji, created.code);
    const second = await rooms.joinByCode(kenji, created.code.toLowerCase().toUpperCase());

    expect(first.members).toHaveLength(2);
    expect(second.members).toHaveLength(2);
    expect(await store.countMembers(created.id)).toBe(2);
  });

  it('keeps the owner role on rejoin', async () => {
    const created = await rooms.create(mira, { name: 'Design sync' });
    const rejoined = await rooms.joinByCode(mira, created.code);
    expect(rejoined.members.find((member) => member.userId === mira)?.role).toBe('owner');
  });

  /** T-ROOM-03 */
  it('refuses a non-member reading the room', async () => {
    const created = await rooms.create(mira, { name: 'Private' });
    await expect(rooms.getForMember(kenji, created.id)).rejects.toMatchObject({
      code: 'ROOM_NOT_MEMBER',
    });
  });

  it('rejects an unknown room id before checking membership', async () => {
    await expect(rooms.getForMember(kenji, '00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({
      code: 'ROOM_NOT_FOUND',
    });
  });

  it('lists the rooms a user belongs to', async () => {
    await rooms.create(mira, { name: 'Design sync' });
    const memberships = await store.listRoomsForUser(mira);
    expect(memberships).toHaveLength(1);
    expect(memberships[0]?.role).toBe('owner');
  });

  it('defaults the room language when the creator names none', async () => {
    const created = await rooms.create(mira, { name: 'Design sync' });
    const stored = await store.findRoomById(created.id);
    expect(stored?.defaultLanguage).toBe('en');
  });

  it('keeps an explicit default language', async () => {
    const created = await rooms.create(mira, { name: 'Design sync', defaultLanguage: 'pt-BR' });
    const stored = await store.findRoomById(created.id);
    expect(stored?.defaultLanguage).toBe('pt-BR');
  });

  /** FR-08 */
  it('removes a membership on leave and is idempotent about it', async () => {
    const created = await rooms.create(mira, { name: 'Design sync' });
    await rooms.joinByCode(kenji, created.code);

    await rooms.leave(kenji, created.id);
    expect(await store.findMembership(created.id, kenji)).toBeNull();
    expect(await store.countMembers(created.id)).toBe(1);

    // A second leave for a non-member is a 403, not a silent success: it is the same
    // membership check every other room route uses.
    await expect(rooms.leave(kenji, created.id)).rejects.toMatchObject({
      code: 'ROOM_NOT_MEMBER',
    });
  });

  it('keeps the room and its history after the last member leaves', async () => {
    const created = await rooms.create(mira, { name: 'Design sync' });
    await rooms.leave(mira, created.id);

    expect(await store.findRoomById(created.id)).not.toBeNull();
    await expect(rooms.getForMember(mira, created.id)).rejects.toMatchObject({
      code: 'ROOM_NOT_MEMBER',
    });
  });

  /** FR-10 */
  it('rotates the code for the owner and stops resolving the old one', async () => {
    let call = 0;
    const codes = ['AAAAAAAA', 'BBBBBBBB'];
    const { store: rotatingStore, rooms: rotatingRooms, mira: owner } = await setup({
      codes: () => codes[call++] ?? 'CCCCCCCC',
    });

    const created = await rotatingRooms.create(owner, { name: 'Design sync' });
    expect(created.code).toBe('AAAAAAAA');

    const rotated = await rotatingRooms.rotateCode(owner, created.id);
    expect(rotated).toBe('BBBBBBBB');
    expect(await rotatingStore.findRoomByCode('AAAAAAAA')).toBeNull();
    expect((await rotatingStore.findRoomByCode('BBBBBBBB'))?.id).toBe(created.id);
  });

  it('refuses rotation from a non-owner', async () => {
    const created = await rooms.create(mira, { name: 'Design sync' });
    await rooms.joinByCode(kenji, created.code);

    await expect(rooms.rotateCode(kenji, created.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
