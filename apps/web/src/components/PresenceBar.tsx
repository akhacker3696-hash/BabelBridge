/**
 * Online list and typing line (FR-31, FR-32).
 *
 * Presence is a server snapshot; this component only orders and labels it. A member we
 * have never seen a presence event for is rendered as offline rather than assumed online.
 */

import { getLanguage, type PresenceMemberDto } from '@babelbridge/shared';
import { currentStrings, fill, useStrings } from '../i18n';

type Props = {
  readonly presence: PresenceMemberDto[];
  readonly typers: { readonly userId: string; readonly displayName: string }[];
  readonly currentUserId: string;
};

/** "Kenji is typing…", "Kenji and Mira are typing…", "3 people are typing…" */
export function typingLabel(
  typers: { readonly userId: string; readonly displayName: string }[],
): string | null {
  const strings = currentStrings();
  if (typers.length === 0) return null;
  const [first, second] = typers;
  if (first === undefined) return null;
  if (typers.length === 1) {
    return fill(strings.presence.typingOne, { name: first.displayName });
  }
  if (typers.length === 2 && second !== undefined) {
    return fill(strings.presence.typingTwo, {
      first: first.displayName,
      second: second.displayName,
    });
  }
  return fill(strings.presence.typingMany, { count: typers.length });
}

function initial(name: string): string {
  return name.trim().charAt(0).toUpperCase() || '?';
}

export function PresenceBar({ presence, typers, currentUserId }: Props): JSX.Element {
  const strings = useStrings();
  const online = presence.filter((member) => member.online || member.userId === currentUserId);
  const typing = typingLabel(typers);

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
      <span
        className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2 py-0.5 font-medium text-emerald-700 ring-1 ring-inset ring-emerald-100 dark:bg-emerald-500/10 dark:text-emerald-300 dark:ring-emerald-500/20"
        title={strings.presence.onlineTitle}
      >
        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
        {fill(strings.presence.online, { count: online.length })}
      </span>

      <ul className="flex flex-wrap items-center gap-1" aria-label={strings.presence.label}>
        {online.map((member) => {
          const isSelf = member.userId === currentUserId;
          return (
            <li
              key={member.userId}
              className={[
                'flex items-center gap-1 rounded-full border py-0.5 ps-0.5 pe-2',
                isSelf
                  ? 'border-indigo-200 bg-indigo-50 text-indigo-700 dark:border-indigo-500/30 dark:bg-indigo-500/10 dark:text-indigo-200'
                  : 'border-neutral-200 bg-white text-neutral-600 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300',
              ].join(' ')}
            >
              <span
                aria-hidden="true"
                className={[
                  'flex h-4 w-4 items-center justify-center rounded-full text-[9px] font-semibold',
                  isSelf
                    ? 'bg-indigo-600 text-white'
                    : 'bg-neutral-200 text-neutral-600 dark:bg-neutral-700 dark:text-neutral-200',
                ].join(' ')}
              >
                {initial(member.displayName)}
              </span>
              <span className={isSelf ? 'font-medium' : ''}>
                {isSelf
                  ? fill(strings.presence.you, { name: member.displayName })
                  : member.displayName}
              </span>
              <span className="text-neutral-600 dark:text-neutral-400">
                {getLanguage(member.language)?.nativeName ?? member.language}
              </span>
            </li>
          );
        })}
      </ul>

      {/* Visual only: the spec keeps live regions for messages (docs/12 §6), and a typing
          indicator that re-announces on every keystroke is noise. */}
      <span className="italic text-indigo-600 dark:text-indigo-300">{typing ?? ''}</span>
    </div>
  );
}
