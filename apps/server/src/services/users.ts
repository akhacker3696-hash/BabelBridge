/**
 * Guest identity and profile (FR-01, FR-03). No sockets, no req/res (02-RULES §3):
 * the transport calls these and formats the answer.
 */

import {
  AppError,
  type GuestAuthInput,
  type GuestSessionDto,
  type MeDto,
  type PatchMeInput,
} from '@babelbridge/shared';
import type { TokenService } from '../auth/tokens.js';
import type { Store } from '../store/ports.js';
import { toSessionUser, toUserDto } from './mappers.js';

export type UserService = {
  createGuest(input: GuestAuthInput): Promise<GuestSessionDto>;
  getMe(userId: string): Promise<MeDto>;
  updateMe(userId: string, patch: PatchMeInput): Promise<MeDto>;
};

export function createUserService(deps: { store: Store; tokens: TokenService }): UserService {
  const { store, tokens } = deps;

  const buildMe = async (userId: string): Promise<MeDto> => {
    const user = await store.getUser(userId);
    // A valid token for a deleted user is not a server error; it is a dead session.
    if (user === null) throw new AppError('AUTH_INVALID');

    const rooms = await store.listRoomsForUser(userId);
    return {
      user: toUserDto(user),
      // One `MAX(seq)` per room, not a `COUNT(*)` over messages (docs/07 §6).
      rooms: await Promise.all(
        rooms.map(async ({ room, role, joinedAt, lastReadSeq }) => ({
          id: room.id,
          name: room.name,
          code: room.code,
          role,
          joinedAt: joinedAt.toISOString(),
          unreadCount: Math.max(0, (await store.maxSeq(room.id)) - lastReadSeq),
        })),
      ),
    };
  };

  return {
    async createGuest(input) {
      const user = await store.createUser({
        displayName: input.displayName,
        language: input.language,
      });
      const issued = await tokens.sign(toSessionUser(user));
      return {
        token: issued.token,
        expiresAt: issued.expiresAt.toISOString(),
        user: toUserDto(user),
      };
    },

    getMe: buildMe,

    async updateMe(userId, patch) {
      const updated = await store.updateUser(userId, patch);
      if (updated === null) throw new AppError('AUTH_INVALID');
      return buildMe(userId);
    },
  };
}
