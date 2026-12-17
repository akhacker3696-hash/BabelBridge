/**
 * S1 → S2. Both pieces of state live in stores, not in this component, so a reconnect
 * or a route-less reload cannot leave them disagreeing.
 */

import { getLanguage } from '@babelbridge/shared';
import { useEffect } from 'react';
import { ChatRoom } from './components/ChatRoom';
import { JoinScreen } from './components/JoinScreen';
import { useUiLanguage } from './i18n';
import { useChatState } from './lib/chat-store';
import { useSession } from './lib/session';

export function App(): JSX.Element {
  const session = useSession();
  const room = useChatState().room;
  const language = useUiLanguage();

  // Screen readers and the browser pick pronunciation and fonts from this. `dir` follows
  // the interface language, so an Arabic interface reads right-to-left (6.11). Message
  // bubbles keep `dir="auto"` and are not affected.
  useEffect(() => {
    document.documentElement.lang = language;
    document.documentElement.dir = getLanguage(language)?.dir ?? 'ltr';
  }, [language]);

  if (session === null || room === null) return <JoinScreen />;

  return <ChatRoom session={session} room={room} />;
}
