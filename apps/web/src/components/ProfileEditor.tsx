/**
 * S2 profile editor (FR-03). Changing the language affects new messages and the next
 * render only; nothing is rewritten retroactively (docs/06 §2.3).
 */

import { LANGUAGES, type UserDto } from '@babelbridge/shared';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useStrings } from '../i18n';
import { ApiError, patchMe } from '../lib/api';
import { replaceSelf } from '../lib/chat-store';
import { DevicesPanel } from './DevicesPanel';

type Props = {
  readonly token: string;
  readonly user: UserDto;
  readonly onSaved: (user: UserDto) => void;
  readonly onClose: () => void;
};

export function ProfileEditor({ token, user, onSaved, onClose }: Props): JSX.Element {
  const strings = useStrings();
  const [displayName, setDisplayName] = useState(user.displayName);
  const [language, setLanguage] = useState(user.language);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  // Opened from a header button: focus lands in the field the editor is for (NFR-07).
  useEffect(() => {
    nameRef.current?.focus();
  }, []);

  const languages = useMemo(
    () => [...LANGUAGES].sort((a, b) => a.nativeName.localeCompare(b.nativeName)),
    [],
  );

  const isUnchanged = displayName.trim() === user.displayName && language === user.language;
  const canSubmit = displayName.trim().length > 0 && !isUnchanged && !isBusy;

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!canSubmit) return;

    setIsBusy(true);
    setError(null);
    try {
      const patch: { displayName?: string; language?: string } = {};
      if (displayName.trim() !== user.displayName) patch.displayName = displayName.trim();
      if (language !== user.language) patch.language = language;

      const me = await patchMe(token, patch);
      replaceSelf(me.user);
      onSaved(me.user);
      onClose();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : strings.errors.saveProfile);
      setIsBusy(false);
    }
  };

  return (
    <form
      onSubmit={(event) => void submit(event)}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose();
      }}
      className="fixed inset-x-3 top-14 z-40 max-h-[75vh] overflow-y-auto rounded-xl border border-neutral-200 bg-white p-4 shadow-lg sm:absolute sm:inset-x-auto sm:end-4 sm:w-72 dark:border-neutral-700 dark:bg-neutral-900"
      aria-label={strings.profile.label}
    >
      <label className="block">
        <span className="text-xs font-medium">{strings.profile.yourName}</span>
        <input
          ref={nameRef}
          value={displayName}
          maxLength={40}
          onChange={(event) => setDisplayName(event.target.value)}
          className="mt-1 w-full rounded-lg border border-neutral-300 px-2.5 py-1.5 text-sm dark:border-neutral-700 dark:bg-neutral-950"
        />
      </label>

      <label className="mt-3 block">
        <span className="text-xs font-medium">{strings.profile.youReadAndWriteIn}</span>
        <select
          value={language}
          onChange={(event) => setLanguage(event.target.value)}
          className="mt-1 w-full rounded-lg border border-neutral-300 px-2.5 py-1.5 text-sm dark:border-neutral-700 dark:bg-neutral-950"
        >
          {languages.map((option) => (
            <option key={option.code} value={option.code}>
              {option.nativeName}
            </option>
          ))}
        </select>
      </label>

      <p className="mt-2 text-[11px] text-neutral-600 dark:text-neutral-400">
        {strings.profile.note}
      </p>

      {error !== null && (
        <p role="alert" className="mt-2 text-xs text-red-700 dark:text-red-400">
          {error}
        </p>
      )}

      <div className="mt-3 flex gap-2">
        <button
          type="submit"
          disabled={!canSubmit}
          className="flex-1 rounded-lg bg-neutral-900 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40 dark:bg-white dark:text-neutral-900"
        >
          {isBusy ? strings.profile.saving : strings.profile.save}
        </button>
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg border border-neutral-300 px-3 py-1.5 text-xs font-medium dark:border-neutral-700"
        >
          {strings.profile.cancel}
        </button>
      </div>

      {/* Only an account has sessions; a guest has nothing to show (ADR-018). */}
      {!user.isGuest && <DevicesPanel token={token} />}
    </form>
  );
}
