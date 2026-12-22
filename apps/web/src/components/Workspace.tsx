/**
 * Signed-in shell: the room list on the left, the open room (or the create/join pane)
 * on the right. Switching rooms keeps the membership in both and re-joins the socket
 * through the room effect in `ChatRoom`.
 *
 * On a phone the room list is a drawer that covers the pane until a room is picked
 * (docs/12 §3.1); from `md` up it is a fixed column beside the room.
 */

import { useEffect, useRef, useState } from 'react';
import { useStrings } from '../i18n';
import { ApiError, fetchRoom, signOut } from '../lib/api';
import { initRoom, resetChat, setConnection, useChatState } from '../lib/chat-store';
import { clearRooms } from '../lib/rooms';
import { getSocket } from '../lib/socket';
import { setSession, type Session } from '../lib/session';
import { ChatRoom } from './ChatRoom';
import { Sidebar } from './Sidebar';
import { StartChat } from './StartChat';

type Props = {
  readonly session: Session;
};

export function Workspace({ session }: Props): JSX.Element {
  const strings = useStrings();
  const room = useChatState().room;
  const [isStartingNew, setIsStartingNew] = useState(false);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const roomId = room?.id ?? null;
  /** Guards against a slow response for an earlier click overwriting a later one. */
  const selectSeq = useRef(0);

  // Opening a room from the list replaces the store; the socket's room effect follows.
  useEffect(() => {
    if (roomId !== null) setIsStartingNew(false);
  }, [roomId]);

  // Esc closes the drawer, like every other layer in the app (docs/12 §3.4).
  useEffect(() => {
    if (!isSidebarOpen) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setIsSidebarOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isSidebarOpen]);

  /** Revokes every session of this account (or the guest token), then clears local state. */
  const endAccount = async (): Promise<void> => {
    try {
      await signOut(session.token);
    } catch {
      // A failed call must not trap the user in the app; the token dies on expiry.
    }
    resetChat();
    setSession(null);
    clearRooms();
  };

  const selectRoom = async (nextRoomId: string): Promise<void> => {
    if (nextRoomId === roomId) {
      setIsStartingNew(false);
      return;
    }
    setError(null);
    const seq = ++selectSeq.current;
    try {
      const membership = await fetchRoom(session.token, nextRoomId);
      if (seq !== selectSeq.current) return;
      initRoom(membership.room, membership.members);
      // The socket never dropped, so a switch must not show "Connecting…".
      if (getSocket()?.connected === true) setConnection('online');
    } catch (caught) {
      if (seq !== selectSeq.current) return;
      setError(caught instanceof ApiError ? caught.message : strings.errors.openRoom);
    }
  };

  return (
    <div className="flex h-screen h-dvh w-full overflow-hidden bg-white text-ink dark:bg-neutral-950 dark:text-neutral-100">
      <Sidebar
        session={session}
        currentRoomId={roomId}
        isStartingNew={isStartingNew}
        isOpen={isSidebarOpen}
        onClose={() => setIsSidebarOpen(false)}
        onSelect={(id) => {
          setIsSidebarOpen(false);
          void selectRoom(id);
        }}
        onNewChat={() => {
          setError(null);
          setIsStartingNew(true);
          setIsSidebarOpen(false);
        }}
      />

      {isSidebarOpen && (
        <button
          type="button"
          aria-label={strings.common.dismiss}
          onClick={() => setIsSidebarOpen(false)}
          className="fixed inset-0 z-20 cursor-default bg-black/30 md:hidden"
        />
      )}

      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        {error !== null && (
          <div className="flex items-center justify-between gap-3 bg-red-50 px-4 py-1.5 text-xs text-red-800 dark:bg-red-950/40 dark:text-red-200">
            <span>{error}</span>
            <button type="button" onClick={() => setError(null)} className="font-medium underline">
              {strings.common.dismiss}
            </button>
          </div>
        )}

        {room !== null && !isStartingNew ? (
          <ChatRoom
            session={session}
            room={room}
            onOpenSidebar={() => setIsSidebarOpen(true)}
          />
        ) : (
          <StartChat
            session={session}
            onOpenSidebar={() => setIsSidebarOpen(true)}
            onSignOut={() => void endAccount()}
            onEntered={() => setIsStartingNew(false)}
          />
        )}
      </main>
    </div>
  );
}
