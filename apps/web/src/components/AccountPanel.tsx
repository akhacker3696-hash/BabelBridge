/**
 * Sign in or create an account (Phase 6.3, ADR-018).
 *
 * Deliberately small: a few fields, one button. A returning user signs in and gets their
 * rooms back; a new user creates an account and enters right away.
 */

import { DEFAULT_LANGUAGE, LANGUAGES, getLanguage } from '@babelbridge/shared';
import { useState, type FormEvent } from 'react';
import { fill, useStrings } from '../i18n';
import { ApiError, signIn, signUp } from '../lib/api';
import type { Session } from '../lib/session';

type Props = {
  readonly initialDisplayName: string;
  readonly initialLanguage: string;
  readonly onSignedIn: (session: Session) => void;
};

type Mode = 'sign-in' | 'sign-up';

export function AccountPanel({ initialDisplayName, initialLanguage, onSignedIn }: Props): JSX.Element {
  const strings = useStrings();
  const [mode, setMode] = useState<Mode>('sign-in');
  const [handle, setHandle] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [displayName, setDisplayName] = useState(initialDisplayName);
  const [language, setLanguage] = useState(initialLanguage);
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  const canSubmit = handle.trim().length >= 3 && !isBusy && passphrase.length >= 10;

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

      const session = await signUp({
        handle: handle.trim(),
        passphrase,
        displayName: displayName.trim() || handle.trim(),
        language,
      });
      onSignedIn({ token: session.token, user: session.user });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : strings.join.unreachable);
      setIsBusy(false);
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} className="mt-4 space-y-3 border-t border-neutral-200 pt-4 dark:border-neutral-800">
      <div className="flex gap-2" role="group" aria-label={strings.account.label}>
        <button
          type="button"
          aria-pressed={mode === 'sign-in'}
          onClick={() => setMode('sign-in')}
          className="flex-1 rounded-lg border border-neutral-300 px-3 py-1.5 text-xs font-medium aria-pressed:border-neutral-900 aria-pressed:bg-neutral-900 aria-pressed:text-white dark:border-neutral-700"
        >
          {strings.account.signIn}
        </button>
        <button
          type="button"
          aria-pressed={mode === 'sign-up'}
          onClick={() => setMode('sign-up')}
          className="flex-1 rounded-lg border border-neutral-300 px-3 py-1.5 text-xs font-medium aria-pressed:border-neutral-900 aria-pressed:bg-neutral-900 aria-pressed:text-white dark:border-neutral-700"
        >
          {strings.account.signUp}
        </button>
      </div>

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

      <label className="block">
        <span className="text-xs font-medium">{strings.account.passphrase}</span>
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
        className="w-full rounded-lg bg-neutral-900 px-4 py-2 text-sm font-medium text-white  hover:bg-neutral-700 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-neutral-800"
      >
        {isBusy
          ? strings.account.busy
          : mode === 'sign-in'
            ? strings.account.signIn
            : strings.account.signUp}
      </button>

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
