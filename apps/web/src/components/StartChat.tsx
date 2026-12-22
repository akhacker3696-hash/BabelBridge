/**
 * Right pane when no room is open: create a room or join one with its code. The new
 * membership lands in the server list, so the room appears in the sidebar right away.
 */

import { useState, type FormEvent } from 'react';
import { useStrings } from '../i18n';
import { ApiError, createRoom, joinRoom } from '../lib/api';
import { initRoom } from '../lib/chat-store';
import { loadRooms } from '../lib/rooms';
import type { Session } from '../lib/session';

type Props = {
  readonly session: Session;
  /** Phone only: opens the room list drawer (Workspace owns its state). */
  readonly onOpenSidebar: () => void;
  /** Ends the session and returns to the sign-in screen (Workspace owns the call). */
  readonly onSignOut: () => void;
  readonly onEntered: () => void;
};

const fieldClass =
  'mt-1.5 w-full rounded-none border-0 border-b border-neutral-300 bg-transparent px-0 py-2 text-sm outline-none transition-colors focus:border-neutral-900 dark:border-neutral-700 dark:focus:border-neutral-100';

const labelClass = 'block text-[11px] font-medium uppercase tracking-[0.08em] text-neutral-500';

export function StartChat({ session, onOpenSidebar, onSignOut, onEntered }: Props): JSX.Element {
  const strings = useStrings();
  const [mode, setMode] = useState<'join' | 'create'>('join');
  const [code, setCode] = useState('');
  const [roomName, setRoomName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  const hasTarget = mode === 'join' ? code.length === 8 : roomName.trim().length > 0;
  const canSubmit = hasTarget && !isBusy;

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!canSubmit) return;
    setIsBusy(true);
    setError(null);
    try {
      const membership =
        mode === 'join'
          ? await joinRoom(session.token, code)
          : await joinRoom(
              session.token,
              (
                await createRoom(session.token, {
                  name: roomName.trim(),
                  defaultLanguage: session.user.language,
                })
              ).code,
            );
      initRoom(membership.room, membership.members);
      void loadRooms(session.token);
      onEntered();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : strings.join.unreachable);
      setIsBusy(false);
    }
  };

  return (
    <div className="relative flex flex-1 items-start justify-center overflow-y-auto px-5 pb-16 pt-16 sm:px-6">
      <button
        type="button"
        onClick={onOpenSidebar}
        aria-label={strings.rooms.toggle}
        title={strings.rooms.toggle}
        className="absolute start-3 top-3 flex h-8 w-8 items-center justify-center rounded-md border border-neutral-200 text-base leading-none text-neutral-600 hover:bg-neutral-50 md:hidden dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
      >
        <span aria-hidden="true">☰</span>
      </button>

      <button
        type="button"
        onClick={onSignOut}
        className="absolute end-3 top-3 rounded-md border border-neutral-200 px-2 py-1 text-xs font-medium text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
      >
        {strings.account.signOut}
      </button>

      <div className="w-full max-w-sm">
        <h2 className="text-base font-semibold tracking-tight">{strings.join.modes}</h2>

        <form onSubmit={(event) => void submit(event)} className="mt-6 space-y-6">
          <div className="flex gap-6 border-b border-neutral-200 dark:border-neutral-800">
            <ModeButton active={mode === 'join'} onClick={() => setMode('join')}>
              {strings.join.joinTab}
            </ModeButton>
            <ModeButton active={mode === 'create'} onClick={() => setMode('create')}>
              {strings.join.createTab}
            </ModeButton>
          </div>

          {mode === 'join' ? (
            <label className="block">
              <span className={labelClass}>{strings.join.roomCode}</span>
              <input
                required
                value={code}
                onChange={(event) => setCode(event.target.value.toUpperCase().slice(0, 8))}
                placeholder={strings.join.codePlaceholder}
                autoCapitalize="characters"
                autoComplete="off"
                spellCheck={false}
                className={`${fieldClass} font-mono tracking-[0.2em]`}
              />
            </label>
          ) : (
            <label className="block">
              <span className={labelClass}>{strings.join.roomName}</span>
              <input
                required
                maxLength={80}
                value={roomName}
                onChange={(event) => setRoomName(event.target.value)}
                placeholder={strings.join.roomNamePlaceholder}
                className={fieldClass}
              />
            </label>
          )}

          {error !== null && (
            <p role="alert" className="text-sm text-red-700 dark:text-red-400">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={!canSubmit}
            className="w-full rounded-md bg-neutral-900 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-neutral-700 disabled:cursor-not-allowed disabled:opacity-30 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-300"
          >
            {isBusy ? strings.join.joining : mode === 'join' ? strings.join.join : strings.join.create}
          </button>
        </form>
      </div>
    </div>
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
        '-mb-px border-b pb-2 text-sm transition-colors',
        active
          ? 'border-neutral-900 font-medium text-neutral-900 dark:border-neutral-100 dark:text-neutral-100'
          : 'border-transparent text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100',
      ].join(' ')}
    >
      {children}
    </button>
  );
}
