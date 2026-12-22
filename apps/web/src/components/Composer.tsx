/**
 * Composer (docs/12 §3.3). Enter sends, Shift+Enter breaks the line, the text is never
 * lost on failure, and the ack has a deadline: no ack in 1 s means "not sent" (RT7).
 */

import { COUNTER_VISIBLE_AT, MAX_MESSAGE_LENGTH, getLanguage, type UserDto } from '@babelbridge/shared';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { fill, useStrings } from '../i18n';
import {
  addOptimistic,
  enqueueSend,
  markFailed,
  markQueued,
  markSent,
  setError,
} from '../lib/chat-store';
import { getSocket } from '../lib/socket';

const ACK_TIMEOUT_MS = 1_000;
/** Server coalesces to one broadcast per 2 s; sending at that cadence keeps it honest. */
const TYPING_REFRESH_MS = 2_000;
/** Stop announcing after this much silence, well before the server's 3 s TTL (FR-32). */
const TYPING_IDLE_MS = 2_500;

type Props = {
  readonly roomId: string;
  readonly user: UserDto;
  /** The owner muted me: the server refuses a send, so do not pretend it will work. */
  readonly isMuted: boolean;
};

export function Composer({ roomId, user, isMuted }: Props): JSX.Element {
  const strings = useStrings();
  const [text, setText] = useState('');
  /** A muted member's client learns the truth from the first refused send (FR-46). */
  const [mutedNow, setMutedNow] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const typingSentAt = useRef(0);
  const idleTimer = useRef<number | null>(null);
  const hasAnnouncedTyping = useRef(false);

  const stopTyping = (): void => {
    if (idleTimer.current !== null) {
      window.clearTimeout(idleTimer.current);
      idleTimer.current = null;
    }
    if (!hasAnnouncedTyping.current) return;
    hasAnnouncedTyping.current = false;
    typingSentAt.current = 0;
    getSocket()?.emit('typing:stop', { roomId }, () => undefined);
  };

  const announceTyping = (value: string): void => {
    if (value.trim().length === 0) {
      stopTyping();
      return;
    }

    const socket = getSocket();
    if (socket === null || !socket.connected) return;

    const now = Date.now();
    if (now - typingSentAt.current >= TYPING_REFRESH_MS) {
      typingSentAt.current = now;
      hasAnnouncedTyping.current = true;
      socket.emit('typing:start', { roomId }, () => undefined);
    }

    if (idleTimer.current !== null) window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(stopTyping, TYPING_IDLE_MS);
  };

  // A tab closed mid-typing must not leave an indicator behind (FR-32).
  useEffect(() => stopTyping, []);

  useEffect(() => {
    const input = inputRef.current;
    if (input === null) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  }, [text]);

  const isOverLimit = text.length > MAX_MESSAGE_LENGTH;
  const canSend = text.trim().length > 0 && !isOverLimit;

  const send = (): void => {
    if (!canSend) return;
    const value = text.trim();
    const clientId = crypto.randomUUID();

    stopTyping();
    addOptimistic(value, user, clientId);
    setText('');

    const socket = getSocket();
    // Offline: keep the bubble and flush it in order on reconnect (FR-34), rather than
    // failing a message the user has no way to retry until the socket is back.
    if (socket === null || !socket.connected) {
      enqueueSend({ clientId, roomId, text: value });
      // Never show "Sending…" for a message that is only sitting in the queue.
      markQueued(clientId);
      return;
    }

    let isSettled = false;
    const timer = window.setTimeout(() => {
      if (isSettled) return;
      isSettled = true;
      markFailed(clientId);
    }, ACK_TIMEOUT_MS);

    socket.emit('message:send', { clientId, roomId, text: value }, (response) => {
      if (isSettled) return;
      isSettled = true;
      window.clearTimeout(timer);

      if (response.ok) {
        markSent(clientId, response.data);
      } else {
        // The bubble keeps the text so retry can reuse the same clientId (G6).
        markFailed(clientId);
        setError(response.error.message);
        // The server says why; a mute is a state, so stop offering the textarea.
        if (response.error.code === 'MUTED') setMutedNow(true);
      }
    });

    inputRef.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      send();
    }
  };

  const nativeLanguage = getLanguage(user.language)?.nativeName ?? strings.common.yourLanguage;

  if (isMuted || mutedNow) {
    return (
      <div className="border-t border-neutral-200 bg-white px-4 py-3 dark:border-neutral-800 dark:bg-neutral-950">
        <p role="status" className="mx-auto max-w-2xl text-center text-xs text-neutral-700 dark:text-neutral-300">
          {strings.composer.muted}
        </p>
      </div>
    );
  }

  return (
    <div className="border-t border-neutral-200 bg-white px-3 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-4 dark:border-neutral-800 dark:bg-neutral-950">
      <div className="mx-auto max-w-2xl">
        <div className="flex items-end gap-2">
          {/* `dir=auto`: caret and alignment follow what is typed, not the UI language. */}
          <textarea
            ref={inputRef}
            rows={1}
            dir="auto"
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              announceTyping(event.target.value);
            }}
            onKeyDown={onKeyDown}
            onBlur={stopTyping}
            placeholder={fill(strings.composer.placeholder, { language: nativeLanguage })}
            aria-label={fill(strings.composer.label, { language: nativeLanguage })}
            className="max-h-40 flex-1 resize-none rounded-md border border-neutral-300 bg-white px-3 py-2.5 text-sm outline-none transition-colors focus:border-neutral-900 dark:border-neutral-700 dark:bg-neutral-950 dark:focus:border-neutral-400"
          />
          <button
            type="button"
            onClick={send}
            disabled={!canSend}
            className="rounded-md bg-neutral-900 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-neutral-700 disabled:cursor-not-allowed disabled:opacity-30 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-300"
          >
            {strings.composer.send}
          </button>
        </div>

        <div className="mt-1.5 flex items-center justify-between text-[11px] text-neutral-400 dark:text-neutral-500">
          <span>
            {isOverLimit
              ? fill(strings.composer.tooLong, { max: MAX_MESSAGE_LENGTH })
              : text.length > COUNTER_VISIBLE_AT
                ? fill(strings.composer.counter, { used: text.length, max: MAX_MESSAGE_LENGTH })
                : ''}
          </span>
          {/* A phone has no Shift+Enter key, so the hint is desktop only. */}
          <span className="hidden sm:inline">{strings.composer.hint}</span>
        </div>
      </div>
    </div>
  );
}
