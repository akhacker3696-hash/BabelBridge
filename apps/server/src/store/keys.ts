/**
 * Redis key registry (docs/07 §4). One place builds keys so a typo cannot quietly
 * write to a key nothing reads.
 */

const PREFIX = 'bb:';

export function seqKey(roomId: string): string {
  return `${PREFIX}seq:room:${roomId}`;
}

export function idemKey(userId: string, clientId: string): string {
  return `${PREFIX}idem:${userId}:${clientId}`;
}

export const IDEM_TTL_SECONDS = 24 * 60 * 60;
