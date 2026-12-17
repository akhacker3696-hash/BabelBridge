/**
 * Translation feedback (FR-27, Phase 6.6). Owner only.
 *
 * Which readings a member said were wrong. The list shows both texts, so the owner can
 * judge without hunting for the message, and add the bad word to the glossary next door.
 * DeepL is the only translator, so there is no provider picker here.
 */

import { type TranslationReportDto } from '@babelbridge/shared';
import { useEffect, useState } from 'react';
import { useStrings } from '../i18n';
import { ApiError, fetchTranslationReports } from '../lib/api';

type Props = {
  readonly token: string;
  readonly roomId: string;
  readonly onClose: () => void;
};

export function RoomSettingsPanel({ token, roomId, onClose }: Props): JSX.Element {
  const strings = useStrings();
  const [reports, setReports] = useState<TranslationReportDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const feedback = await fetchTranslationReports(token, roomId);
        if (!cancelled) setReports(feedback.reports);
      } catch (caught) {
        if (!cancelled) {
          setError(caught instanceof ApiError ? caught.message : strings.settings.loadFailed);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, roomId, strings.settings.loadFailed]);

  return (
    <section className="rounded-2xl border border-indigo-100 bg-white p-4 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm font-medium">{strings.settings.title}</p>
        <button
          type="button"
          onClick={onClose}
          className="rounded-full border border-neutral-200 px-2 py-0.5 text-[10px] font-medium text-neutral-600 hover:bg-neutral-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
        >
          {strings.common.dismiss}
        </button>
      </div>

      {error !== null && (
        <p role="alert" className="mt-2 text-[11px] text-red-700 dark:text-red-400">
          {error}
        </p>
      )}

      <p className="mt-3 text-[11px] font-medium text-neutral-700 dark:text-neutral-300">
        {strings.settings.feedback}
      </p>
      {reports === null && error === null && (
        <p className="mt-1 text-[11px] text-neutral-600 dark:text-neutral-400">
          {strings.settings.loading}
        </p>
      )}
      {reports !== null && reports.length === 0 && (
        <p className="mt-1 text-[11px] text-neutral-600 dark:text-neutral-400">
          {strings.settings.noFeedback}
        </p>
      )}
      {reports !== null && reports.length > 0 && (
        <ul className="mt-1 space-y-2">
          {reports.map((report) => (
            <li
              key={`${report.messageId}:${report.targetLang}:${report.reporterId}`}
              className="rounded-lg border border-neutral-200 p-2 text-[11px] dark:border-neutral-800"
            >
              <p dir="auto" className="whitespace-pre-wrap break-words">
                {report.messageText}
              </p>
              <p
                dir="auto"
                className="mt-1 whitespace-pre-wrap break-words text-amber-800 dark:text-amber-300"
              >
                {report.translatedText}
              </p>
              <p className="mt-1 text-neutral-600 dark:text-neutral-400">
                {report.reporterName} · {report.targetLang} ·{' '}
                {new Date(report.createdAt).toLocaleDateString()}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
