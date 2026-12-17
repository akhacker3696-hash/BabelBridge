/**
 * Message list. Order is the server's `seq` order, never arrival order (docs/06 §5).
 * The reader sees their own language by default, and the sender's exact words are always
 * one click away (docs/12 §3.1). Before a translation arrives the original is shown —
 * never an empty bubble.
 *
 * Older pages are fetched by `seq < cursor` (FR-33); the list never paginates by index,
 * so a message arriving mid-scroll cannot shift the page.
 */

import {
  LANGUAGES,
  REPORT_REASONS,
  getLanguage,
  type MessageEditDto,
  type ReportReason,
  type TranslationDto,
} from '@babelbridge/shared';
import { useEffect, useRef, useState } from 'react';
import { fill, useStrings, useUiLanguage } from '../i18n';
import { ApiError } from '../lib/api';
import type { ChatMessage } from '../lib/chat-store';

type Props = {
  readonly messages: ChatMessage[];
  /** Highest `seq` each member has seen, used for the "Seen" line (6.7). */
  readonly reads: Readonly<Record<string, number>>;
  readonly currentUserId: string;
  readonly readerLanguage: string;
  readonly emptyLanguageName: string;
  readonly hasMore: boolean;
  readonly isPaging: boolean;
  readonly onRetry: (message: ChatMessage) => void;
  readonly onLoadMore: () => void;
  /** Asks the server for one message in another language (FR-20, FR-25). */
  readonly onTranslate: (messageId: string, targetLang: string) => void;
  /** Author-only removal; the server removes it for everyone (6.4). */
  readonly onDelete: (message: ChatMessage) => void;
  /** Author-only edit; resolves to an error message, or null on success (6.4). */
  readonly onEdit: (message: ChatMessage, text: string) => Promise<string | null>;
  /** Every earlier version of one message, oldest first (FR-43). */
  readonly onLoadEdits: (messageId: string) => Promise<MessageEditDto[]>;
  /** Flags someone else's message; resolves to an error message, or null (FR-45). */
  readonly onReport: (messageId: string, reason: ReportReason) => Promise<string | null>;
  /** Says the translation being read is wrong; resolves to an error, or null (6.6). */
  readonly onTranslationWrong: (
    messageId: string,
    targetLang: string,
  ) => Promise<string | null>;
};

/** Sorted once per render pass is wasteful; the menu order is fixed for the session. */
const LANGUAGE_OPTIONS = [...LANGUAGES].sort((a, b) => a.nativeName.localeCompare(b.nativeName));

/**
 * Only these three mean "this is derived text worth labelling". `same` means the author
 * already wrote in the reader's language, and the other two show the original.
 */
function hasDerivedText(translation: TranslationDto | undefined): translation is TranslationDto {
  return (
    translation !== undefined &&
    (translation.status === 'translated' ||
      translation.status === 'cached' ||
      translation.status === 'fallback')
  );
}

export function MessageList({
  messages,
  reads,
  currentUserId,
  readerLanguage,
  emptyLanguageName,
  hasMore,
  isPaging,
  onRetry,
  onLoadMore,
  onTranslate,
  onDelete,
  onEdit,
  onLoadEdits,
  onReport,
  onTranslationWrong,
}: Props): JSX.Element {
  const strings = useStrings();
  const containerRef = useRef<HTMLDivElement>(null);
  const [isPinned, setIsPinned] = useState(true);
  /** One concise "Kenji: おはよう" sentence, instead of the bubble's whole status line. */
  const [announcement, setAnnouncement] = useState('');
  /** The newest message already announced; `null` until the first render (no history read-out). */
  const announcedRef = useRef<string | null>(null);
  /** Scroll height before an older page lands, so the reader keeps their place. */
  const anchor = useRef<{ height: number; top: number } | null>(null);

  useEffect(() => {
    if (!isPinned) return;
    const container = containerRef.current;
    if (container === null) return;
    container.scrollTop = container.scrollHeight;
  }, [messages.length, isPinned]);

  /** Loading an older page must not jump the reader to the bottom or to the top. */
  useEffect(() => {
    const container = containerRef.current;
    const saved = anchor.current;
    if (container === null || saved === null) return;
    anchor.current = null;
    container.scrollTop = saved.top + (container.scrollHeight - saved.height);
  }, [messages]);

  /**
   * New messages are announced politely and once (NFR-07, docs/12 §6). The list itself is
   * `aria-live="off"` because its bubbles carry a timestamp, a toggle and a 30-option
   * language picker; letting the browser diff that subtree reads all of it aloud.
   */
  useEffect(() => {
    const newest = messages[messages.length - 1];
    if (newest === undefined) return;
    const key = newest.id ?? newest.clientId;
    if (announcedRef.current === null) {
      // Initial backfill: the reader is starting here, not receiving these now.
      announcedRef.current = key;
      return;
    }
    if (announcedRef.current === key) return;
    announcedRef.current = key;
    // Own messages are already known to the writer; announcing them is noise.
    if (newest.authorId === currentUserId) return;

    const translation = newest.translations[readerLanguage];
    const spoken = hasDerivedText(translation) ? translation.text : newest.text;
    setAnnouncement(`${newest.authorName}: ${spoken}`);
  }, [messages, currentUserId, readerLanguage]);

  const loadMore = (): void => {
    const container = containerRef.current;
    if (container !== null) anchor.current = { height: container.scrollHeight, top: container.scrollTop };
    onLoadMore();
  };

  return (
    <div
      ref={containerRef}
      onScroll={() => {
        const container = containerRef.current;
        if (container === null) return;
        setIsPinned(container.scrollHeight - container.scrollTop - container.clientHeight < 80);
        if (container.scrollTop < 80 && hasMore && !isPaging) loadMore();
      }}
      className="flex-1 overflow-y-auto px-4 py-6"
      tabIndex={0}
      role="log"
      aria-live="off"
      aria-label={strings.messages.label}
    >
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </p>

      {hasMore && (
        <div className="mx-auto mb-4 max-w-2xl text-center">
          <button
            type="button"
            onClick={loadMore}
            disabled={isPaging}
            className="rounded-lg border border-neutral-300 px-3 py-1 text-xs font-medium text-neutral-600 disabled:opacity-50 dark:border-neutral-700 dark:text-neutral-400"
          >
            {isPaging ? strings.messages.loadingOlder : strings.messages.loadOlder}
          </button>
        </div>
      )}

      {messages.length === 0 ? (
        <p className="mt-12 text-center text-sm text-neutral-600 dark:text-neutral-400">
          {fill(strings.messages.empty, { language: emptyLanguageName })}
        </p>
      ) : (
        <ol className="mx-auto flex max-w-2xl flex-col gap-3">
          {messages.map((message) => (
            <MessageBubble
              key={message.clientId}
              message={message}
              isOwn={message.authorId === currentUserId}
              readerLanguage={readerLanguage}
              seenCount={seenCountFor(message, reads, currentUserId)}
              onRetry={onRetry}
              onTranslate={onTranslate}
              onDelete={onDelete}
              onEdit={onEdit}
              onLoadEdits={onLoadEdits}
              onReport={onReport}
              onTranslationWrong={onTranslationWrong}
            />
          ))}
        </ol>
      )}
    </div>
  );
}

/**
 * How many other people have seen this message (Phase 6.7). The count comes from the
 * read map, not the member list: the member list is a join-time snapshot and would miss
 * anyone who joined later.
 */
function seenCountFor(
  message: ChatMessage,
  reads: Readonly<Record<string, number>>,
  currentUserId: string,
): number {
  const { seq } = message;
  if (seq === null) return 0;
  return Object.entries(reads).filter(
    ([userId, upToSeq]) => userId !== currentUserId && upToSeq >= seq,
  ).length;
}

function MessageBubble({
  message,
  isOwn,
  readerLanguage,
  seenCount,
  onRetry,
  onTranslate,
  onDelete,
  onEdit,
  onLoadEdits,
  onReport,
  onTranslationWrong,
}: {
  message: ChatMessage;
  isOwn: boolean;
  readerLanguage: string;
  seenCount: number;
  onRetry: (message: ChatMessage) => void;
  onTranslate: (messageId: string, targetLang: string) => void;
  onDelete: (message: ChatMessage) => void;
  onEdit: (message: ChatMessage, text: string) => Promise<string | null>;
  onLoadEdits: (messageId: string) => Promise<MessageEditDto[]>;
  onReport: (messageId: string, reason: ReportReason) => Promise<string | null>;
  onTranslationWrong: (messageId: string, targetLang: string) => Promise<string | null>;
}): JSX.Element {
  const strings = useStrings();
  const uiLanguage = useUiLanguage();
  // The bubble carries `dir="auto"`, so CSS logical corners would follow the message
  // text, not the interface. Pick the tail corner from the interface direction (6.11).
  const isUiRtl = getLanguage(uiLanguage)?.dir === 'rtl';
  const [isShowingOriginal, setIsShowingOriginal] = useState(false);
  /** Edit-in-place replaces the text for everyone, so it needs its own small state (6.4). */
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  /** Two clicks, never a browser dialog: the second one removes it for everyone (6.4). */
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false);
  /** One message can be read in another language without changing the room default. */
  const [viewLang, setViewLang] = useState<string | null>(null);
  /** Earlier versions, fetched on the first click and kept for this bubble (FR-43). */
  const [edits, setEdits] = useState<MessageEditDto[] | null>(null);
  const [isShowingEdits, setIsShowingEdits] = useState(false);
  const [isLoadingEdits, setIsLoadingEdits] = useState(false);
  const [editsError, setEditsError] = useState<string | null>(null);
  /** Two steps, like delete: pick a reason only after asking anyway (FR-45). */
  const [isReporting, setIsReporting] = useState(false);
  const [isReported, setIsReported] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  /** "This is wrong" on the translation this reader is looking at (6.6). */
  const [isWrongReported, setIsWrongReported] = useState(false);
  const [wrongError, setWrongError] = useState<string | null>(null);
  const [isSendingWrong, setIsSendingWrong] = useState(false);

  const time = new Date(message.createdAt).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
  });

  const activeLang = viewLang ?? readerLanguage;
  const translation = message.translations[activeLang];
  const hasTranslation = hasDerivedText(translation);
  const hasFailed = translation?.status === 'failed';
  const isBudgetPaused = translation?.status === 'budget_exhausted';
  const sourceName = getLanguage(message.authorLanguage)?.name ?? message.authorLanguage;
  const body = hasTranslation && !isShowingOriginal ? translation.text : message.text;

  const startEditing = (): void => {
    setDraft(message.text);
    setEditError(null);
    setIsEditing(true);
  };

  const saveEdit = async (): Promise<void> => {
    const text = draft.trim();
    if (text === '' || isSavingEdit) return;
    setIsSavingEdit(true);
    setEditError(null);
    const error = await onEdit(message, text);
    setIsSavingEdit(false);
    if (error !== null) {
      setEditError(error);
      return;
    }
    setIsEditing(false);
  };

  const fileReport = async (reason: ReportReason): Promise<void> => {
    if (message.id === null) return;
    setReportError(null);
    const error = await onReport(message.id, reason);
    if (error !== null) {
      setReportError(error);
      return;
    }
    setIsReported(true);
    setIsReporting(false);
  };

  const flagTranslation = async (): Promise<void> => {
    if (message.id === null || isSendingWrong) return;
    setIsSendingWrong(true);
    setWrongError(null);
    const error = await onTranslationWrong(message.id, activeLang);
    setIsSendingWrong(false);
    if (error !== null) {
      setWrongError(error);
      return;
    }
    setIsWrongReported(true);
  };

  /** First click loads and opens; later clicks only toggle, so history is read once. */
  const toggleEdits = async (): Promise<void> => {
    if (isShowingEdits) {
      setIsShowingEdits(false);
      return;
    }
    setIsShowingEdits(true);
    if (edits !== null || isLoadingEdits || message.id === null) return;

    setIsLoadingEdits(true);
    setEditsError(null);
    try {
      setEdits(await onLoadEdits(message.id));
    } catch (caught) {
      setEditsError(caught instanceof ApiError ? caught.message : strings.messages.editsFailed);
    } finally {
      setIsLoadingEdits(false);
    }
  };

  const changeLanguage = (next: string): void => {
    const language = next === readerLanguage ? null : next;
    setViewLang(language);
    setIsShowingOriginal(false);
    // Only the server translates; the client never invents text (G4).
    if (language !== null && message.id !== null && message.translations[language] === undefined) {
      onTranslate(message.id, language);
    }
  };

  return (
    <li className={['flex flex-col gap-1', isOwn ? 'items-end' : 'items-start'].join(' ')}>
      {!isOwn && (
        <span className="px-1 text-xs font-semibold text-indigo-600 dark:text-indigo-300">
          {message.authorName}
        </span>
      )}

      <div
        dir="auto"
        className={[
          'max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-4 py-2 text-sm shadow-sm',
          isOwn === isUiRtl ? 'rounded-bl-md' : 'rounded-br-md',
          isOwn
            ? 'bg-indigo-600 text-white dark:bg-indigo-500'
            : 'border border-neutral-200/80 bg-white text-neutral-900 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-100',
          message.status === 'failed' ? 'ring-1 ring-red-400' : '',
        ].join(' ')}
      >
        {body}
      </div>

      {isEditing && (
        <div className="w-full max-w-[85%] rounded-xl border border-indigo-200 bg-white p-2 dark:border-indigo-500/30 dark:bg-neutral-900">
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={2}
            maxLength={2000}
            aria-label={strings.messages.edit}
            className="w-full resize-none rounded-lg border border-neutral-300 px-2 py-1 text-sm outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-950"
          />
          <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px]">
            <button
              type="button"
              onClick={() => void saveEdit()}
              disabled={draft.trim() === '' || isSavingEdit}
              className="rounded-full bg-indigo-600 px-2 py-0.5 font-medium text-white disabled:opacity-40 dark:bg-indigo-500"
            >
              {isSavingEdit ? strings.messages.editSaving : strings.messages.editSave}
            </button>
            <button
              type="button"
              onClick={() => setIsEditing(false)}
              className="font-medium underline underline-offset-2"
            >
              {strings.common.dismiss}
            </button>
            {editError !== null && (
              <span role="alert" className="text-red-700 dark:text-red-400">
                {editError}
              </span>
            )}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-[11px] text-neutral-600 dark:text-neutral-400">
        <span>{time}</span>

        {message.editedAt !== null && (
          <button
            type="button"
            onClick={() => void toggleEdits()}
            aria-pressed={isShowingEdits}
            className="rounded-full px-1.5 py-0.5 font-medium underline underline-offset-2 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            {strings.messages.edited}
          </button>
        )}

        {/* Seen state is a fact about the readers, so it is only shown for own messages. */}
        {isOwn && seenCount > 0 && (
          <span className="font-medium text-indigo-600 dark:text-indigo-300">
            {fill(strings.messages.seenBy, { count: seenCount })}
          </span>
        )}

        {hasTranslation && (
          <button
            type="button"
            onClick={() => setIsShowingOriginal((current) => !current)}
            aria-pressed={isShowingOriginal}
            className="rounded-full px-1.5 py-0.5 font-medium text-indigo-600 underline underline-offset-2 hover:bg-indigo-50 dark:text-indigo-300 dark:hover:bg-indigo-500/10"
          >
            {isShowingOriginal ? strings.messages.hideOriginal : strings.messages.original}
          </button>
        )}

        {hasTranslation && !isShowingOriginal && (
          <span>{fill(strings.messages.translatedFrom, { language: sourceName })}</span>
        )}
        {hasTranslation && isShowingOriginal && (
          <span>{fill(strings.messages.originalFrom, { language: sourceName })}</span>
        )}
        {/* The reader is the only one who can judge their own translation (6.6). */}
        {hasTranslation && !isShowingOriginal && message.id !== null && (
          isWrongReported ? (
            <span className="text-neutral-600 dark:text-neutral-400">
              {strings.settings.wrongSent}
            </span>
          ) : (
            <button
              type="button"
              onClick={() => void flagTranslation()}
              disabled={isSendingWrong}
              className="rounded-full px-1.5 py-0.5 font-medium underline underline-offset-2 hover:bg-amber-50 disabled:opacity-40 dark:hover:bg-amber-500/10"
            >
              {strings.settings.wrong}
            </button>
          )
        )}
        {wrongError !== null && (
          <span role="alert" className="text-red-600 dark:text-red-400">
            {wrongError}
          </span>
        )}
        {hasFailed && (
          <span className="rounded-full bg-amber-50 px-1.5 py-0.5 font-medium text-amber-700 ring-1 ring-inset ring-amber-100 dark:bg-amber-500/10 dark:text-amber-300 dark:ring-amber-500/20">
            {strings.messages.unavailable}
          </span>
        )}
        {isBudgetPaused && (
          <span
            className="rounded-full bg-neutral-100 px-1.5 py-0.5 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300"
            title={strings.messages.pausedTitle}
          >
            {strings.messages.paused}
          </span>
        )}

        {/* Per-message language switch (FR-20). Hidden until the message has a server id. */}
        {message.id !== null && (
          <label className="flex items-center gap-1">
            <span className="sr-only">{strings.messages.readIn}</span>
            <select
              value={activeLang}
              onChange={(event) => changeLanguage(event.target.value)}
              className="rounded border border-neutral-200 bg-transparent px-1 py-0 text-[10px] text-neutral-600 dark:border-neutral-700 dark:text-neutral-400"
            >
              {LANGUAGE_OPTIONS.map((option) => (
                <option key={option.code} value={option.code}>
                  {option.nativeName}
                </option>
              ))}
            </select>
          </label>
        )}

        {isOwn && message.id !== null && message.status === 'sent' && !isEditing && (
          <button
            type="button"
            onClick={startEditing}
            className="font-medium underline underline-offset-2 hover:text-indigo-700 dark:hover:text-indigo-300"
          >
            {strings.messages.edit}
          </button>
        )}

        {isOwn && message.id !== null && message.status === 'sent' && (
          isConfirmingDelete ? (
            <>
              <button
                type="button"
                onClick={() => onDelete(message)}
                className="rounded-full bg-rose-50 px-1.5 py-0.5 font-medium text-rose-700 hover:bg-rose-100 dark:bg-rose-500/10 dark:text-rose-300"
              >
                {strings.messages.deleteConfirm}
              </button>
              <button
                type="button"
                onClick={() => setIsConfirmingDelete(false)}
                className="font-medium underline underline-offset-2 hover:text-neutral-800 dark:hover:text-neutral-200"
              >
                {strings.common.dismiss}
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => setIsConfirmingDelete(true)}
              className="font-medium underline underline-offset-2 hover:text-rose-700 dark:hover:text-rose-300"
            >
              {strings.messages.delete}
            </button>
          )
        )}

        {!isOwn && message.id !== null && (
          isReported ? (
            <span className="text-neutral-600 dark:text-neutral-400">
              {strings.messages.reported}
            </span>
          ) : isReporting ? (
            <>
              {REPORT_REASONS.map((reason) => (
                <button
                  key={reason}
                  type="button"
                  onClick={() => void fileReport(reason)}
                  className="font-medium underline underline-offset-2 hover:text-rose-700 dark:hover:text-rose-300"
                >
                  {strings.moderation.reasons[reason]}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setIsReporting(false)}
                className="font-medium underline underline-offset-2 hover:text-neutral-800 dark:hover:text-neutral-200"
              >
                {strings.common.dismiss}
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => setIsReporting(true)}
              className="font-medium underline underline-offset-2 hover:text-rose-700 dark:hover:text-rose-300"
            >
              {strings.messages.report}
            </button>
          )
        )}
        {reportError !== null && (
          <span role="alert" className="text-red-600 dark:text-red-400">
            {reportError}
          </span>
        )}

        {message.status === 'queued' && <span>{strings.messages.queued}</span>}
        {message.status === 'sending' && <span>{strings.messages.sending}</span>}
        {message.status === 'failed' && (
          <>
            <span className="text-red-600 dark:text-red-400">{strings.messages.notSent}</span>
            <button
              type="button"
              onClick={() => onRetry(message)}
              className="font-medium underline underline-offset-2 hover:text-neutral-800 dark:hover:text-neutral-200"
            >
              {strings.messages.retry}
            </button>
          </>
        )}
      </div>

      {/* What it said before (FR-43). Shown under the bubble so the current text stays whole. */}
      {isShowingEdits && (
        <div
          dir="auto"
          className="w-full max-w-[85%] rounded-xl border border-neutral-200 bg-neutral-50 p-2 text-[11px] text-neutral-700 dark:border-neutral-700 dark:bg-neutral-900/60 dark:text-neutral-300"
        >
          <p className="font-medium">{strings.messages.editsTitle}</p>
          {isLoadingEdits && <p className="mt-1">{strings.messages.editsLoading}</p>}
          {editsError !== null && (
            <p role="alert" className="mt-1 text-red-700 dark:text-red-400">
              {editsError}
            </p>
          )}
          {edits !== null && edits.length === 0 && !isLoadingEdits && (
            <p className="mt-1">{strings.messages.editsNone}</p>
          )}
          {edits !== null && edits.length > 0 && (
            <ol className="mt-1 space-y-1">
              {edits.map((edit) => (
                <li key={edit.editedAt} className="whitespace-pre-wrap break-words">
                  <span className="text-neutral-500 dark:text-neutral-400">
                    {new Date(edit.editedAt).toLocaleTimeString(undefined, {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>{' '}
                  {edit.text}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </li>
  );
}
