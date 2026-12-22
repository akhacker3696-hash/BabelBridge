/**
 * Information panel (FR-27, FR-45, FR-46). Owner only.
 *
 * One place for the room's review lists: who may speak (mute or allow), the flagged
 * messages, and the readings a member said were wrong. A mute is a state, not a
 * toggle, so two owners in two tabs cannot flip each other's choice by accident.
 */

import type { MemberDto, MessageReportDto, TranslationReportDto } from '@babelbridge/shared';
import { useEffect, useState } from 'react';
import { useStrings } from '../i18n';
import { ApiError, fetchReports, fetchRoom, fetchTranslationReports, setMemberMuted } from '../lib/api';

type Props = {
  readonly token: string;
  readonly roomId: string;
  readonly currentUserId: string;
  readonly onClose: () => void;
  /** The chat store keeps the member list; the composer reads my own mute from it. */
  readonly onMemberMuted: (userId: string, muted: boolean) => void;
};

export function InformationPanel({
  token,
  roomId,
  currentUserId,
  onClose,
  onMemberMuted,
}: Props): JSX.Element {
  const strings = useStrings();
  const [members, setMembers] = useState<MemberDto[] | null>(null);
  const [reports, setReports] = useState<MessageReportDto[] | null>(null);
  const [feedback, setFeedback] = useState<TranslationReportDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [room, flags, wrong] = await Promise.all([
          fetchRoom(token, roomId),
          fetchReports(token, roomId),
          fetchTranslationReports(token, roomId),
        ]);
        if (cancelled) return;
        setMembers(room.members);
        setReports(flags.reports);
        setFeedback(wrong.reports);
      } catch (caught) {
        if (!cancelled) {
          setError(caught instanceof ApiError ? caught.message : strings.information.loadFailed);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, roomId, strings.information.loadFailed]);

  const toggleMute = async (member: MemberDto): Promise<void> => {
    setBusyUserId(member.userId);
    setError(null);
    try {
      const result = await setMemberMuted(token, roomId, member.userId, !member.muted);
      setMembers((current) =>
        current === null
          ? null
          : current.map((row) =>
              row.userId === result.userId ? { ...row, muted: result.muted } : row,
            ),
      );
      onMemberMuted(result.userId, result.muted);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : strings.moderation.saveFailed);
    } finally {
      setBusyUserId(null);
    }
  };

  const others = (members ?? []).filter((member) => member.userId !== currentUserId);
  const isLoading = members === null || reports === null || feedback === null;

  return (
    <section className="rounded-lg border border-neutral-200 bg-white p-4  dark:border-neutral-800 dark:bg-neutral-900">
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm font-medium">{strings.information.title}</p>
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

      {isLoading && error === null && (
        <p className="mt-3 text-[11px] text-neutral-600 dark:text-neutral-400">
          {strings.moderation.loading}
        </p>
      )}

      {members !== null && (
        <>
          <p className="mt-3 text-[11px] font-medium text-neutral-700 dark:text-neutral-300">
            {strings.moderation.members}
          </p>
          {others.length === 0 ? (
            <p className="mt-1 text-[11px] text-neutral-600 dark:text-neutral-400">
              {strings.moderation.noMembers}
            </p>
          ) : (
            <ul className="mt-1 space-y-1">
              {others.map((member) => (
                <li
                  key={member.userId}
                  className="flex items-center justify-between gap-2 text-[11px] text-neutral-700 dark:text-neutral-300"
                >
                  <span>
                    {member.displayName}
                    {member.muted ? ` · ${strings.moderation.muted}` : ''}
                  </span>
                  <button
                    type="button"
                    onClick={() => void toggleMute(member)}
                    disabled={busyUserId === member.userId}
                    className="rounded px-1.5 py-0.5 font-medium underline underline-offset-2 disabled:opacity-40"
                  >
                    {member.muted ? strings.moderation.unmute : strings.moderation.mute}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {reports !== null && (
        <>
          <p className="mt-4 text-[11px] font-medium text-neutral-700 dark:text-neutral-300">
            {strings.moderation.reports}
          </p>
          {reports.length === 0 ? (
            <p className="mt-1 text-[11px] text-neutral-600 dark:text-neutral-400">
              {strings.moderation.noReports}
            </p>
          ) : (
            <ul className="mt-1 space-y-2">
              {reports.map((report) => (
                <li
                  key={`${report.messageId}:${report.reporterId}`}
                  className="rounded-lg border border-neutral-200 p-2 text-[11px] dark:border-neutral-800"
                >
                  <p dir="auto" className="whitespace-pre-wrap break-words">
                    {report.messageText}
                  </p>
                  <p className="mt-1 text-neutral-600 dark:text-neutral-400">
                    {report.reporterName} · {strings.moderation.reasons[report.reason]} ·{' '}
                    {new Date(report.createdAt).toLocaleDateString()}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {feedback !== null && (
        <>
          <p className="mt-4 text-[11px] font-medium text-neutral-700 dark:text-neutral-300">
            {strings.settings.feedback}
          </p>
          {feedback.length === 0 ? (
            <p className="mt-1 text-[11px] text-neutral-600 dark:text-neutral-400">
              {strings.settings.noFeedback}
            </p>
          ) : (
            <ul className="mt-1 space-y-2">
              {feedback.map((report) => (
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
        </>
      )}
    </section>
  );
}
