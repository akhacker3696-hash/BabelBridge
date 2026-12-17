/**
 * S1 — join (docs/12 §2). Name, language, and a code or a new room. Nothing else.
 * Errors appear in one line and never clear the form.
 */

import { DEFAULT_LANGUAGE, LANGUAGES, getLanguage } from '@babelbridge/shared';
import { useMemo, useState, type FormEvent } from 'react';
import { fill, useStrings } from '../i18n';
import { ApiError, createGuest, createRoom, fetchMe, fetchRoom, joinRoom } from '../lib/api';
import { initRoom } from '../lib/chat-store';
import { loadRooms } from '../lib/rooms';
import { setSession, useSession, type Session } from '../lib/session';
import { AccountPanel } from './AccountPanel';
import { UiLanguageSelect } from './UiLanguageSelect';

type Mode = 'join' | 'create';

function initialLanguage(): string {
  const preferred = navigator.language;
  const exact = LANGUAGES.find((language) => language.code.toLowerCase() === preferred.toLowerCase());
  if (exact !== undefined) return exact.code;
  const base = preferred.split('-')[0] ?? '';
  const loose = LANGUAGES.find((language) => language.code === base);
  return loose?.code ?? DEFAULT_LANGUAGE;
}

export function JoinScreen(): JSX.Element {
  const strings = useStrings();
  /** A signed-in user joining another room keeps their account (ADR-018). */
  const session = useSession();
  const [displayName, setDisplayName] = useState('');
  const [language, setLanguage] = useState(initialLanguage);
  const [mode, setMode] = useState<Mode>('join');
  const [code, setCode] = useState('');
  const [roomName, setRoomName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  // Recognising your own language beats reading English (docs/12 §2).
  const languages = useMemo(
    () => [...LANGUAGES].sort((a, b) => a.nativeName.localeCompare(b.nativeName)),
    [],
  );

  const hasName = displayName.trim().length > 0;
  const hasTarget = mode === 'join' ? code.length === 8 : roomName.trim().length > 0;
  const canSubmit = hasName && hasTarget && !isBusy;

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!canSubmit) return;

    setIsBusy(true);
    setError(null);
    try {
      const guest =
        session ?? (await createGuest({ displayName: displayName.trim(), language }));
      const membership =
        mode === 'join'
          ? await joinRoom(guest.token, code)
          : await joinRoom(
              guest.token,
              (await createRoom(guest.token, { name: roomName.trim(), defaultLanguage: language }))
                .code,
            );

      // Room first, then the session: the app never renders a chat with no room.
      initRoom(membership.room, membership.members);
      setSession({ token: guest.token, user: guest.user });
      // The switcher needs this user's memberships; a failure is shown inside the list.
      void loadRooms(guest.token);
    } catch (caught) {
      setError(
        caught instanceof ApiError ? caught.message : strings.join.unreachable,
      );
      setIsBusy(false);
    }
  };

  /**
   * After sign-in: load the account's rooms and open the newest one. With no rooms the
   * join form stays on screen, already authenticated, so the next join is added to the
   * account instead of to a fresh guest.
   */
  const signedIn = async (next: Session): Promise<void> => {
    setError(null);
    setSession(next);
    try {
      const me = await fetchMe(next.token);
      const newest = [...me.rooms].sort((a, b) => b.joinedAt.localeCompare(a.joinedAt))[0];
      if (newest === undefined) {
        // Reflect the account's own name and language in the form.
        setDisplayName(me.user.displayName);
        setLanguage(me.user.language);
        return;
      }
      const membership = await fetchRoom(next.token, newest.id);
      initRoom(membership.room, membership.members);
      void loadRooms(next.token);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : strings.join.unreachable);
    }
  };

  const nativeLanguage = getLanguage(language)?.nativeName ?? strings.common.yourLanguage;

  return (
    <main className="flex min-h-screen items-center justify-center px-6 py-12">
      {/* The account panel has its own form, so it cannot live inside this one. */}
      <div className="w-full max-w-md">
        <form
          onSubmit={(event) => void submit(event)}
          className="rounded-2xl border border-indigo-100 bg-white p-8 shadow-sm dark:border-neutral-800 dark:bg-neutral-900"
        >
        <div className="flex justify-end">
          <UiLanguageSelect />
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">{strings.app.name}</h1>
        <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
          {strings.app.tagline}
        </p>
        <p className="mt-3 text-xs text-neutral-600 dark:text-neutral-400">{strings.app.about}</p>

        <div className="mt-6 space-y-4">
          <label className="block">
            <span className="text-sm font-medium">{strings.join.yourName}</span>
            <input
              autoFocus
              required
              maxLength={40}
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder={strings.join.namePlaceholder}
              className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-950"
            />
          </label>

          <label className="block">
            <span className="text-sm font-medium">{strings.join.youReadAndWriteIn}</span>
            <select
              value={language}
              onChange={(event) => setLanguage(event.target.value)}
              className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm dark:border-neutral-700 dark:bg-neutral-950"
            >
              {languages.map((option) => (
                <option key={option.code} value={option.code}>
                  {option.nativeName}
                  {option.nativeName === option.name
                    ? ''
                    : fill(strings.join.languageSuffix, { name: option.name })}
                </option>
              ))}
            </select>
          </label>

          <div className="flex gap-2" role="group" aria-label={strings.join.modes}>
            <ModeButton active={mode === 'join'} onClick={() => setMode('join')}>
              {strings.join.joinTab}
            </ModeButton>
            <ModeButton active={mode === 'create'} onClick={() => setMode('create')}>
              {strings.join.createTab}
            </ModeButton>
          </div>

          {mode === 'join' ? (
            <label className="block">
              <span className="text-sm font-medium">{strings.join.roomCode}</span>
              <input
                required
                value={code}
                onChange={(event) => setCode(event.target.value.toUpperCase().slice(0, 8))}
                placeholder={strings.join.codePlaceholder}
                autoCapitalize="characters"
                autoComplete="off"
                spellCheck={false}
                className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 font-mono text-sm tracking-[0.2em] outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-950"
              />
            </label>
          ) : (
            <label className="block">
              <span className="text-sm font-medium">{strings.join.roomName}</span>
              <input
                required
                maxLength={80}
                value={roomName}
                onChange={(event) => setRoomName(event.target.value)}
                placeholder={strings.join.roomNamePlaceholder}
                className="mt-1 w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-950"
              />
            </label>
          )}
        </div>

        {error !== null && (
          <p role="alert" className="mt-4 text-sm text-red-700 dark:text-red-400">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={!canSubmit}
          className="mt-6 w-full rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white shadow-sm hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-indigo-500 dark:hover:bg-indigo-400"
        >
          {isBusy ? strings.join.joining : mode === 'join' ? strings.join.join : strings.join.create}
        </button>

        <p className="mt-4 text-center text-xs text-neutral-600 dark:text-neutral-400">
          {fill(strings.join.languageNotice, { language: nativeLanguage })}
        </p>
      </form>

        {session === null && (
          <details className="mt-4 rounded-2xl border border-indigo-100 bg-white px-6 py-4 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
            <summary className="cursor-pointer text-center text-xs font-medium text-indigo-700 dark:text-indigo-300">
              {strings.account.open}
            </summary>
            <AccountPanel
              initialDisplayName={displayName}
              initialLanguage={language}
              onSignedIn={(next) => void signedIn(next)}
            />
          </details>
        )}
      </div>
    </main>
  );
}

function ModeButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: string;
}): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={[
        'flex-1 rounded-lg border px-3 py-2 text-sm font-medium',
        active
          ? 'border-indigo-600 bg-indigo-600 text-white shadow-sm dark:border-indigo-500 dark:bg-indigo-500'
          : 'border-neutral-300 hover:bg-indigo-50/60 dark:border-neutral-700 dark:hover:bg-neutral-800',
      ].join(' ')}
    >
      {children}
    </button>
  );
}
