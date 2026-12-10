/**
 * The signed-in user's room memberships (`GET /api/me`), kept in one store (FR-07).
 *
 * The list is server state: it is refreshed, never assembled from what the UI happened to
 * do. A failed load is a visible state in the list, not an empty one (G5).
 */

import type { RoomMembershipDto } from '@babelbridge/shared';
import { useSyncExternalStore } from 'react';
import { fetchMe } from './api';

export type RoomsState = {
  readonly rooms: RoomMembershipDto[];
  readonly loaded: boolean;
  readonly error: string | null;
};

const EMPTY: RoomsState = { rooms: [], loaded: false, error: null };

let state: RoomsState = EMPTY;
const listeners = new Set<() => void>();

function publish(next: RoomsState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getRoomsState(): RoomsState {
  return state;
}

export function useRooms(): RoomsState {
  return useSyncExternalStore(subscribe, getRoomsState, getRoomsState);
}

/** Loads the membership list; the caller decides whether a failure blocks anything. */
export async function loadRooms(token: string): Promise<void> {
  try {
    const me = await fetchMe(token);
    publish({ rooms: me.rooms, loaded: true, error: null });
  } catch {
    // Keep whatever we already know: a stale list is more useful than none, and the
    // error is shown with a retry in the room list.
    publish({ ...state, loaded: true, error: 'Could not load your rooms.' });
  }
}

/**
 * The reader has caught up in this room, so its badge goes to zero immediately instead of
 * waiting for the next list refresh (FR-36).
 */
export function clearUnread(roomId: string): void {
  if (!state.rooms.some((room) => room.id === roomId && room.unreadCount > 0)) return;
  publish({
    ...state,
    rooms: state.rooms.map((room) =>
      room.id === roomId ? { ...room, unreadCount: 0 } : room,
    ),
  });
}

/** A room the user just left must disappear without a round trip (FR-08). */
export function forgetRoom(roomId: string): void {
  publish({ ...state, rooms: state.rooms.filter((room) => room.id !== roomId) });
}

export function clearRooms(): void {
  publish(EMPTY);
}
