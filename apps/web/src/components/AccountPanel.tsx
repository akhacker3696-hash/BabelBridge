/**
 * Sign in, create an account, or recover one (Phase 6.3, ADR-018).
 *
 * Deliberately small: a few fields, one button. A returning user signs in, gets their
 * rooms back, and the unread badges mean something. A user who forgot the passphrase
 * uses the recovery code instead of asking anyone for help.
 */

import { DEFAULT_LANGUAGE, LANGUAGES, getLanguage } from '@babelbridge/shared';
import { useState, type FormEvent } from 'react';
import { fill, useStrings } from '../i18n';
import { ApiError, recoverAccount, signIn, signUp } from '../lib/api';
import type { Session } from '../lib/session';
import { RecoveryCodePanel } from './RecoveryCodePanel';

type Props = {
  readonly initialDisplayName: string;
  readonly initialLanguage: string;
  readonly onSignedIn: (session: Session) => void;
};

type Mode = 'sign-in' | 'sign-up' | 'recover';

export function AccountPanel({ initialDisplayName, initialLanguage, onSignedIn }: Props): JSX.Element {
  const strings = useStrings();
  const [mode, setMode] = useState<Mode>('sign-in');
  const [handle, setHandle] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [displayName, setDisplayName] = useState(initialDisplayName);
  const [language, setLanguage] = useState(initialLanguage);
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  /** Signed in, but the recovery code must be saved before the room opens. */
  const [pending, setPending] = useState<{ session: Session; code: string } | null>(null);

  const canSubmit =
    handle.trim().length >= 3 &&
    !isBusy &&
    (mode === 'recover'
      ? recoveryCode.trim().length > 0 && passphrase.length >= 10
      : passphrase.length >= 10);

  const finish = (session: { token: string; user: Session['user'] }, code: string): void => {
    setPending({ session: { token: session.token, user: session.user }, code });
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!canSubmit) return;

    setIsBusy(true);
    setError(null);
    try {
      if (mode === 'sign-in') {
        const session = await signIn({ handle: handle.trim(), passphrase });
        onSignedIn({ token: session.token, user: session.user });
        return;
      }

      if (mode === 'recover') {
        const session = await recoverAccount({
          handle: handle.trim(),
          recoveryCode: recoveryCode.trim(),
          newPassphrase: passphrase,
        });
        finish(session, session.recoveryCode);
        setIsBusy(false);
        return;
      }

      const session = await signUp({
        handle: handle.trim(),
        passphrase,
        displayName: displayName.trim() || handle.trim(),
        language,
      });
      finish(session, session.recoveryCode);
      setIsBusy(false);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : strings.join.unreachable);
      setIsBusy(false);
    }
  };

  if (pending !== null) {
    return (
      <div className="mt-4 border-t border-indigo-100 pt-4 dark:border-neutral-800">
        <RecoveryCodePanel code={pending.code} onDone={() => onSignedIn(pending.session)} />
      </div>
    );
  }

  return (
    <form onSubmit={(event) => void submit(event)} className="mt-4 space-y-3 border-t border-indigo-100 pt-4 dark:border-neutral-800">
      <div className="flex gap-2" role="group" aria-label={strings.account.label}>
        <button
          type="button"
          aria-pressed={mode === 'sign-in'}
          onClick={() => setMode('sign-in')}
          className="flex-1 rounded-lg border border-neutral-300 px-3 py-1.5 text-xs font-medium aria-pressed:border-indigo-600 aria-pressed:bg-indigo-600 aria-pressed:text-white dark:border-neutral-700"
        >
          {strings.account.signIn}
        </button>
        <button
          type="button"
          aria-pressed={mode === 'sign-up'}
          onClick={() => setMode('sign-up')}
          className="flex-1 rounded-lg border border-neutral-300 px-3 py-1.5 text-xs font-medium aria-pressed:border-indigo-600 aria-pressed:bg-indigo-600 aria-pressed:text-white dark:border-neutral-700"
        >
          {strings.account.signUp}
        </button>
      </div>

      {mode === 'recover' && (
        <p className="text-xs text-neutral-600 dark:text-neutral-400">{strings.account.forgotNote}</p>
      )}

      <label className="block">
        <span className="text-xs font-medium">{strings.account.handle}</span>
        <input
          required
          value={handle}
          onChange={(event) => setHandle(event.target.value.toLowerCase())}
          autoComplete="username"
          spellCheck={false}
          className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-950"
        />
        <span className="mt-1 block text-[11px] text-neutral-600 dark:text-neutral-400">
          {strings.account.handleHint}
        </span>
      </label>

      {mode === 'recover' && (
        <label className="block">
          <span className="text-xs font-medium">{strings.account.recoveryCode}</span>
          <input
            required
            value={recoveryCode}
            onChange={(event) => setRecoveryCode(event.target.value)}
            autoComplete="one-time-code"
            spellCheck={false}
            className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 font-mono text-sm uppercase outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-950"
          />
        </label>
      )}

      <label className="block">
        <span className="text-xs font-medium">
          {mode === 'recover' ? strings.account.newPassphrase : strings.account.passphrase}
        </span>
        <input
          required
          type="password"
          value={passphrase}
          onChange={(event) => setPassphrase(event.target.value)}
          autoComplete={mode === 'sign-in' ? 'current-password' : 'new-password'}
          className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-950"
        />
        <span className="mt-1 block text-[11px] text-neutral-600 dark:text-neutral-400">
          {strings.account.passphraseHint}
        </span>
      </label>

      {mode === 'sign-up' && (
        <>
          <label className="block">
            <span className="text-xs font-medium">{strings.join.yourName}</span>
            <input
              required
              maxLength={40}
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-950"
            />
          </label>
          <label className="block">
            <span className="text-xs font-medium">{strings.join.youReadAndWriteIn}</span>
            <select
              value={language}
              onChange={(event) => setLanguage(event.target.value)}
              className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm dark:border-neutral-700 dark:bg-neutral-950"
            >
              {[...LANGUAGES]
                .sort((a, b) => a.nativeName.localeCompare(b.nativeName))
                .map((option) => (
                  <option key={option.code} value={option.code}>
                    {option.nativeName}
                  </option>
                ))}
            </select>
          </label>
        </>
      )}

      {error !== null && (
        <p role="alert" className="text-xs text-red-700 dark:text-red-400">
          {error}
        </p>
      )}

      <button
        type="submit"
        disabled={!canSubmit}
        className="w-full rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-indigo-500"
      >
        {isBusy
          ? mode === 'recover'
            ? strings.account.recovering
            : strings.account.busy
          : mode === 'sign-in'
            ? strings.account.signIn
            : mode === 'recover'
              ? strings.account.recover
              : strings.account.signUp}
      </button>

      {mode === 'sign-in' && (
        <button
          type="button"
          onClick={() => setMode('recover')}
          className="w-full text-center text-xs font-medium text-indigo-700 underline underline-offset-2 dark:text-indigo-300"
        >
          {strings.account.forgot}
        </button>
      )}

      {mode === 'recover' && (
        <button
          type="button"
          onClick={() => setMode('sign-in')}
          className="w-full text-center text-xs font-medium text-neutral-600 underline underline-offset-2 dark:text-neutral-400"
        >
          {strings.account.backToSignIn}
        </button>
      )}

      {mode === 'sign-up' && (
        <p className="text-center text-[11px] text-neutral-600 dark:text-neutral-400">
          {fill(strings.account.note, {
            language: getLanguage(language)?.nativeName ?? DEFAULT_LANGUAGE,
          })}
        </p>
      )}
    </form>
  );
}
