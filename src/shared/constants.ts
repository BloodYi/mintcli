import {
  Bell,
  Bot,
  GitBranch,
  Info,
  KeyRound,
  ListChecks,
  MonitorPlay,
  Palette,
  Plug,
  Mic,
  Sparkles,
} from 'lucide-react';
import type { ComponentType } from 'react';

import type { AppearancePage, FileStatusCode, LLMProvider, McpProvider, McpScope, McpTransport, SettingsMainTab, ThemeSkin, UiTextTone } from '@/shared/types';
import type { UserPreferenceKey } from '@/shared/userSettings';

/** The four buckets the git changes view sorts working-tree files into. */
type GitStatusFileGroup = 'modified' | 'added' | 'deleted' | 'untracked';

//----------------- DEVICE LAYOUT ------------

/** Keep the workspace, sidebar rows and composer in touch layout on wide landscape phones. */
export const SHORT_TOUCH_SCREEN_QUERY = '(max-height: 499px) and (pointer: coarse)';

// ---------------------------

//----------------- APPEARANCE SKINS ------------

/** Installed skins, with upstream appearance modes and their settings translation keys. */
export const THEME_SKINS = [
  { id: 'bella', appearance: 'system', label: 'bella', animated: true },
  { id: 'bellaSunset', appearance: 'system', label: 'bellaSunset', animated: true },
  { id: 'aris', appearance: 'system', label: 'aris', animated: true },
  { id: 'mygo', appearance: 'system', label: 'mygo', animated: true },
  { id: 'gbc', appearance: 'system', label: 'gbc', animated: true },
  { id: 'mujica', appearance: 'system', label: 'mujica', animated: true },
  { id: 'oregairu', appearance: 'system', label: 'oregairu', animated: true },
  { id: 'agy-google', appearance: 'system', label: 'agyGoogle' },
  { id: 'agy-claude', appearance: 'system', label: 'agyClaude' },
  { id: 'agy-nebula', appearance: 'system', label: 'agyNebula' },
  { id: 'agy-everforest', appearance: 'system', label: 'agyEverforest' },
  { id: 'agy-kanagawa', appearance: 'system', label: 'agyKanagawa' },
  { id: 'agy-bauhaus', appearance: 'system', label: 'agyBauhaus' },
] as const satisfies readonly { id: ThemeSkin; appearance: 'light' | 'dark' | 'system'; label: string; animated?: boolean }[];

// ---------------------------

//----------------- BRANDING ------------

/**
 * Font stack used to render the mintcli wordmark consistently wherever the brand name
 * appears as text. Apply it inline so the wordmark does not inherit a themed font.
 */
export const MINTCLI_WORDMARK_FONT_FAMILY =
  'ui-sans-serif, system-ui, sans-serif, Apple Color Emoji, Segoe UI Emoji, Segoe UI Symbol, Noto Color Emoji';

// ---------------------------

//----------------- APPLICATION VERSION ------------

/**
 * Version of the installed client, baked into the bundle at build time. Compare it with the
 * published one to find an update. Empty outside a Vite build (for example under the `tsx`
 * test runner), where no build-time value is injected.
 */
export const APP_VERSION: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '';
/** Oldest server version this client works with. `/health` reporting an older one means it was not restarted. */
export const APP_SERVER_VERSION: string = typeof __APP_SERVER_VERSION__ === 'string' ? __APP_SERVER_VERSION__ : '';

// ---------------------------

//----------------- SETTINGS NAVIGATION ------------

/** Shape of one entry in `SETTINGS_MAIN_TABS`; only that constant needs it. */
type SettingsMainTabMeta = {
  id: SettingsMainTab;
  label: string;
  keywords: string;
  icon: ComponentType<{ className?: string }>;
};

/**
 * The ordered list of top-level settings tabs. The settings sidebar renders it directly and
 * the command palette turns each entry into an "open settings" command, so both stay in sync.
 */
export const SETTINGS_MAIN_TABS: SettingsMainTabMeta[] = [
  { id: 'appearance', label: 'Appearance', keywords: 'appearance ui theme dark light language layout density font color motion scale width sidebar quota drawer minimap 外观 布局 字号 字体 颜色 主题 渐变 动效 壁纸', icon: Palette },
  { id: 'voice', label: 'Voice', keywords: 'voice audio speech microphone 语音 麦克风 朗读', icon: Mic },
  { id: 'agents', label: 'Agents', keywords: 'agents subagents claude code codex cursor antigravity opencode 引擎 账号 模型 权限', icon: Bot },
  { id: 'skills', label: 'Skills', keywords: 'skills skill rea claude codex cursor antigravity opencode 技能 能力 逆向 扩展', icon: Sparkles },
  { id: 'api', label: 'API Tokens', keywords: 'api tokens auth keys 密钥 令牌', icon: KeyRound },
  { id: 'git', label: 'Git', keywords: 'git github commits 分支 工作树', icon: GitBranch },
  { id: 'browser', label: 'Browser', keywords: 'browser playwright chromium automation 浏览器 预览', icon: MonitorPlay },
  { id: 'tasks', label: 'Tasks', keywords: 'tasks taskmaster 任务', icon: ListChecks },
  { id: 'plugins', label: 'Plugins', keywords: 'plugins extensions integrations 扩展 插件', icon: Plug },
  { id: 'notifications', label: 'Notifications', keywords: 'notifications alerts push 通知 提醒 推送', icon: Bell },
  { id: 'about', label: 'About', keywords: 'about version info mintcli 版本 许可', icon: Info },
];

/** Ordered pages and search terms used to open the corresponding appearance controls directly. */
export const APPEARANCE_PAGES: readonly { id: AppearancePage; keywords: string }[] = [
  { id: 'theme', keywords: 'theme light dark wallpaper reading mode bubbles radius 主题 壁纸 皮肤 背景 阅读模式 极简 气泡 圆角 明暗' },
  { id: 'text', keywords: 'font size weight color colour typography scale density 字体 文字 字号 字色 加粗 颜色 配色 色相 间距 密度' },
  { id: 'motion', keywords: 'motion gradient slide animation companion 动效 渐变 划入 滑入 过渡 动画 搭子' },
  { id: 'layout', keywords: 'ui layout width sidebar quota drawer minimap mobile toolbar tabs 布局 宽度 侧栏 侧边栏 额度 抽屉 时间线 手机 导航 工具栏 标签 任务首页' },
  { id: 'preferences', keywords: 'language editor sort suggestions next thread 习惯 语言 编辑器 换行 字号 项目 排序 展开 提示 建议 跳转' },
];

/** Light/dark HSL channels for main and secondary text on the installed theme surfaces. */
export const UI_TEXT_PALETTES: Record<Exclude<UiTextTone, 'theme' | 'custom'>, { light: [string, string]; dark: [string, string] }> = {
  contrast: { light: ['30.0 20.0% 3.9%', '30.0 8.2% 23.9%'], dark: ['0.0 0.0% 98.0%', '0.0 0.0% 82.0%'] },
  soft: { light: ['220.0 9.8% 23.9%', '222.9 8.0% 34.1%'], dark: ['217.5 7.8% 80.0%', '218.2 7.2% 70.0%'] },
  warm: { light: ['23.2 35.6% 17.1%', '26.7 17.6% 30.0%'], dark: ['34.8 43.7% 86.1%', '33.6 17.5% 72.0%'] },
  blue: { light: ['215.7 42.5% 17.1%', '215.6 20.3% 31.0%'], dark: ['211.0 47.5% 88.0%', '211.0 21.8% 73.9%'] },
  green: { light: ['156.9 36.1% 14.1%', '159.0 14.1% 27.8%'], dark: ['140.0 25.9% 84.1%', '140.0 12.2% 71.0%'] },
  plum: { light: ['316.2 28.3% 18.0%', '315.8 11.7% 32.0%'], dark: ['315.8 33.3% 88.8%', '315.8 14.3% 73.9%'] },
};

// ---------------------------

//----------------- CHAT REASONING EFFORT ------------

/**
 * Sentinel effort value meaning "use whatever the model defaults to". The composer's model
 * menu renders it as the first choice and the provider state treats it as "no explicit effort".
 */
export const DEFAULT_EFFORT_VALUE = 'default';

// ---------------------------

//----------------- FILE UPLOAD LIMITS ------------

/** Largest single file the upload endpoint accepts, in megabytes. Source of truth for the two derived limits below. */
export const MAX_FILE_UPLOAD_SIZE_MB = 200;

/** `MAX_FILE_UPLOAD_SIZE_MB` in bytes, for comparing against `File.size` before uploading. */
export const MAX_FILE_UPLOAD_SIZE_BYTES = MAX_FILE_UPLOAD_SIZE_MB * 1024 * 1024;

/** Human-readable form of the size limit, shown in the file tree header and in upload errors. */
export const MAX_FILE_UPLOAD_SIZE_LABEL = `${MAX_FILE_UPLOAD_SIZE_MB}MB`;

// ---------------------------

//----------------- GIT CHANGE GROUPS ------------

/** Shape of one entry in `FILE_STATUS_GROUPS`; only that constant needs it. */
type GitStatusGroupEntry = {
  key: GitStatusFileGroup;
  status: FileStatusCode;
};

/**
 * The order in which the git changes view groups files, and the status code each group holds.
 * Both the change list and the status-grouping helper iterate it so the two stay aligned.
 */
export const FILE_STATUS_GROUPS: GitStatusGroupEntry[] = [
  { key: 'modified', status: 'M' },
  { key: 'added', status: 'A' },
  { key: 'deleted', status: 'D' },
  { key: 'untracked', status: 'U' },
];

// ---------------------------

//----------------- MCP SERVER CAPABILITIES ------------

/** Display name for each provider that can host MCP servers, used in headings and buttons. */
export const MCP_PROVIDER_NAMES: Record<McpProvider, string> = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  opencode: 'OpenCode',
};

/** Scopes each provider can install an MCP server into; drives the scope selector and validation. */
export const MCP_SUPPORTED_SCOPES: Record<McpProvider, McpScope[]> = {
  claude: ['user', 'project', 'local'],
  cursor: ['user', 'project'],
  codex: ['user', 'project'],
  opencode: ['user', 'project'],
};

/** Transports each provider can talk to an MCP server over; drives the transport selector and validation. */
export const MCP_SUPPORTED_TRANSPORTS: Record<McpProvider, McpTransport[]> = {
  claude: ['stdio', 'http', 'sse'],
  cursor: ['stdio', 'http'],
  codex: ['stdio', 'http'],
  opencode: ['stdio', 'http'],
};

/** Transports offered when configuring a global (provider-agnostic) MCP server. */
export const MCP_GLOBAL_SUPPORTED_TRANSPORTS: McpTransport[] = ['stdio', 'http'];

/** Whether a provider honours an MCP server's working-directory setting; the form hides the field when it does not. */
export const MCP_SUPPORTS_WORKING_DIRECTORY: Record<McpProvider, boolean> = {
  claude: false,
  cursor: false,
  codex: true,
  opencode: false,
};

// ---------------------------

//----------------- QUICK SETTINGS PANEL ROWS ------------

/**
 * Class list for one row in the quick settings panel. Shared so plain rows and the clickable
 * toggle row (which appends `cursor-pointer`) stay visually identical.
 */
export const SETTING_ROW_CLASS =
  'flex items-center justify-between p-3 rounded-lg bg-muted/60 hover:bg-accent transition-colors border border-transparent hover:border-border';

// ---------------------------

//----------------- TERMINAL TIMING ------------

/**
 * Delay before the terminal is measured and fitted after it is attached. Gives the browser one
 * layout pass so the initial fit and the resize message sent to the backend use real dimensions.
 */
export const TERMINAL_INIT_DELAY_MS = 100;

// ---------------------------

//----------------- CODE EDITOR DISPLAY SETTINGS ------------

/**
 * The four localStorage keys the code-editor display settings used to live
 * under, kept only so `userSettings` can migrate an existing install onto the
 * stored `codeEditorSettings` preference. Nothing writes them any more.
 */
export const CODE_EDITOR_STORAGE_KEYS = {
  wordWrap: 'codeEditorWordWrap',
  showMinimap: 'codeEditorShowMinimap',
  lineNumbers: 'codeEditorLineNumbers',
  fontSize: 'codeEditorFontSize',
} as const;

/**
 * Values applied when a code-editor setting has never been written. These are
 * the editor's own historical defaults; the settings dialog used to carry its
 * own copy with a different fontSize, so merely opening it rewrote the user's
 * editor font.
 */
export const CODE_EDITOR_DEFAULTS = {
  wordWrap: false,
  showMinimap: true,
  lineNumbers: true,
  fontSize: '12',
} as const;


// ---------------------------

//----------------- PROVIDER TOOL SETTINGS STORAGE ------------

/**
 * Per-provider preference key holding that provider's tool-permission
 * settings, sent with every `chat.send`.
 *
 * `opencode` intentionally maps to its own key even though no settings UI
 * writes it yet: without the entry the lookup would fall through to Claude's
 * key and OpenCode sessions would silently inherit Claude's `skipPermissions`.
 */
export const PROVIDER_PERMISSION_PREFERENCE_KEYS: Record<LLMProvider, UserPreferenceKey> = {
  antigravity: 'antigravityPermissions',
  claude: 'claudePermissions',
  cursor: 'cursorPermissions',
  codex: 'codexPermissions',
  opencode: 'opencodePermissions',
};

// ---------------------------

//----------------- CHAT HISTORY PAGING ------------

/**
 * Messages in one page of a session's history. The first page has to be asked
 * for with this size everywhere: startup.ts requests it before the chat mounts.
 */
export const SESSION_MESSAGES_PAGE_SIZE = 20;

// ---------------------------

//----------------- CROSS-MODULE WINDOW EVENTS ------------

/** A suspended page or restored network needs fresh chat history transports. */
export const CHAT_TRANSPORT_RESUMED = 'mintcli:chat-transport-resumed';

/**
 * Window event that asks the chat's account switcher to open the account manager.
 * Dispatched by settings (which also closes itself on it) so account actions live in one place.
 */
export const OPEN_ACCOUNT_MANAGER_EVENT = 'mintcli:open-account-manager';

/**
 * Window event that opens the task center. The workspace header, which holds it, listens;
 * the mobile workspace sheet dispatches it.
 */
export const OPEN_WORKSPACE_CENTER_EVENT = 'mintcli:open-workspace-center';

/** Window event that opens the Dot assistant drawer. The workspace header listens; the mobile workspace sheet dispatches it. */
export const OPEN_DOT_ASSISTANT_EVENT = 'mintcli:open-dot-assistant';

/** Window event that opens the host resources panel. The workspace header listens; the sidebar's pressure warning dispatches it. */
export const OPEN_HOST_RESOURCES_EVENT = 'mintcli:open-host-resources';

/**
 * Matches what lies above the page and closes on Escape by itself: open menus, modal dialogs and
 * layers marked `data-escape-layer`. The chat (stop the turn) and the code editor (close the file)
 * leave an Escape alone while one of these is open.
 */
export const ESCAPE_LAYER_SELECTOR = '[data-escape-layer], [aria-modal="true"], [role="menu"]';

// ---------------------------

//----------------- PROJECT FILE LISTS ------------

/** File search and name pickers use this response header to distinguish a complete listing from a limited result. */
export const FILE_TREE_TRUNCATION_HEADER = 'X-File-Tree-Truncated';

/** WorkspaceMain handles these navigation events from the tools menu, mobile sheet and command palette. */
export const GIT_NAVIGATION = [
  { view: 'turns', event: 'mintcli:review-turns', label: '逐轮审查', keywords: 'git diff review turns' },
  { view: 'worktrees', event: 'mintcli:manage-worktrees', label: '管理工作树', keywords: 'git worktrees' },
  { view: 'compare', event: 'mintcli:compare-branches', label: '比较分支', keywords: 'git compare branches' },
] as const;
