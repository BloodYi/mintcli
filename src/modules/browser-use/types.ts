export type BrowserUseActivityEntry = {
  id: string;
  at: string;
  actor: 'agent' | 'user';
  action: string;
  detail?: string | null;
  url?: string | null;
  ok?: boolean;
};

export type BrowserUseTabInfo = {
  index: number;
  url: string;
  title: string;
  active: boolean;
};

export type BrowserUseSession = {
  id: string;
  chatSessionId?: string | null;
  status: 'ready' | 'stopped' | 'unavailable';
  url: string | null;
  title: string | null;
  screenshotDataUrl: string | null;
  createdAt: string;
  updatedAt: string;
  lastAction: string | null;
  busyAction?: string | null;
  message: string | null;
  createdBy: 'agent' | 'user';
  profileName: string | null;
  viewport: {
    width: number;
    height: number;
  } | null;
  controlMode?: 'agent' | 'user';
  cursor: {
    x: number;
    y: number;
    actor: 'agent' | 'user';
  } | null;
  tabs?: BrowserUseTabInfo[];
  activityLog?: BrowserUseActivityEntry[];
};

export type BrowserUseWsEvent = {
  kind: 'browser_use_session_updated';
  eventType?: 'created' | 'busy' | 'updated' | 'control' | 'stopped' | 'deleted';
  browserSessionId?: string;
  chatSessionId?: string | null;
  status?: string;
  url?: string | null;
  title?: string | null;
  lastAction?: string | null;
  busyAction?: string | null;
  controlMode?: 'agent' | 'user';
  updatedAt?: string;
  latestActivity?: BrowserUseActivityEntry | null;
  sessionCount?: number;
  timestamp?: string;
};

export type BrowserInteractPayload = {
  action:
    | 'click'
    | 'dblclick'
    | 'type'
    | 'press'
    | 'scroll'
    | 'navigate'
    | 'back'
    | 'forward'
    | 'reload'
    | 'select_tab'
    | 'new_tab'
    | 'close_tab';
  normX?: number;
  normY?: number;
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  deltaY?: number;
  url?: string;
  tabIndex?: number;
};

export type ChatBrowserWidgetMode = 'hidden' | 'pill' | 'compact' | 'expanded';
