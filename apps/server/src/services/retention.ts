/**
 * Retention and archival (Phase 6.9, docs/07 §5).
 *
 * Nothing here is on a request path: one run deletes expired messages in bounded batches,
 * archives rooms that never got a message, deletes rooms that have been archived long
 * enough, and removes idle guests who never wrote.
 *
 * Rules that keep it safe:
 *   - batches, never one giant transaction, so `messages` is not locked for long;
 *   - a guest who ever wrote a message is kept, because their rows cascade into history
 *     other people are still reading;
 *   - counts only in the log, never message text.
 *
 * Read replicas are the other half of 6.9 and need hosted infrastructure; this file does
 * not pretend to do them.
 */

import type { Logger } from '../logger.js';
import type { Store } from '../store/ports.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** docs/07 §5: a room with no messages after a week is archived. */
export const EMPTY_ROOM_ARCHIVE_AFTER_DAYS = 7;
/** docs/07 §5: an archived room is deleted 30 days later. */
export const ARCHIVED_ROOM_DELETE_AFTER_DAYS = 30;
/** docs/07 §5: an idle guest with no messages is removed after 30 days. */
export const GUEST_IDLE_DELETE_AFTER_DAYS = 30;
/** docs/07 §5: deletion happens in batches of 5 000, never one lock. */
export const RETENTION_BATCH_SIZE = 5000;

export type RetentionReport = {
  readonly messagesDeleted: number;
  readonly roomsArchived: number;
  readonly roomsDeleted: number;
  readonly guestsDeleted: number;
  readonly durationMs: number;
};

export type RetentionService = {
  /**
   * One pass. Throws on a datastore failure so the caller can log it and try tomorrow;
   * a partial pass is safe because every step is idempotent.
   */
  run(): Promise<RetentionReport>;
};

export function createRetentionService(deps: {
  store: Store;
  logger: Logger;
  /** `MESSAGE_RETENTION_DAYS`; validated in config. */
  messageRetentionDays: number;
  /** Tests pin the clock; production uses the real one. */
  now?: () => Date;
  batchSize?: number;
}): RetentionService {
  const { store, logger } = deps;
  const now = deps.now ?? ((): Date => new Date());
  const batchSize = deps.batchSize ?? RETENTION_BATCH_SIZE;

  if (batchSize < 1) throw new Error('retention batch size must be at least 1');
  if (deps.messageRetentionDays < 1) {
    throw new Error('message retention days must be at least 1');
  }

  return {
    async run() {
      const startedAt = Date.now();
      const at = now();

      const messageCutoff = new Date(at.getTime() - deps.messageRetentionDays * DAY_MS);

      // Loop until a short batch: no single statement touches more than `batchSize` rows,
      // and a room's history is never locked for the whole run.
      let messagesDeleted = 0;
      for (;;) {
        const deleted = await store.deleteMessagesBefore(messageCutoff, batchSize);
        messagesDeleted += deleted;
        if (deleted < batchSize) break;
      }

      const roomsArchived = await store.archiveRoomsWithoutMessages(
        new Date(at.getTime() - EMPTY_ROOM_ARCHIVE_AFTER_DAYS * DAY_MS),
        at,
      );
      const roomsDeleted = await store.deleteArchivedRoomsBefore(
        new Date(at.getTime() - ARCHIVED_ROOM_DELETE_AFTER_DAYS * DAY_MS),
      );
      const guestsDeleted = await store.deleteGuestsBefore(
        new Date(at.getTime() - GUEST_IDLE_DELETE_AFTER_DAYS * DAY_MS),
      );

      const report: RetentionReport = {
        messagesDeleted,
        roomsArchived,
        roomsDeleted,
        guestsDeleted,
        durationMs: Date.now() - startedAt,
      };
      logger.info('retention.run', { ...report, batchSize });
      return report;
    },
  };
}
