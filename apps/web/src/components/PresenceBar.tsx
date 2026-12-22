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

export function PresenceBar({ presence, typers, currentUserId }: Props): JSX.Element {
  const strings = useStrings();
  const online = presence.filter((member) => member.online || member.userId === currentUserId);
  const typing = typingLabel(typers);

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-neutral-500 dark:text-neutral-400">
      <span className="inline-flex items-center gap-1.5" title={strings.presence.onlineTitle}>
        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-emerald-600" />
        {fill(strings.presence.online, { count: online.length })}
      </span>

      <span aria-hidden="true">·</span>

      <ul className="flex flex-wrap items-center gap-x-2 gap-y-0.5" aria-label={strings.presence.label}>
        {online.map((member) => {
          const isSelf = member.userId === currentUserId;
          return (
            <li key={member.userId} className="whitespace-nowrap">
              <span className={isSelf ? 'text-neutral-700 dark:text-neutral-200' : ''}>
                {isSelf
                  ? fill(strings.presence.you, { name: member.displayName })
                  : member.displayName}
              </span>{' '}
              <span className="text-neutral-400 dark:text-neutral-500">
                {getLanguage(member.language)?.nativeName ?? member.language}
              </span>
            </li>
          );
        })}
      </ul>

      {/* Visual only: the spec keeps live regions for messages (docs/12 §6), and a typing
          indicator that re-announces on every keystroke is noise. */}
      {typing !== null && <span className="italic">{typing}</span>}
    </div>
  );
}
