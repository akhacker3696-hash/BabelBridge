/**
 * S1 — entry screen. Sign in or create an account first; a guest can still step in
 * without one. The session stays in memory only (05-SECURITY C-03), so a reload always
 * returns here and a signed-in user gets their rooms back from the server.
 */

import { DEFAULT_LANGUAGE, LANGUAGES, getLanguage } from '@babelbridge/shared';
import { useMemo, useState, type FormEvent } from 'react';
import { fill, useStrings } from '../i18n';
import { ApiError, createGuest } from '../lib/api';
import { clearRooms } from '../lib/rooms';
import { setSession, type Session } from '../lib/session';
import { AccountPanel } from './AccountPanel';
import { ThemeToggle } from './ThemeToggle';
import { UiLanguageSelect } from './UiLanguageSelect';

const fieldClass =
  'mt-1.5 w-full rounded-none border-0 border-b border-neutral-300 bg-transparent px-0 py-2 text-sm outline-none transition-colors focus:border-neutral-900 dark:border-neutral-700 dark:focus:border-neutral-100';

const labelClass = 'block text-[11px] font-medium uppercase tracking-[0.08em] text-neutral-500';

function browserLanguage(): string {
  const preferred = navigator.language;
  const exact = LANGUAGES.find((language) => language.code.toLowerCase() === preferred.toLowerCase());
  if (exact !== undefined) return exact.code;
  const base = preferred.split('-')[0] ?? '';
  return LANGUAGES.find((language) => language.code === base)?.code ?? DEFAULT_LANGUAGE;
}

export function AuthScreen(): JSX.Element {
  const strings = useStrings();
  const [isGuestForm, setIsGuestForm] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [language, setLanguage] = useState(browserLanguage);
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  const languages = useMemo(
    () => [...LANGUAGES].sort((a, b) => a.nativeName.localeCompare(b.nativeName)),
    [],
  );
  const nativeLanguage = getLanguage(language)?.nativeName ?? strings.common.yourLanguage;
  const canGuest = displayName.trim().length > 0 && !isBusy;

  const enter = (session: Session): void => {
    clearRooms();
    setSession(session);
  };

  const submitGuest = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!canGuest) return;
    setIsBusy(true);
    setError(null);
    try {
      const guest = await createGuest({ displayName: displayName.trim(), language });
      enter({ token: guest.token, user: guest.user });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : strings.join.unreachable);
      setIsBusy(false);
    }
  };

  return (
    <main className="flex min-h-screen flex-col bg-canvas text-ink dark:bg-neutral-950 dark:text-neutral-100">
      <div className="flex items-center justify-end gap-4 px-6 py-5">
        <ThemeToggle />
        <UiLanguageSelect />
      </div>

      <div className="flex flex-1 items-start justify-center px-6 pb-16 pt-8 sm:pt-16">
        <div className="w-full max-w-sm">
          <header>
            <h1 className="text-xl font-semibold tracking-tight">{strings.app.name}</h1>
            <p className="mt-1 text-sm text-neutral-500 dark:text-neutral-400">
              {strings.app.tagline}
            </p>
          </header>

          <AccountPanel initialDisplayName="" initialLanguage={language} onSignedIn={enter} />

          <div className="mt-8 border-t border-neutral-200 pt-5 dark:border-neutral-800">
            {!isGuestForm ? (
              <button
                type="button"
                onClick={() => setIsGuestForm(true)}
                className="w-full rounded-md border border-neutral-300 px-4 py-2 text-sm text-neutral-700 transition-colors hover:bg-neutral-100 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
              >
                {strings.join.guest}
              </button>
            ) : (
              <form onSubmit={(event) => void submitGuest(event)} className="space-y-5">
                <label className="block">
                  <span className={labelClass}>{strings.join.yourName}</span>
                  <input
                    required
                    maxLength={40}
                    value={displayName}
                    onChange={(event) => setDisplayName(event.target.value)}
                    placeholder={strings.join.namePlaceholder}
                    className={fieldClass}
                  />
                </label>
                <label className="block">
                  <span className={labelClass}>{strings.join.youReadAndWriteIn}</span>
                  <select
                    value={language}
                    onChange={(event) => setLanguage(event.target.value)}
                    className={fieldClass}
                  >
                    {languages.map((option) => (
                      <option key={option.code} value={option.code}>
                        {option.nativeName}
                      </option>
                    ))}
                  </select>
                </label>
                {error !== null && (
                  <p role="alert" className="text-sm text-red-700 dark:text-red-400">
                    {error}
                  </p>
                )}
                <button
                  type="submit"
                  disabled={!canGuest}
                  className="w-full rounded-md bg-neutral-900 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-neutral-700 disabled:cursor-not-allowed disabled:opacity-30 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-300"
                >
                  {strings.join.guest}
                </button>
                <p className="text-xs text-neutral-500 dark:text-neutral-400">
                  {fill(strings.join.languageNotice, { language: nativeLanguage })}
                </p>
              </form>
            )}
          </div>

          <p className="mt-8 text-[11px] leading-relaxed text-neutral-400 dark:text-neutral-500">
            {strings.app.about}
          </p>
        </div>
      </div>
    </main>
  );
}
