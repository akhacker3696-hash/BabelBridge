/**
 * The one socket instance for the app (02-RULES §9). Components subscribe; they never
 * call `io()` themselves.
 *
 * `transports: ['websocket']` is deliberate (ADR-006): no polling handshake means no
 * sticky sessions when the server runs on more than one node.
 */

import type { ClientToServerEvents, ServerToClientEvents } from '@babelbridge/shared';
import { io, type Socket } from 'socket.io-client';

export type ChatSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

let socket: ChatSocket | null = null;

export function connectSocket(token: string): ChatSocket {
  if (socket !== null) socket.disconnect();
  socket = io({
    path: '/socket.io',
    transports: ['websocket'],
    auth: { token },
    reconnectionDelayMax: 8_000,
  });
  return socket;
}

export function getSocket(): ChatSocket | null {
  return socket;
}

export function disconnectSocket(): void {
  if (socket === null) return;
  socket.disconnect();
  socket = null;
}

/** Reads the auth reason from a `connect_error` without trusting its shape. */
export function readErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('data' in error)) return null;
  const data = (error as { data?: unknown }).data;
  if (typeof data !== 'object' || data === null || !('code' in data)) return null;
  const code = (data as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}
