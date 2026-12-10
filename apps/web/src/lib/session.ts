/**
 * Guest session, held in memory only (ADR-005, 05-SECURITY C-03).
 *
 * A reload loses the token on purpose: re-joining is cheaper than the XSS blast radius
 * of persisting it in `localStorage`.
 */

import type { UserDto } from '@babelbridge/shared';
import { useSyncExternalStore } from 'react';

export type Session = {
  readonly token: string;
  readonly user: UserDto;
};

let current: Session | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function getSession(): Session | null {
  return current;
}

export function setSession(session: Session | null): void {
  current = session;
  notify();
}

export function subscribeSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSession(): Session | null {
  return useSyncExternalStore(subscribeSession, getSession, getSession);
}
