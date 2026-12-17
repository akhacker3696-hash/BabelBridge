/**
 * Devices list (Phase 6.3 follow-up): the account's live sign-ins, newest first, with a
 * one-device sign-out. The current device is shown but not offered, because the header's
 * Sign out already ends this one and clears the room.
 */

import type { SessionInfoDto } from '@babelbridge/shared';
import { useEffect, useState } from 'react';
import { useStrings } from '../i18n';
import { ApiError, listSessions, revokeSession } from '../lib/api';

type Props = {
  readonly token: string;
};

export function DevicesPanel({ token }: Props): JSX.Element {
  const strings = useStrings();
  const [sessions, setSessions] = useState<SessionInfoDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busySid, setBusySid] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await listSessions(token);
        if (!cancelled) setSessions(result.sessions);
      } catch (caught) {
        if (!cancelled) {
          setError(caught instanceof ApiError ? caught.message : strings.devices.failed);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, strings.devices.failed]);

  const revoke = async (sid: string): Promise<void> => {
    setBusySid(sid);
    setError(null);
    try {
      await revokeSession(token, sid);
      // The server is the truth; this only removes the row the user just ended.
      setSessions((current) =>
        current === null ? null : current.filter((session) => session.sid !== sid),
      );
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : strings.devices.failed);
    } finally {
      setBusySid(null);
    }
  };

  return (
    <div className="mt-4 border-t border-neutral-200 pt-3 dark:border-neutral-800">
      <p className="text-xs font-medium">{strings.devices.title}</p>

      {sessions === null && error === null && (
        <p className="mt-1 text-[11px] text-neutral-600 dark:text-neutral-400">
          {strings.devices.loading}
        </p>
      )}

      {error !== null && (
        <p role="alert" className="mt-1 text-[11px] text-red-700 dark:text-red-400">
          {error}
        </p>
      )}

      {sessions !== null && sessions.length === 0 && (
        <p className="mt-1 text-[11px] text-neutral-600 dark:text-neutral-400">
          {strings.devices.none}
        </p>
      )}

      {sessions !== null && sessions.length > 0 && (
        <ul className="mt-1 space-y-1">
          {sessions.map((session) => (
            <li
              key={session.sid}
              className="flex items-center justify-between gap-2 text-[11px] text-neutral-700 dark:text-neutral-300"
            >
              <span>
                {new Date(session.createdAt).toLocaleDateString()}
                {session.current ? ` · ${strings.devices.thisDevice}` : ''}
              </span>
              {!session.current && (
                <button
                  type="button"
                  onClick={() => void revoke(session.sid)}
                  disabled={busySid === session.sid}
                  className="rounded px-1.5 py-0.5 font-medium underline underline-offset-2 disabled:opacity-40"
                >
                  {strings.devices.signOut}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
