/**
 * Room glossary (FR-44, Phase 6.2): the room's own words, kept out of translation.
 *
 * Names and product terms are the quality complaint people report first after speed: a
 * translator turns "BabelBridge" into something nobody recognises. The owner pins the
 * words here and the translation service masks them, so every provider leaves them alone.
 *
 * Any member may read the list; only the owner may change it. The owner sends the whole
 * list, so a save can never leave a term behind that the owner just deleted.
 */

import { AppError, type RoomGlossaryDto } from '@babelbridge/shared';
import type { Store } from '../store/ports.js';

export type GlossaryService = {
  /** Member-only: the terms this room keeps as written. */
  getForMember(userId: string, roomId: string): Promise<RoomGlossaryDto>;
  /** Owner-only: replaces the whole list and returns what is stored. */
  replace(userId: string, roomId: string, terms: readonly string[]): Promise<RoomGlossaryDto>;
};

/**
 * Case-insensitive de-dupe that keeps the first spelling the owner used, so "Zephyr" and
 * "zephyr" do not become two entries that mask each other.
 */
export function normalizeGlossaryTerms(terms: readonly string[]): string[] {
  const seen = new Map<string, string>();
  for (const raw of terms) {
    // Trimmed here too, not only in the wire schema: the service is called directly.
    const term = raw.trim();
    if (term === '') continue;
    const key = term.toLocaleLowerCase();
    if (!seen.has(key)) seen.set(key, term);
  }
  return [...seen.values()];
}

export function createGlossaryService(deps: { store: Store }): GlossaryService {
  const { store } = deps;

  return {
    async getForMember(userId, roomId) {
      if ((await store.findMembership(roomId, userId)) === null) {
        throw new AppError('ROOM_NOT_MEMBER');
      }
      return { terms: await store.listGlossaryTerms(roomId) };
    },

    async replace(userId, roomId, terms) {
      const room = await store.findRoomById(roomId);
      if (room === null) throw new AppError('ROOM_NOT_FOUND');
      if (room.ownerId !== userId) throw new AppError('FORBIDDEN');

      const normalized = normalizeGlossaryTerms(terms);
      return { terms: await store.replaceGlossaryTerms(roomId, normalized) };
    },
  };
}
