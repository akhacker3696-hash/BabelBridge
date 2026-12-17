/**
 * Room overflow menu (docs/12 §3.4). The header keeps the room name, join code, presence,
 * the interface language, the room list and the profile. Owner tools, the glossary,
 * account actions and Leave live here, one click away, so the header stays one row.
 */

import { useRef, useState } from 'react';
import { useStrings } from '../i18n';

export type RoomMenuItem = {
  readonly label: string;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  /** Destructive items (Leave) read in the danger colour. */
  readonly danger?: boolean;
};

type Props = {
  /** Groups are separated by a thin rule; an empty group renders nothing. */
  readonly groups: readonly (readonly RoomMenuItem[])[];
};

export function RoomMenu({ groups }: Props): JSX.Element {
  const strings = useStrings();
  const [isOpen, setIsOpen] = useState(false);
  const detailsRef = useRef<HTMLDetailsElement>(null);

  return (
    <details
      ref={detailsRef}
      open={isOpen}
      onToggle={(event) => setIsOpen((event.currentTarget as HTMLDetailsElement).open)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !isOpen) return;
        // Closing must not strand focus inside a menu that is no longer rendered.
        setIsOpen(false);
        event.currentTarget.querySelector('summary')?.focus();
      }}
      className="relative"
    >
      <summary
        aria-label={strings.header.more}
        title={strings.header.more}
        className="flex h-8 w-8 cursor-pointer list-none items-center justify-center rounded-full border border-neutral-200 text-base leading-none text-neutral-600 hover:bg-neutral-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
      >
        <span aria-hidden="true">⋯</span>
      </summary>

      <div className="absolute end-0 top-9 z-20 w-48 rounded-xl border border-neutral-200 bg-white p-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-900">
        {groups
          .filter((group) => group.length > 0)
          .map((group, index) => (
            <div
              key={index}
              className={
                index === 0
                  ? ''
                  : 'mt-1 border-t border-neutral-100 pt-1 dark:border-neutral-800'
              }
            >
              {group.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  disabled={item.disabled === true}
                  onClick={() => {
                    setIsOpen(false);
                    item.onSelect();
                  }}
                  className={[
                    'block w-full rounded-lg px-2.5 py-1.5 text-start text-xs font-medium disabled:opacity-40',
                    item.danger === true
                      ? 'text-rose-600 hover:bg-rose-50 dark:text-rose-300 dark:hover:bg-rose-500/10'
                      : 'text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800',
                  ].join(' ')}
                >
                  {item.label}
                </button>
              ))}
            </div>
          ))}
      </div>
    </details>
  );
}
