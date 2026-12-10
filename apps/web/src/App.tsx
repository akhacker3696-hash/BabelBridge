/**
 * S1 → S2. Both pieces of state live in stores, not in this component, so a reconnect
 * or a route-less reload cannot leave them disagreeing.
 */

import { ChatRoom } from './components/ChatRoom';
import { JoinScreen } from './components/JoinScreen';
import { useChatState } from './lib/chat-store';
import { useSession } from './lib/session';

export function App(): JSX.Element {
  const session = useSession();
  const room = useChatState().room;

  if (session === null || room === null) return <JoinScreen />;

  return <ChatRoom session={session} room={room} />;
}
