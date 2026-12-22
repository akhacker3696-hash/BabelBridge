/**
 * Left column: every room the signed-in user belongs to, plus the way to start or join
 * another one. The list is server state (`GET /api/me`), refreshed after each change.
 */

import { useEffect } from 'react';
import { fill, useStrings } from '../i18n';
import { loadRooms, useRooms } from '../lib/rooms';
import type { Session } from '../lib/session';
import { RoomAvatar } from './RoomAvatar';
import { ThemeToggle } from './ThemeToggle';
import { UiLanguageSelect } from './UiLanguageSelect';

type Props = {
  readonly session: Session;
  readonly currentRoomId: string | null;
  readonly isStartingNew: boolean;
  /** Phone only: the drawer slides over the room pane while this is true. */
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly onSelect: (roomId: string) => void;
  readonly onNewChat: () => void;
};

export function Sidebar({
  session,
  currentRoomId,
  isStartingNew,
  isOpen,
  onClose,
  onSelect,
  onNewChat,
}: Props): JSX.Element {
  const strings = useStrings();
  const { rooms, loaded, error } = useRooms();

  useEffect(() => {
    void loadRooms(session.token);
  }, [session.token]);

  return (
    <aside
      className={[
        'flex-col border-e border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-950',
        isOpen
          ? 'fixed inset-y-0 start-0 z-30 flex h-full w-72 max-w-[85vw] shadow-xl md:static md:z-auto md:w-64 md:max-w-none md:shrink-0 md:shadow-none'
          : 'hidden md:flex md:h-full md:w-64 md:shrink-0',
      ].join(' ')}
    >
      <div className="flex items-start justify-between gap-2 border-b border-neutral-200 px-4 py-4 dark:border-neutral-800">
        <div className="min-w-0">
          <p className="text-sm font-semibold tracking-tight">{strings.app.name}</p>
          <p className="mt-0.5 truncate text-xs text-neutral-500 dark:text-neutral-400">
            {session.user.displayName}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <ThemeToggle />
          <button
            type="button"
            onClick={onClose}
            aria-label={strings.common.dismiss}
            className="flex h-7 w-7 items-center justify-center rounded-md border border-neutral-200 text-xs text-neutral-600 hover:bg-neutral-50 md:hidden dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      </div>

      <div className="p-3">
        <button
          type="button"
          onClick={onNewChat}
          aria-pressed={isStartingNew}
          className="w-full rounded-md bg-neutral-900 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-neutral-700 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-300"
        >
          {strings.rooms.newChat}
        </button>
      </div>

      <nav aria-label={strings.rooms.toggle} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {error !== null && (
          <div className="px-2 py-2 text-xs text-red-700 dark:text-red-400">
            <p>{error}</p>
            <button
              type="button"
              onClick={() => void loadRooms(session.token)}
              className="mt-1 underline underline-offset-2"
            >
              {strings.rooms.retry}
            </button>
          </div>
        )}

        {!loaded && error === null && (
          <p className="px-2 py-2 text-xs text-neutral-500 dark:text-neutral-400">
            {strings.rooms.loading}
          </p>
        )}

        {loaded && error === null && rooms.length === 0 && (
          <p className="px-2 py-2 text-xs leading-relaxed text-neutral-500 dark:text-neutral-400">
            {strings.rooms.empty}
          </p>
        )}

        <ul className="space-y-0.5">
          {rooms.map((room) => {
            const isCurrent = room.id === currentRoomId && !isStartingNew;
            return (
              <li key={room.id}>
                <button
                  type="button"
                  onClick={() => onSelect(room.id)}
                  aria-current={isCurrent ? 'true' : undefined}
                  className={[
                    'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-start text-sm transition-colors',
                    isCurrent
                      ? 'bg-neutral-100 font-medium dark:bg-neutral-800'
                      : 'hover:bg-neutral-50 dark:hover:bg-neutral-900',
                  ].join(' ')}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <RoomAvatar roomId={room.id} size={24} />
                    <span className="min-w-0 truncate">{room.name}</span>
                  </span>
                  {!isCurrent && room.unreadCount > 0 ? (
                    <span
                      aria-label={fill(strings.rooms.unreadLabel, { count: room.unreadCount })}
                      className="shrink-0 rounded-full bg-neutral-900 px-1.5 py-0.5 text-[10px] font-semibold text-white dark:bg-neutral-100 dark:text-neutral-900"
                    >
                      {fill(strings.rooms.unread, { count: room.unreadCount })}
                    </span>
                  ) : (
                    <span className="shrink-0 text-[10px] text-neutral-400 dark:text-neutral-500">
                      {isCurrent
                        ? strings.rooms.current
                        : room.role === 'owner'
                          ? strings.rooms.owner
                          : strings.rooms.member}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>

      {/* Phone only: the room header hides the interface language select below `sm`, so
          the drawer is where a phone user changes it. */}
      <div className="border-t border-neutral-200 px-3 py-3 md:hidden dark:border-neutral-800">
        <UiLanguageSelect />
      </div>
    </aside>
  );
}
