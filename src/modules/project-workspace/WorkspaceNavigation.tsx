import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { Folder, ListChecks, MessagesSquare, UserRound, X } from 'lucide-react';

import { OPEN_WORKSPACE_CENTER_EVENT } from '@/shared/constants';
import { readUiAppearance } from '@/shared/hooks/useUiAppearance';
import { subscribeToUserPreferences } from '@/shared/userSettings';
import type { AppTab, ProjectSession } from '@/shared/types';
import { getSessionTitle } from '@/shared/utils';

function navigationOptions() {
  const { mobileNav, taskHome, sessionTabs } = readUiAppearance();
  return Number(mobileNav) + 2 * Number(taskHome) + 4 * Number(sessionTabs);
}

function showTasks() {
  window.dispatchEvent(new Event(OPEN_WORKSPACE_CENTER_EVENT));
}

/** WorkspaceMain offers opt-in shortcuts without mounting additional chat instances. */
export default function WorkspaceNavigation({ mobile, tab, session, showChat, files, account, menu }: {
  mobile: boolean; tab: AppTab; session: ProjectSession | null; showChat: () => void;
  files: () => void; account: () => void; menu: () => void;
}) {
  const flags = useSyncExternalStore(subscribeToUserPreferences, navigationOptions);
  // Only an explicit visit to the root should open the task overview once.
  const visited = useRef(false);
  useEffect(() => {
    if (visited.current) return;
    visited.current = true;
    if (mobile && (flags & 2) && !session && tab === 'chat' && window.location.pathname === '/' && !window.location.search) {
      showTasks();
    }
  }, [flags, mobile, session, tab]);

  if (!mobile) return flags & 4 ? <SessionTabs session={session} showChat={showChat} /> : null;
  if (!(flags & 1)) return null;
  return (
    <nav aria-label="手机底部导航" className="mobile-workspace-nav order-last grid shrink-0 grid-cols-4 border-t bg-background pb-[env(safe-area-inset-bottom)]">
      {([
        ['会话', MessagesSquare, tab === 'chat' ? menu : showChat],
        ['任务', ListChecks, showTasks], ['文件', Folder, files], ['账号', UserRound, account],
      ] as const).map(([label, Icon, onClick]) => (
        <button key={label} type="button" className="flex items-center justify-center gap-1 py-3 text-xs hover:bg-accent"
          onClick={onClick}><Icon size={16} />{label}</button>
      ))}
    </nav>
  );
}

function SessionTabs({ session, showChat }: { session: ProjectSession | null; showChat: () => void }) {
  const navigate = useNavigate();
  const id = session?.id;
  const title = session ? getSessionTitle(session) : '';
  // Retain labels only, scoped to this project and discarded on unmount.
  const [tabs, setTabs] = useState<Array<{id: string; title: string}>>([]);
  useEffect(() => {
    if (!id) return;
    setTabs((old) => old.some((item) => item.id === id)
      ? old.map((item) => item.id === id ? { id, title } : item)
      : [...old.slice(-7), { id, title }]);
  }, [id, title]);
  if (!tabs.length) return null;
  return (
    <nav aria-label="会话标签" className="flex shrink-0 gap-1 overflow-x-auto border-b bg-background/90 px-2">
      {tabs.map((item) => (
        <div key={item.id} className={'flex shrink-0 items-center rounded-t-lg text-xs ' + (id === item.id ? 'bg-primary/10 text-primary' : '')}>
          <button type="button" title={item.title} className="max-w-48 truncate px-3 py-2" onClick={() => {
            showChat();
            if (id !== item.id) navigate('/session/' + encodeURIComponent(item.id));
          }}>{item.title}</button>
          <button type="button" aria-label={'移除标签 ' + item.title} className="p-2 hover:bg-muted"
            onClick={() => setTabs((old) => old.filter((entry) => entry.id !== item.id))}><X size={12} /></button>
        </div>
      ))}
    </nav>
  );
}
