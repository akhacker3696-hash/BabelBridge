/**
 * "Keep this room" (Phase 6.3). A guest adds a handle and a passphrase to the user row it
 * already has, so the room, its messages and its read state stay (ADR-018).
 */

import type { UserDto } from '@babelbridge/shared';
import { useState, type FormEvent } from 'react';
import { useStrings } from '../i18n';
import { RecoveryCodePanel } from './RecoveryCodePanel';
import { ApiError, claimAccount } from '../lib/api';
import type { Session } from '../lib/session';

type Props = {
  readonly token: string;
  readonly onClaimed: (session: { token: string; user: UserDto }) => void;
  readonly onClose: () => void;
};

export function ClaimRoomForm({ token, onClaimed, onClose }: Props): JSX.Element {
  const strings = useStrings();
  const [handle, setHandle] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  /** The account exists, but the one-time code must be saved before the room opens. */
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  const [pendingSession, setPendingSession] = useState<Session | null>(null);

  const canSubmit = handle.trim().length >= 3 && passphrase.length >= 10 && !isBusy;

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!canSubmit) return;

    setIsBusy(true);
    setError(null);
    try {
      const session = await claimAccount(token, { handle: handle.trim(), passphrase });
      setRecoveryCode(session.recoveryCode);
      setPendingSession({ token: session.token, user: session.user });
      setIsBusy(false);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : strings.join.unreachable);
      setIsBusy(false);
    }
  };

  if (recoveryCode !== null && pendingSession !== null) {
    return (
      <div className="mt-3 rounded-xl border border-indigo-100 bg-indigo-50/40 p-4 dark:border-neutral-800 dark:bg-neutral-900">
        <RecoveryCodePanel code={recoveryCode} onDone={() => onClaimed(pendingSession)} />
      </div>
    );
  }

  return (
    <form
      onSubmit={(event) => void submit(event)}
      aria-label={strings.account.keep}
      className="mt-3 rounded-xl border border-indigo-100 bg-indigo-50/40 p-4 dark:border-neutral-800 dark:bg-neutral-900"
    >
      <p className="text-sm font-medium">{strings.account.keep}</p>
      <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">{strings.account.keepNote}</p>

      <div className="mt-3 flex flex-wrap items-end gap-2">
        <label className="min-w-40 flex-1">
          <span className="text-xs font-medium">{strings.account.handle}</span>
          <input
            required
            value={handle}
            onChange={(event) => setHandle(event.target.value.toLowerCase())}
            autoComplete="username"
            spellCheck={false}
            className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-950"
          />
        </label>

        <label className="min-w-40 flex-1">
          <span className="text-xs font-medium">{strings.account.passphrase}</span>
          <input
            required
            type="password"
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
            autoComplete="new-password"
            className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-950"
          />
        </label>

        <button
          type="submit"
          disabled={!canSubmit}
          className="rounded-lg bg-indigo-600 px-3 py-2 text-sm font-medium text-white shadow-sm hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-indigo-500"
        >
          {isBusy ? strings.account.keepBusy : strings.account.keep}
        </button>
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg px-3 py-2 text-sm font-medium text-neutral-600 hover:bg-white dark:text-neutral-300 dark:hover:bg-neutral-800"
        >
          {strings.common.dismiss}
        </button>
      </div>

      {error !== null && (
        <p role="alert" className="mt-2 text-xs text-red-700 dark:text-red-400">
          {error}
        </p>
      )}
    </form>
  );
}
