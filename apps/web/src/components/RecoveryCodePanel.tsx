/**
 * The one-time recovery code, shown after sign-up, claim or recovery (6.3 follow-up).
 *
 * It is on screen once and never again: the server keeps only a hash. The user must
 * confirm they saved it before the panel lets them into the room, because a code that
 * was never written down is the same as no code at all.
 */

import { useState } from 'react';
import { useStrings } from '../i18n';

type Props = {
  readonly code: string;
  readonly onDone: () => void;
};

export function RecoveryCodePanel({ code, onDone }: Props): JSX.Element {
  const strings = useStrings();
  const [copied, setCopied] = useState(false);

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can be refused; the code stays on screen to be written down.
      setCopied(false);
    }
  };

  return (
    <div className="mt-4 space-y-3 border-t border-indigo-100 pt-4 dark:border-neutral-800">
      <p className="text-sm font-medium">{strings.account.recoveryTitle}</p>
      <p className="text-xs text-neutral-600 dark:text-neutral-400">{strings.account.recoveryNote}</p>

      <div className="flex flex-wrap items-center gap-2">
        <code className="flex-1 rounded-lg border border-neutral-300 bg-neutral-50 px-3 py-2 font-mono text-sm tracking-wider dark:border-neutral-700 dark:bg-neutral-950">
          {code}
        </code>
        <button
          type="button"
          onClick={() => void copy()}
          className="rounded-lg border border-neutral-300 px-3 py-2 text-xs font-medium dark:border-neutral-700"
        >
          {copied ? strings.account.recoveryCopied : strings.account.recoveryCopy}
        </button>
      </div>

      <button
        type="button"
        onClick={onDone}
        className="w-full rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-indigo-500 dark:bg-indigo-500"
      >
        {strings.account.recoveryDone}
      </button>
    </div>
  );
}
