/**
 * The room's translator (FR-27, Phase 6.6).
 *
 * Quality is a per-room question: a support room full of product names and a room of
 * friends have different needs. The owner picks a vendor for new messages; `default`
 * means "follow the server". A translation is cached by provider name, so switching the
 * choice can never serve one vendor's output as another's.
 *
 * Only the owner changes it, and only to a translator this server can actually reach, so
 * a choice cannot make every message fail.
 */

import {
  AppError,
  type ProviderPreference,
  type RoomSettingsDto,
} from '@babelbridge/shared';
import type { Store } from '../store/ports.js';

export type RoomSettingsService = {
  /** Member-only: the current choice and what can be chosen. */
  get(userId: string, roomId: string): Promise<RoomSettingsDto>;
  /** Owner-only: sets the choice for messages sent from now on. */
  setProvider(
    userId: string,
    roomId: string,
    provider: ProviderPreference,
  ): Promise<RoomSettingsDto>;
};

export function createRoomSettingsService(deps: {
  store: Store;
  /** From the provider registry: the choices this deployment can serve. */
  available: readonly ProviderPreference[];
}): RoomSettingsService {
  const { store } = deps;
  const available = [...deps.available];

  const settingsFor = (provider: ProviderPreference): RoomSettingsDto => ({
    provider,
    available: [...available],
  });

  return {
    async get(userId, roomId) {
      const room = await store.findRoomById(roomId);
      if (room === null) throw new AppError('ROOM_NOT_FOUND');
      if ((await store.findMembership(roomId, userId)) === null) {
        throw new AppError('ROOM_NOT_MEMBER');
      }
      return settingsFor(room.provider);
    },

    async setProvider(userId, roomId, provider) {
      const room = await store.findRoomById(roomId);
      if (room === null) throw new AppError('ROOM_NOT_FOUND');
      if (room.ownerId !== userId) throw new AppError('FORBIDDEN');
      if (!available.includes(provider)) {
        throw new AppError(
          'VALIDATION_ERROR',
          'That translator is not available here. Choose one from the list.',
        );
      }

      const updated = await store.setRoomProvider(roomId, provider);
      if (updated === null) throw new AppError('ROOM_NOT_FOUND');
      return settingsFor(updated.provider);
    },
  };
}
