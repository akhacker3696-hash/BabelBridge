/**
 * The bridge from an HTTP membership change to the socket layer.
 *
 * Leaving a room happens over REST (docs/06 §2.8), but the socket is what actually
 * receives `message:new` and `presence:update`. A route must therefore be able to tell the
 * realtime layer "this user is no longer a member, stop delivering". The transport owns the
 * sockets, so it binds the handler; the HTTP layer only knows this port (FR-08, RT4).
 */

export type RoomEvictor = {
  /** Removes every socket of `userId` from the Socket.IO room. Never throws. */
  evict(roomId: string, userId: string): Promise<void>;
};

export type RoomEvictionHub = RoomEvictor & {
  bind(handler: (roomId: string, userId: string) => Promise<void>): void;
  readonly isBound: boolean;
};

/**
 * Resolves to a single mutable handler rather than import order: `createApp` runs before
 * `attachRealtime`, and a leave that arrives in that window has no sockets to evict anyway.
 */
export function createRoomEvictionHub(): RoomEvictionHub {
  let handler: ((roomId: string, userId: string) => Promise<void>) | null = null;

  return {
    bind(next) {
      handler = next;
    },
    get isBound() {
      return handler !== null;
    },
    async evict(roomId, userId) {
      if (handler === null) return;
      try {
        await handler(roomId, userId);
      } catch {
        // A failure here must not turn a completed membership change into a 500: the
        // socket dies on its next disconnect at the latest, and presence expires in 30 s.
      }
    },
  };
}

/** For callers that have no realtime layer (HTTP-only tests, tooling). */
export const NOOP_ROOM_EVICTOR: RoomEvictor = {
  async evict() {
    return;
  },
};
