/**
 * S2 — the room (docs/12 §3). Owns the socket lifecycle for a mounted room: connect,
 * join, subscribe, heartbeat, and tear down on unmount so no listener outlives the screen.
 *
 * Presence and typing are broadcast by the server and stored once (FR-31, FR-32). The
 * visibility-aware heartbeat is the only timer this component owns.
 */

import {
  getLanguage,
  type MessageDto,
  type MessageEditDto,
  type ReportReason,
  type RoomSummaryDto,
  type TranslationDto,
  type UserDto,
} from '@babelbridge/shared';
import { useEffect, useRef, useState } from 'react';
import {
  addIncoming,
  applyEdit,
  applyFailedTranslations,
  applyPartial,
  applyTranslations,
  attachRoom,
  clearTypers,
  dequeueSend,
  getChatState,
  getPending,
  markFailed,
  markSending,
  markSent,
  prependHistory,
  removeMessage,
  resetChat,
  setBudgetWarning,
  setConnection,
  setError,
  setMemberMuted,
  setPagination,
  setPaging,
  setPresence,
  setRead,
  setRoomCode,
  setTyper,
  useChatState,
  type BudgetWarning,
  type ChatMessage,
} from '../lib/chat-store';
import { fill, useStrings } from '../i18n';
import {
  ApiError,
  fetchMessageEdits,
  fetchMessages,
  leaveRoom,
  reportMessage,
  reportTranslation,
  rotateRoomCode,
} from '../lib/api';
import { clearUnread, forgetRoom, loadRooms } from '../lib/rooms';
import type { Session } from '../lib/session';
import { setSession } from '../lib/session';
import { connectSocket, disconnectSocket, getSocket, readErrorCode } from '../lib/socket';
import { InformationPanel } from './InformationPanel';
import { UiLanguageSelect } from './UiLanguageSelect';
import { Composer } from './Composer';
import { MessageList } from './MessageList';
import { PresenceBar } from './PresenceBar';
import { ProfileEditor } from './ProfileEditor';
import { RoomAvatar } from './RoomAvatar';
import { RoomMenu, type RoomMenuItem } from './RoomMenu';

const ACK_TIMEOUT_MS = 1_000;
/** Every 15 s while visible; the server TTL is 30 s (FR-31, docs/06 §3.3). */
const HEARTBEAT_MS = 15_000;
/** Cold-start history size; a full page means older messages probably exist. */
const INITIAL_HISTORY = 50;

type Props = {
  readonly session: Session;
  readonly room: RoomSummaryDto;
  /** Phone only: opens the room list drawer (Workspace owns its state). */
  readonly onOpenSidebar: () => void;
};

export function ChatRoom({ session, room, onOpenSidebar }: Props): JSX.Element {
  const strings = useStrings();
  const {
    members,
    presence,
    typers,
    messages,
    reads,
    connection,
    error,
    budgetWarning,
    hasMore,
    isPaging,
    pending,
  } = useChatState();
  const [copied, setCopied] = useState(false);
  const [isEditingProfile, setIsEditingProfile] = useState(false);
  /** Owner tool: mutes, flagged messages and wrong-translation reports (FR-27, FR-45, FR-46). */
  const [isShowingInfo, setIsShowingInfo] = useState(false);
  const [isRotating, setIsRotating] = useState(false);
  /** The room code lives in the Invite panel, not in the header. */
  const [isInviting, setIsInviting] = useState(false);
  const roomId = room.id;
  const isOwner = room.ownerId === session.user.id;

  // Populates the room list without blocking the room itself.
  useEffect(() => {
    void loadRooms(session.token);
  }, [session.token, roomId]);

  /** The current room for connection-scoped handlers, which outlive a room change. */
  const roomIdRef = useRef(roomId);
  /** Highest `seq` already reported as read, so a re-render is not a socket event. */
  const lastReadSent = useRef(0);

  /**
   * Reports the newest message as seen (Phase 6.7). Only while the tab is visible: a
   * background tab has not shown anything, so it must not claim that it did.
   */
  const markRead = (): void => {
    if (document.visibilityState !== 'visible') return;
    const socket = getSocket();
    if (socket === null || !socket.connected) return;
    const current = getChatState();
    if (current.room === null || current.lastSeq <= lastReadSent.current) return;
    lastReadSent.current = current.lastSeq;
    const readRoomId = current.room.id;
    socket.emit('room:read', { roomId: readRoomId, upToSeq: current.lastSeq }, (response) => {
      if (!response.ok) return;
      setRead(session.user.id, response.data.upToSeq);
      // The badge in the room list must not wait for its next refresh (FR-36).
      clearUnread(readRoomId);
    });
  };

  /**
   * Queued sends go out in order once the socket is back (FR-34). Each keeps its
   * `clientId`, so a message that actually landed is a duplicate, never a second row.
   */
  const flushPending = (targetRoomId: string): void => {
    const socket = getSocket();
    if (socket === null) return;

    for (const queued of getPending()) {
      if (queued.roomId !== targetRoomId) continue;
      markSending(queued.clientId);
      socket.emit(
        'message:send',
        { clientId: queued.clientId, roomId: queued.roomId, text: queued.text },
        (response) => {
          dequeueSend(queued.clientId);
          if (response.ok) markSent(queued.clientId, response.data);
          else markFailed(queued.clientId);
        },
      );
    }
  };

  /**
   * The one join path: a cold start, a reconnect and a room switch all use it.
   * `sinceSeq` is the last seq we already hold, so a reconnect gets exactly what it missed
   * instead of replaying the room (FR-33).
   */
  const joinRoom = (targetRoomId: string): void => {
    const socket = getSocket();
    if (socket === null) return;

    const { lastSeq } = getChatState();
    socket.emit(
      'room:join',
      { roomId: targetRoomId, sinceSeq: lastSeq > 0 ? lastSeq : null },
      (response) => {
        // A late ack for a room we already left must not overwrite the room we are in.
        if (getChatState().room?.id !== targetRoomId) return;
        if (!response.ok) {
          // The socket is fine; this room is not. Say so without claiming to be offline.
          setError(response.error.message);
          return;
        }
        const { room: joinedRoom, members: joinedMembers, messages: history } = response.data;
        attachRoom(joinedRoom, joinedMembers, history);
        setPagination({
          hasMore: history.length >= INITIAL_HISTORY,
          nextBeforeSeq: history[0]?.seq ?? null,
        });
        flushPending(targetRoomId);
        markRead();
      },
    );
  };

  /**
   * Room subscription only. Switching rooms keeps the socket connected and moves its
   * Socket.IO membership: `room:leave` for the old room, `room:join` for the new one.
   * Re-handshaking here would flash "Connecting…" and churn presence for no reason (FR-07).
   *
   * Declared before the connection effect so its cleanup (the `room:leave` emit) runs
   * before that effect's cleanup closes the socket.
   */
  /** A new message while the reader is looking at the room counts as seen. */
  useEffect(() => {
    markRead();
  }, [messages.length]);

  useEffect(() => {
    roomIdRef.current = roomId;
    lastReadSent.current = 0;
    const socket = getSocket();
    // First mount: the connection effect below joins once the handshake completes.
    if (socket === null || !socket.connected) return;

    joinRoom(roomId);
    return () => {
      // Membership survives; only delivery for the old room stops.
      socket.emit('room:leave', { roomId }, () => undefined);
      clearTypers();
    };
  }, [roomId]);

  useEffect(() => {
    const socket = connectSocket(session.token);
    let heartbeat: number | null = null;

    const beat = (): void => {
      if (document.visibilityState !== 'visible') return;
      socket.emit('presence:heartbeat', { roomId: roomIdRef.current }, () => undefined);
    };

    const startHeartbeat = (): void => {
      if (heartbeat !== null) return;
      beat();
      heartbeat = window.setInterval(beat, HEARTBEAT_MS);
    };

    const stopHeartbeat = (): void => {
      if (heartbeat === null) return;
      window.clearInterval(heartbeat);
      heartbeat = null;
    };

    const onConnect = (): void => {
      setConnection('connecting');
      setError(null);
      joinRoom(roomIdRef.current);
      startHeartbeat();
    };

    const onDisconnect = (): void => {
      stopHeartbeat();
      clearTypers();
      // The browser's own signal is more honest than assuming a network retry.
      setConnection(navigator.onLine ? 'reconnecting' : 'offline');
    };

    const onMessage = (payload: { message: MessageDto }): void => addIncoming(payload.message);

    const onEdited = (payload: { message: MessageDto }): void => {
      if (payload.message.roomId !== roomIdRef.current) return;
      applyEdit(payload.message);
    };

    const onDeleted = (payload: { messageId: string; roomId: string }): void => {
      if (payload.roomId !== roomIdRef.current) return;
      removeMessage(payload.messageId);
    };

    const onTranslated = (payload: {
      messageId: string;
      translations: Record<string, TranslationDto>;
      failed?: Record<string, unknown>;
    }): void => {
      applyTranslations(payload.messageId, payload.translations);
      // A partial of a language that failed must not stay as if it were the whole text.
      applyFailedTranslations(payload.messageId, Object.keys(payload.failed ?? {}));
    };

    /** A long message is translated in sentences; each part arrives as it is ready (FR-48). */
    const onPartial = (payload: {
      messageId: string;
      roomId: string;
      targetLang: string;
      text: string;
    }): void => {
      if (payload.roomId === roomIdRef.current) {
        applyPartial(payload.messageId, payload.targetLang, payload.text);
      }
    };

    const onPresence = (payload: {
      roomId: string;
      members: { userId: string; displayName: string; language: string; online: boolean }[];
    }): void => {
      if (payload.roomId === roomIdRef.current) setPresence(payload.members);
    };

    const onTyping = (payload: {
      roomId: string;
      userId: string;
      displayName: string;
      isTyping: boolean;
    }): void => {
      if (payload.roomId !== roomIdRef.current) return;
      setTyper(payload);
    };

    const onRead = (payload: { roomId: string; userId: string; upToSeq: number }): void => {
      if (payload.roomId !== roomIdRef.current) return;
      setRead(payload.userId, payload.upToSeq);
    };

    const onUsageWarning = (payload: BudgetWarning): void => setBudgetWarning(payload);

    const onNotice = (payload: { code: string }): void => {
      // A deploy, not a network fault: reuse the reconnect banner so the copy is honest
      // and the socket reconnects on its own (NFR-11).
      if (payload.code === 'SERVER_RESTARTING') setConnection('reconnecting');
    };

    const onConnectError = (caught: unknown): void => {
      const code = readErrorCode(caught);
      if (code === 'AUTH_EXPIRED' || code === 'AUTH_INVALID' || code === 'AUTH_REQUIRED') {
        resetChat();
        setSession(null);
        return;
      }
      setConnection('reconnecting');
      setError(strings.banner.reconnecting);
    };

    const onVisibility = (): void => {
      if (document.visibilityState !== 'visible') return;
      beat();
      markRead();
    };

    const onBrowserOffline = (): void => setConnection('offline');
    // Online does not mean connected: the socket still has to re-handshake.
    const onBrowserOnline = (): void => setConnection('reconnecting');

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('message:new', onMessage);
    socket.on('message:edited', onEdited);
    socket.on('message:deleted', onDeleted);
    socket.on('message:translated', onTranslated);
    socket.on('message:partial', onPartial);
    socket.on('presence:update', onPresence);
    socket.on('typing:update', onTyping);
    socket.on('room:read', onRead);
    socket.on('usage:warning', onUsageWarning);
    socket.on('system:notice', onNotice);
    socket.on('connect_error', onConnectError);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('offline', onBrowserOffline);
    window.addEventListener('online', onBrowserOnline);
    if (socket.connected) onConnect();

    return () => {
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('message:new', onMessage);
      socket.off('message:edited', onEdited);
      socket.off('message:deleted', onDeleted);
      socket.off('message:translated', onTranslated);
      socket.off('message:partial', onPartial);
      socket.off('presence:update', onPresence);
      socket.off('typing:update', onTyping);
      socket.off('room:read', onRead);
      socket.off('usage:warning', onUsageWarning);
      socket.off('system:notice', onNotice);
      socket.off('connect_error', onConnectError);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('offline', onBrowserOffline);
      window.removeEventListener('online', onBrowserOnline);
      stopHeartbeat();
      clearTypers();
      disconnectSocket();
    };
  }, [session.token]);

  const retry = (message: ChatMessage): void => {
    const socket = getSocket();
    if (socket === null || !socket.connected) {
      setError(strings.errors.offlineRetry);
      return;
    }

    let isSettled = false;
    const timer = window.setTimeout(() => {
      if (isSettled) return;
      isSettled = true;
    }, ACK_TIMEOUT_MS);

    // Same clientId: the server returns the original row if the first attempt landed.
    socket.emit('message:send', { clientId: message.clientId, roomId, text: message.text }, (response) => {
      if (isSettled) return;
      isSettled = true;
      window.clearTimeout(timer);
      if (response.ok) markSent(message.clientId, response.data);
      else setError(response.error.message);
    });
  };

  const loadMore = async (): Promise<void> => {
    const current = getChatState();
    if (!current.hasMore || current.isPaging || current.nextBeforeSeq === null) return;

    setPaging(true);
    try {
      const page = await fetchMessages(session.token, roomId, current.nextBeforeSeq);
      const known = current.members;
      prependHistory(
        page.messages,
        (authorId) =>
          known.find((member) => member.userId === authorId)?.displayName ?? strings.common.someone,
        (authorId) =>
          known.find((member) => member.userId === authorId)?.language ?? 'und',
      );
      setPagination({ hasMore: page.hasMore, nextBeforeSeq: page.nextBeforeSeq });
    } catch (caught) {
      setPaging(false);
      setError(caught instanceof ApiError ? caught.message : strings.errors.loadOlder);
    }
  };

  /** One message in another language; the server translates, the client only merges. */
  const translate = (messageId: string, targetLang: string): void => {
    const socket = getSocket();
    if (socket === null || !socket.connected) return;

    socket.emit('message:translate', { messageId, targetLang }, (response) => {
      if (!response.ok) {
        setError(response.error.message);
        return;
      }
      const { text, status, provider } = response.data;
      applyTranslations(messageId, {
        [response.data.targetLang]: {
          text,
          status,
          ...(provider === undefined ? {} : { provider }),
        },
      });
    });
  };

  /** My own mute, from the member list the server sent (FR-46). */
  const isMuted = members.find((member) => member.userId === session.user.id)?.muted === true;

  /** A failure comes back as copy, so the bubble can show it in place (FR-45). */
  const report = async (messageId: string, reason: ReportReason): Promise<string | null> => {
    try {
      await reportMessage(session.token, roomId, messageId, reason);
      return null;
    } catch (caught) {
      return caught instanceof ApiError ? caught.message : strings.moderation.reportFailed;
    }
  };

  /** A reader says the translation they see is wrong (FR-27, Phase 6.6). */
  const flagTranslation = async (
    messageId: string,
    targetLang: string,
  ): Promise<string | null> => {
    try {
      await reportTranslation(session.token, roomId, messageId, targetLang);
      return null;
    } catch (caught) {
      return caught instanceof ApiError ? caught.message : strings.settings.wrongFailed;
    }
  };

  /** Edit history is read only when a reader asks for it (FR-43). */
  const loadEdits = (messageId: string): Promise<MessageEditDto[]> =>
    fetchMessageEdits(session.token, roomId, messageId).then((page) => page.edits);

  const copyCode = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(room.code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can be denied; the code stays visible for manual copying.
      setCopied(false);
    }
  };

  const rotate = async (): Promise<void> => {
    setIsRotating(true);
    setError(null);
    try {
      setRoomCode(await rotateRoomCode(session.token, roomId));
      setCopied(false);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : strings.errors.newCode);
    } finally {
      setIsRotating(false);
    }
  };

  const leave = async (): Promise<void> => {
    try {
      // Membership is what stops events; a failed call must not trap the user in the room.
      await leaveRoom(session.token, roomId);
    } catch {
      // Leaving locally is still correct: the socket disconnects, so nothing arrives.
    }
    // Leave only this room: the session and the other rooms stay (FR-08).
    forgetRoom(roomId);
    resetChat();
  };

  /** Author-only edit (6.4). Returns an error message to show inside the bubble. */
  const editOwn = (message: ChatMessage, text: string): Promise<string | null> => {
    const socket = getSocket();
    if (socket === null || !socket.connected || message.id === null) {
      return Promise.resolve(strings.errors.editOffline);
    }
    return new Promise<string | null>((resolve) => {
      socket.emit('message:edit', { roomId, messageId: message.id, text }, (response) => {
        if (!response.ok) {
          resolve(response.error.message);
          return;
        }
        applyEdit(response.data.message);
        resolve(null);
      });
    });
  };

  /** Author-only delete (6.4). The room broadcast does the removal for other tabs. */
  const removeOwn = (message: ChatMessage): void => {
    const socket = getSocket();
    if (socket === null || !socket.connected || message.id === null) {
      setError(strings.errors.deleteOffline);
      return;
    }
    socket.emit(
      'message:delete',
      { roomId, messageId: message.id },
      (response) => {
        if (!response.ok) {
          setError(response.error.message);
          return;
        }
        removeMessage(response.data.messageId);
      },
    );
  };

  const profileSaved = (user: UserDto): void => {
    setSession({ token: session.token, user });
  };

  /** Secondary room actions live behind the ⋯ menu so the header stays one row. */
  const roomMenuGroups: readonly (readonly RoomMenuItem[])[] = [
    [
      {
        label: strings.header.invite,
        onSelect: () => setIsInviting((current) => !current),
      },
      ...(isOwner
        ? [
            {
              label: strings.information.open,
              onSelect: () => setIsShowingInfo((current) => !current),
            },
          ]
        : []),
    ],
    [{ label: strings.header.leave, onSelect: () => void leave(), danger: true }],
  ];

  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-white text-ink dark:bg-neutral-950 dark:text-neutral-100">
      <header className="z-10 border-b border-neutral-200 bg-white px-3 py-3 sm:px-4 dark:border-neutral-800 dark:bg-neutral-950">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-x-2 gap-y-2 sm:gap-x-3">
          <button
            type="button"
            onClick={onOpenSidebar}
            aria-label={strings.rooms.toggle}
            title={strings.rooms.toggle}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-neutral-200 text-base leading-none text-neutral-600 hover:bg-neutral-50 md:hidden dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
          >
            <span aria-hidden="true">☰</span>
          </button>

          {/* Connection dot: one glance tells you whether you are live. */}
          <span
            aria-hidden="true"
            title={
              connection === 'online' ? strings.header.connected : strings.header.notConnectedTitle
            }
            className={[
              'hidden h-2 w-2 shrink-0 rounded-full sm:block',
              connection === 'online' ? 'bg-emerald-600' : 'bg-amber-500',
            ].join(' ')}
          />

          <RoomAvatar roomId={roomId} size={32} />

          <div className="min-w-0 flex-1 basis-32">
            <h1 className="truncate text-[15px] font-semibold tracking-tight">{room.name}</h1>
            <div className="mt-1.5">
              <PresenceBar presence={presence} typers={typers} currentUserId={session.user.id} />
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <span className="hidden sm:inline-flex">
              <UiLanguageSelect />
            </span>

            <button
              type="button"
              onClick={() => setIsEditingProfile((current) => !current)}
              aria-expanded={isEditingProfile}
              className="flex items-center gap-1.5 rounded-md border border-neutral-200 px-2 py-1 text-xs font-medium text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
            >
              <span className="max-w-16 truncate sm:max-w-24">{session.user.displayName}</span>
            </button>

            <RoomMenu groups={roomMenuGroups} />
          </div>
        </div>

        {isInviting && (
          <div className="mx-auto mt-3 max-w-3xl rounded-lg border border-neutral-200 bg-neutral-50 p-3 dark:border-neutral-800 dark:bg-neutral-900">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="text-[11px] font-medium uppercase tracking-[0.08em] text-neutral-500">
                {strings.join.roomCode}
              </span>
              <span className="font-mono text-sm tracking-[0.14em]">{room.code}</span>
              <button
                type="button"
                onClick={() => void copyCode()}
                aria-label={strings.header.copyCode}
                className="rounded-md border border-neutral-300 px-2 py-1 text-xs font-medium hover:bg-neutral-100 dark:border-neutral-700 dark:hover:bg-neutral-800"
              >
                {copied ? strings.header.copied : strings.header.copy}
              </button>
              {isOwner && (
                <button
                  type="button"
                  onClick={() => void rotate()}
                  disabled={isRotating}
                  className="rounded-md border border-neutral-300 px-2 py-1 text-xs font-medium hover:bg-neutral-100 disabled:opacity-40 dark:border-neutral-700 dark:hover:bg-neutral-800"
                >
                  {isRotating ? strings.header.newCodeBusy : strings.header.newCode}
                </button>
              )}
              <button
                type="button"
                onClick={() => setIsInviting(false)}
                className="ms-auto text-xs text-neutral-500 underline underline-offset-2 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100"
              >
                {strings.common.dismiss}
              </button>
            </div>
          </div>
        )}

        {isEditingProfile && (
          <div className="mx-auto max-w-3xl">
            <ProfileEditor
              token={session.token}
              user={session.user}
              onSaved={profileSaved}
              onClose={() => setIsEditingProfile(false)}
            />
          </div>
        )}

        {isShowingInfo && isOwner && (
          <div className="mx-auto max-w-3xl">
            <InformationPanel
              token={session.token}
              roomId={roomId}
              currentUserId={session.user.id}
              onClose={() => setIsShowingInfo(false)}
              onMemberMuted={setMemberMuted}
            />
          </div>
        )}

      </header>

      {connection !== 'online' && (
        <div
          role="status"
          className={[
            'px-4 py-1.5 text-center text-xs',
            connection === 'offline'
              ? 'bg-neutral-100 text-neutral-700 dark:bg-neutral-900 dark:text-neutral-300'
              : 'bg-amber-50 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200',
          ].join(' ')}
        >
          {connection === 'offline'
            ? strings.banner.offline
            : connection === 'reconnecting'
              ? strings.banner.reconnecting
              : strings.banner.connecting}
          {/* Queued sends are the reason the composer stayed usable, so say how many. */}
          {pending.length > 0
            ? ` ${fill(strings.banner.queued, { count: pending.length })}`
            : ''}
        </div>
      )}

      {budgetWarning !== null && (
        <div className="flex items-center justify-between gap-3 bg-neutral-100 px-4 py-1.5 text-xs text-neutral-700 dark:bg-neutral-900 dark:text-neutral-300">
          <span>
            {fill(
              budgetWarning.scope === 'global'
                ? strings.banner.budgetGlobal
                : strings.banner.budgetUser,
              { date: new Date(budgetWarning.resetsAt).toLocaleDateString() },
            )}
          </span>
          <button
            type="button"
            onClick={() => setBudgetWarning(null)}
            className="font-medium underline underline-offset-2"
          >
            {strings.common.dismiss}
          </button>
        </div>
      )}

      {error !== null && (
        <div className="flex items-center justify-between gap-3 bg-red-50 px-4 py-1.5 text-xs text-red-800 dark:bg-red-950/40 dark:text-red-200">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="font-medium underline">
            {strings.common.dismiss}
          </button>
        </div>
      )}

      <MessageList
        messages={messages}
        reads={reads}
        currentUserId={session.user.id}
        readerLanguage={session.user.language}
        emptyLanguageName={
          getLanguage(session.user.language)?.nativeName ?? strings.common.yourLanguage
        }
        hasMore={hasMore}
        isPaging={isPaging}
        onRetry={retry}
        onLoadMore={() => void loadMore()}
        onTranslate={translate}
        onDelete={removeOwn}
        onEdit={editOwn}
        onLoadEdits={loadEdits}
        onReport={report}
        onTranslationWrong={flagTranslation}
      />

      <Composer roomId={roomId} user={session.user} isMuted={isMuted} />

      <p className="border-t border-neutral-200 bg-white px-4 py-1.5 text-center text-[10px] text-neutral-400 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-500">
        {strings.app.footer}
      </p>
    </div>
  );
}
