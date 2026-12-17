/**
 * Presence and typing state (FR-31, FR-32).
 *
 * TTLs are the whole point of these two features, so the clock is injected and moved by
 * hand: a test that waits 30 real seconds is a test nobody runs.
 */

import { describe, expect, it } from 'vitest';
import type { MemberDto } from '@babelbridge/shared';
import {
  PRESENCE_TTL_MS,
  TYPING_COALESCE_MS,
  TYPING_TTL_MS,
  createMemoryPresence,
} from '../src/realtime/presence.js';

const ROOM = '2a7d0000-0000-4000-8000-000000000001';
const MIRA = 'mira';
const KENJI = 'kenji';

const members: MemberDto[] = [
  { userId: MIRA, displayName: 'Mira', language: 'pt-BR', role: 'owner', lastReadSeq: 0, muted: false },
  { userId: KENJI, displayName: 'Kenji', language: 'ja', role: 'member', lastReadSeq: 0, muted: false },
];

function setup(): { presence: ReturnType<typeof createMemoryPresence>; advance: (ms: number) => void } {
  let now = 1_000_000;
  const presence = createMemoryPresence(() => now);
  return {
    presence,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('presence', () => {
  it('reports a joined member online and an absent member offline', () => {
    const { presence } = setup();
    presence.enter(ROOM, MIRA, 'socket-a');

    const snapshot = presence.snapshot(ROOM, members);
    expect(snapshot.find((entry) => entry.userId === MIRA)?.online).toBe(true);
    expect(snapshot.find((entry) => entry.userId === KENJI)?.online).toBe(false);
  });

  /** One user, two tabs: closing one tab must not make them offline. */
  it('stays online until the last socket leaves', () => {
    const { presence } = setup();
    presence.enter(ROOM, MIRA, 'socket-a');
    presence.enter(ROOM, MIRA, 'socket-b');

    presence.leave(ROOM, MIRA, 'socket-a');
    expect(presence.isOnline(ROOM, MIRA)).toBe(true);

    presence.leave(ROOM, MIRA, 'socket-b');
    expect(presence.isOnline(ROOM, MIRA)).toBe(false);
  });

  /** T-RT-03: a hard disconnect leaves no presence behind past the TTL. */
  it('expires after the presence TTL without a heartbeat', () => {
    const { presence, advance } = setup();
    presence.enter(ROOM, MIRA, 'socket-a');

    advance(PRESENCE_TTL_MS + 1);
    expect(presence.isOnline(ROOM, MIRA)).toBe(false);
    expect(presence.snapshot(ROOM, members).every((entry) => !entry.online)).toBe(true);
  });

  it('keeps a member online while heartbeats arrive', () => {
    const { presence, advance } = setup();
    presence.enter(ROOM, MIRA, 'socket-a');

    for (let beat = 0; beat < 4; beat += 1) {
      advance(PRESENCE_TTL_MS / 2);
      presence.heartbeat(ROOM, MIRA);
      expect(presence.isOnline(ROOM, MIRA)).toBe(true);
    }
  });

  it('does not resurrect an expired presence from a heartbeat alone', () => {
    const { presence, advance } = setup();
    presence.enter(ROOM, MIRA, 'socket-a');
    advance(PRESENCE_TTL_MS + 1);

    presence.heartbeat(ROOM, MIRA);
    expect(presence.isOnline(ROOM, MIRA)).toBe(false);
  });
});

describe('typing', () => {
  it('broadcasts the first start and coalesces repeats inside the window', () => {
    const { presence, advance } = setup();

    expect(
      presence.setTyping({ roomId: ROOM, userId: MIRA, displayName: 'Mira', isTyping: true }),
    ).toBe(true);

    advance(TYPING_COALESCE_MS - 100);
    expect(
      presence.setTyping({ roomId: ROOM, userId: MIRA, displayName: 'Mira', isTyping: true }),
    ).toBe(false);

    advance(200);
    expect(
      presence.setTyping({ roomId: ROOM, userId: MIRA, displayName: 'Mira', isTyping: true }),
    ).toBe(true);
  });

  it('expires the indicator after the typing TTL', () => {
    const { presence, advance } = setup();
    presence.setTyping({ roomId: ROOM, userId: MIRA, displayName: 'Mira', isTyping: true });
    expect(presence.typers(ROOM, KENJI)).toHaveLength(1);

    advance(TYPING_TTL_MS + 1);
    expect(presence.typers(ROOM, KENJI)).toHaveLength(0);
  });

  it('reports a stop only when something was actually typing', () => {
    const { presence } = setup();
    expect(
      presence.setTyping({ roomId: ROOM, userId: MIRA, displayName: 'Mira', isTyping: false }),
    ).toBe(false);

    presence.setTyping({ roomId: ROOM, userId: MIRA, displayName: 'Mira', isTyping: true });
    expect(
      presence.setTyping({ roomId: ROOM, userId: MIRA, displayName: 'Mira', isTyping: false }),
    ).toBe(true);
    expect(presence.typers(ROOM, KENJI)).toHaveLength(0);
  });

  it('never reports the reader as a typer and ignores other rooms', () => {
    const { presence } = setup();
    presence.setTyping({ roomId: ROOM, userId: MIRA, displayName: 'Mira', isTyping: true });
    presence.setTyping({
      roomId: '2a7d0000-0000-4000-8000-000000000002',
      userId: KENJI,
      displayName: 'Kenji',
      isTyping: true,
    });

    expect(presence.typers(ROOM, MIRA)).toHaveLength(0);
    expect(presence.typers(ROOM, 'someone-else').map((typer) => typer.userId)).toEqual([MIRA]);
  });
});
