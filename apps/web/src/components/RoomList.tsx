/**
 * Room switcher (FR-07, P3 3.6). The list is whatever `GET /api/me` returned; switching
 * keeps membership in both rooms and only moves the socket, so nothing is joined twice.
 */

import { useState } from 'react';
import { fill, useStrings } from '../i18n';
import { loadRooms, useRooms } from '../lib/rooms';

type Props = {
  readonly token: string;
  readonly currentRoomId: string;
  readonly onSwitch: (roomId: string) => void;
  /** The room being opened; the list says "Opening…" instead of going silently dead. */
  readonly switchingTo: string | null;
};

export function RoomList({ token, currentRoomId, onSwitch, switchingTo }: Props): JSX.Element {
  const strings = useStrings();
  const { rooms, loaded, error } = useRooms();
  const [isOpen, setIsOpen] = useState(false);

  const open = (next: boolean): void => {
    setIsOpen(next);
    // Load on first open rather than on mount: most sessions never leave their room.
    if (next && !loaded) void loadRooms(token);
  };

  return (
    <details
      open={isOpen}
      onToggle={(event) => open((event.currentTarget as HTMLDetailsElement).open)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !isOpen) return;
        // Closing must not strand focus inside a menu that is no longer rendered.
        setIsOpen(false);
        event.currentTarget.querySelector('summary')?.focus();
      }}
      className="relative"
    >
      <summary className="cursor-pointer list-none rounded-full border border-neutral-200 px-2.5 py-1 text-xs font-medium text-neutral-600 hover:bg-neutral-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800">
        {loaded && rooms.length > 0
          ? fill(strings.rooms.toggleCount, { count: rooms.length })
          : strings.rooms.toggle}
      </summary>

      <div className="absolute start-0 top-9 z-20 w-64 rounded-xl border border-neutral-200 bg-white p-2 shadow-lg dark:border-neutral-700 dark:bg-neutral-900">
        {error !== null && (
          <div className="px-2 py-1.5 text-xs text-red-700 dark:text-red-400">
            <p>{error}</p>
            <button
              type="button"
              onClick={() => void loadRooms(token)}
              className="mt-1 font-medium underline underline-offset-2"
            >
              {strings.rooms.retry}
            </button>
          </div>
        )}

        {!loaded && error === null && (
          <p className="px-2 py-1.5 text-xs text-neutral-600 dark:text-neutral-400">
            {strings.rooms.loading}
          </p>
        )}

        {loaded && rooms.length === 0 && (
          <p className="px-2 py-1.5 text-xs text-neutral-600 dark:text-neutral-400">
            {strings.rooms.empty}
          </p>
        )}

        <ul className="max-h-72 overflow-y-auto">
          {rooms.map((room) => {
            const isCurrent = room.id === currentRoomId;
            return (
              <li key={room.id}>
                <button
                  type="button"
                  disabled={isCurrent || switchingTo !== null}
                  onClick={() => {
                    setIsOpen(false);
                    onSwitch(room.id);
                  }}
                  className={[
                    'flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs',
                    isCurrent
                      ? 'bg-neutral-100 font-medium dark:bg-neutral-800'
                      : 'hover:bg-neutral-50 dark:hover:bg-neutral-800',
                  ].join(' ')}
                >
                  <span className="min-w-0">
                    <span className="block truncate">{room.name}</span>
                    <span className="block font-mono text-[10px] tracking-[0.12em] text-neutral-600 dark:text-neutral-400">
                      {room.code}
                    </span>
                  </span>
                  {!isCurrent && room.unreadCount > 0 ? (
                    // Unread beats the role label: it is the reason someone opens this list.
                    <span
                      aria-label={fill(strings.rooms.unreadLabel, { count: room.unreadCount })}
                      className="shrink-0 rounded-full bg-indigo-600 px-1.5 py-0.5 text-[10px] font-semibold text-white dark:bg-indigo-500"
                    >
                      {fill(strings.rooms.unread, { count: room.unreadCount })}
                    </span>
                  ) : (
                    <span className="shrink-0 text-[10px] text-neutral-600 dark:text-neutral-400">
                      {isCurrent
                        ? strings.rooms.current
                        : switchingTo === room.id
                          ? strings.rooms.opening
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
      </div>
    </details>
  );
}
