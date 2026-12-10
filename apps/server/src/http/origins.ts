/**
 * Origin allowlist for REST and the socket handshake (05-SECURITY C-18).
 *
 * One configured origin, plus its loopback twin in local development only: browsers
 * treat `localhost` and `127.0.0.1` as different origins, and a developer who opens the
 * other spelling should not get a 403 that has nothing to do with security.
 * Never a wildcard, never a credentials-permitting `*` (AI9).
 */

import type { AppEnv } from '../config.js';

export function allowedOrigins(appOrigin: string, appEnv: AppEnv): string[] {
  if (appEnv !== 'local') return [appOrigin];

  const url = new URL(appOrigin);
  const twin =
    url.hostname === 'localhost'
      ? '127.0.0.1'
      : url.hostname === '127.0.0.1'
        ? 'localhost'
        : null;
  if (twin === null) return [appOrigin];

  url.hostname = twin;
  return [appOrigin, url.origin];
}
