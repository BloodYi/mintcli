import { createContext, useContext } from 'react';

export type ChatBrowserContextValue = {
  openBrowserBox?: (browserSessionId?: string | null, expanded?: boolean) => void;
  activeBrowserSessionId: string | null;
};

export const ChatBrowserContext = createContext<ChatBrowserContextValue>({
  activeBrowserSessionId: null,
});

export function useChatBrowserContext(): ChatBrowserContextValue {
  return useContext(ChatBrowserContext);
}
