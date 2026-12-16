import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// cross-spawn: drop-in spawn with Windows .cmd/PATHEXT resolution.
import spawn from 'cross-spawn';

import { appConfigDb } from '@/modules/database/index.js';
import { providerMcpService } from '@/modules/providers/index.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/index.js';
import { getAppDataDir, getModuleDirectory } from '@/shared/utils.js';

import { getBrowserUseRuntime } from './browser-use-runtime.js';

const require = createRequire(import.meta.url);
const __dirname = getModuleDirectory(import.meta.url);
const MAX_SESSIONS_PER_OWNER = Number.parseInt(process.env.MINTCLI_BROWSER_USE_MAX_SESSIONS_PER_OWNER || '3', 10);
const SESSION_TTL_MS = Number.parseInt(process.env.MINTCLI_BROWSER_USE_SESSION_TTL_MS || String(30 * 60 * 1000), 10);
const BROWSER_USE_SETTINGS_KEY = 'browser_use_settings';
const BROWSER_USE_MCP_TOKEN_KEY = 'browser_use_mcp_token';

type BrowserUseRuntime = ReturnType<typeof getBrowserUseRuntime>;
type BrowserUseSessionStatus = 'ready' | 'stopped' | 'unavailable';

export type BrowserUseActivityEntry = {
  id: string;
  at: string;
  actor: 'agent' | 'user';
  action: string;
  detail: string | null;
  url: string | null;
  ok: boolean;
};

export type BrowserUseTabInfo = {
  index: number;
  url: string;
  title: string;
  active: boolean;
};

type BrowserUseSession = {
  id: string;
  ownerId: string;
  chatSessionId: string | null;
  createdBy: 'agent' | 'user';
  runtime: BrowserUseRuntime;
  status: BrowserUseSessionStatus;
  url: string | null;
  title: string | null;
  screenshotDataUrl: string | null;
  createdAt: string;
  updatedAt: string;
  lastAction: string | null;
  busyAction: string | null;
  message: string | null;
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
  tabs: BrowserUseTabInfo[];
  activityLog: BrowserUseActivityEntry[];
};

type PublicBrowserUseSession = Omit<BrowserUseSession, 'ownerId'>;

type RuntimeHandle = {
  browser?: any;
  context?: any;
  page?: any;
};

type BrowserUseSettings = {
  enabled: boolean;
};

type RuntimeReadiness = {
  playwright: any | null;
  playwrightInstalled: boolean;
  chromiumInstalled: boolean;
  chromiumExecutablePath: string | null;
  installInProgress: boolean;
  installMessage: string | null;
};

type RuntimeProbe = Omit<RuntimeReadiness, 'installInProgress' | 'installMessage'>;

const sessions = new Map<string, BrowserUseSession>();
const handles = new Map<string, RuntimeHandle>();
let installPromise: Promise<{ success: boolean; message: string }> | null = null;
let lastInstallMessage: string | null = null;
let runtimeProbeCache: { value: RuntimeProbe; updatedAt: number } | null = null;

const DEFAULT_SETTINGS: BrowserUseSettings = {
  enabled: false,
};
const AGENT_OWNER_ID = 'agent';
const PROFILE_ROOT = path.join(getAppDataDir(), 'browser-use', 'profiles');
const MCP_SERVER_NAME = 'mintcli-browser';
// Names written by earlier versions; removed whenever the entry is (re)registered or unregistered.
const LEGACY_MCP_SERVER_NAMES = ['cloudcli-browser', 'cloudcli-browser-use'];
const RUNTIME_READINESS_CACHE_TTL_MS = 30_000;
const MAX_ACTIVITY_ENTRIES = 40;

function normalizeChatSessionId(value?: string | null): string | null {
  const normalized = String(value || '').trim();
  return normalized ? normalized.slice(0, 128) : null;
}

function broadcastBrowserSessionUpdate(
  session: BrowserUseSession | { id: string; chatSessionId?: string | null; status?: string },
  eventType: 'created' | 'busy' | 'updated' | 'control' | 'stopped' | 'deleted',
): void {
  if (connectedClients.size === 0) {
    return;
  }
  const full = 'activityLog' in session ? session : null;
  const payload = JSON.stringify({
    kind: 'browser_use_session_updated',
    eventType,
    browserSessionId: session.id,
    chatSessionId: session.chatSessionId ?? null,
    status: session.status ?? 'stopped',
    url: full?.url ?? null,
    title: full?.title ?? null,
    lastAction: full?.lastAction ?? null,
    busyAction: full?.busyAction ?? null,
    controlMode: full?.controlMode ?? 'agent',
    updatedAt: full?.updatedAt ?? new Date().toISOString(),
    latestActivity: full && full.activityLog.length > 0 ? full.activityLog[full.activityLog.length - 1] : null,
    sessionCount: sessions.size,
    timestamp: new Date().toISOString(),
  });
  connectedClients.forEach((client) => {
    if (client.readyState === WS_OPEN_STATE) {
      try {
        client.send(payload);
      } catch {
        // Ignore broken client sockets.
      }
    }
  });
}

function recordActivity(
  session: BrowserUseSession,
  entry: {
    actor: 'agent' | 'user';
    action: string;
    detail?: string | null;
    url?: string | null;
    ok?: boolean;
  },
): BrowserUseActivityEntry {
  const item: BrowserUseActivityEntry = {
    id: randomUUID(),
    at: new Date().toISOString(),
    actor: entry.actor,
    action: entry.action,
    detail: entry.detail ? String(entry.detail).slice(0, 240) : null,
    url: entry.url ?? session.url ?? null,
    ok: entry.ok !== false,
  };
  session.activityLog.push(item);
  if (session.activityLog.length > MAX_ACTIVITY_ENTRIES) {
    session.activityLog.splice(0, session.activityLog.length - MAX_ACTIVITY_ENTRIES);
  }
  return item;
}

function setSessionBusy(session: BrowserUseSession, action: string | null): void {
  session.busyAction = action;
  session.updatedAt = new Date().toISOString();
  if (action) {
    broadcastBrowserSessionUpdate(session, 'busy');
  }
}

function readSettings(): BrowserUseSettings {
  try {
    const raw = appConfigDb.get(BROWSER_USE_SETTINGS_KEY);
    if (!raw) {
      return DEFAULT_SETTINGS;
    }

    const parsed = JSON.parse(raw) as Partial<BrowserUseSettings>;
    return {
      enabled: parsed.enabled === true,
    };
  } catch (error: any) {
    console.warn('[Browser] Failed to read settings:', error?.message || error);
    return DEFAULT_SETTINGS;
  }
}

function writeSettings(settings: BrowserUseSettings): BrowserUseSettings {
  const normalized = {
    enabled: settings.enabled === true,
  };

  appConfigDb.set(BROWSER_USE_SETTINGS_KEY, JSON.stringify(normalized));
  return normalized;
}

function getOrCreateMcpToken(): string {
  const existing = appConfigDb.get(BROWSER_USE_MCP_TOKEN_KEY);
  if (existing) {
    return existing;
  }
  const token = randomBytes(32).toString('hex');
  appConfigDb.set(BROWSER_USE_MCP_TOKEN_KEY, token);
  return token;
}

function getSetupMessage(settings: BrowserUseSettings, readiness: RuntimeReadiness): string {
  if (!settings.enabled) {
    return 'Browser is disabled in settings.';
  }

  if (!readiness.playwrightInstalled) {
    return 'Install Playwright and Chromium to use browser sessions.';
  }

  if (!readiness.chromiumInstalled) {
    return 'Playwright is installed, but Chromium is missing. Install the Chromium runtime to continue.';
  }

  return readiness.installMessage || 'Browser runtime is not ready.';
}

function getPlaywright(): any | null {
  try {
    return require('playwright');
  } catch {
    return null;
  }
}

function getMcpCommand(): { command: string; args: string[] } {
  const mcpScriptPath = path.join(__dirname, 'browser-use-mcp.js');
  if (fs.existsSync(mcpScriptPath)) {
    return {
      command: process.execPath,
      args: [mcpScriptPath],
    };
  }

  return {
    command: 'mintcli',
    args: ['browser-use-mcp'],
  };
}

function getMcpApiUrl(): string {
  const port = process.env.SERVER_PORT || process.env.PORT || '3001';
  return `http://127.0.0.1:${port}/api/browser-use-mcp`;
}

async function removeMcpServerFromAllProviders(name: string) {
  const results = await providerMcpService.removeMcpServerFromAllProviders({
    name,
    scope: 'user',
  });
  return results.map((result) => ({ ...result, name }));
}

function normalizeProfileName(profileName?: string | null): string | null {
  const normalized = String(profileName || '').trim();
  if (!normalized) {
    return null;
  }

  return normalized.slice(0, 80);
}

function getProfilePath(profileName: string): string {
  const safeName = profileName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'default';
  return path.join(PROFILE_ROOT, safeName);
}

function probeRuntime(): RuntimeProbe {
  const playwright = getPlaywright();
  const readiness: RuntimeProbe = {
    playwright,
    playwrightInstalled: Boolean(playwright),
    chromiumInstalled: false,
    chromiumExecutablePath: null,
  };

  if (!playwright) {
    return readiness;
  }

  try {
    const executablePath = playwright.chromium.executablePath();
    readiness.chromiumExecutablePath = executablePath;
    readiness.chromiumInstalled = Boolean(executablePath && fs.existsSync(executablePath));
  } catch {
    readiness.chromiumInstalled = false;
  }

  return readiness;
}

function getRuntimeReadiness(options: { force?: boolean } = {}): RuntimeReadiness {
  const now = Date.now();
  const cachedProbe = runtimeProbeCache;
  const canUseCache = !options.force
    && !installPromise
    && cachedProbe
    && now - cachedProbe.updatedAt < RUNTIME_READINESS_CACHE_TTL_MS;
  const probe = canUseCache ? cachedProbe.value : probeRuntime();

  if (!canUseCache && !installPromise) {
    runtimeProbeCache = { value: probe, updatedAt: now };
  }

  return {
    ...probe,
    installInProgress: Boolean(installPromise),
    installMessage: lastInstallMessage,
  };
}

const INSTALL_COMMAND_TIMEOUT_MS = Number.parseInt(
  process.env.MINTCLI_BROWSER_USE_INSTALL_TIMEOUT_MS || String(10 * 60 * 1000),
  10,
);

function runCommand(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: process.cwd(),
      env: process.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output: string[] = [];
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new Error(
        `${command} ${args.join(' ')} timed out after ${INSTALL_COMMAND_TIMEOUT_MS}ms.`,
      )));
    }, INSTALL_COMMAND_TIMEOUT_MS);
    timer.unref?.();

    // stdio config above guarantees the pipes exist; cross-spawn's types
    // just don't narrow them the way node's spawn overloads do.
    child.stdout?.on('data', (chunk) => output.push(String(chunk)));
    child.stderr?.on('data', (chunk) => output.push(String(chunk)));
    child.on('error', (error) => finish(() => reject(error)));
    child.on('close', (code) => finish(() => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(output.join('').trim() || `${command} ${args.join(' ')} exited with code ${code}`));
    }));
  });
}

function formatInstallError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('sudo') && message.includes('password')) {
    return 'Installing Chromium system dependencies requires administrator privileges. Run `npx playwright install-deps chromium` on the machine where mintcli runs, then try again.';
  }
  return message || 'Failed to install Browser runtime.';
}

async function installRuntime(): Promise<{ success: boolean; message: string }> {
  if (installPromise) {
    return installPromise;
  }

  const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  runtimeProbeCache = null;
  installPromise = (async () => {
    try {
      lastInstallMessage = 'Installing Playwright package...';
      await runCommand(npmCommand, ['install', '--no-save', '--no-package-lock', 'playwright']);

      if (process.platform === 'linux') {
        lastInstallMessage = 'Installing Chromium system dependencies...';
        await runCommand(npmCommand, ['exec', '--', 'playwright', 'install-deps', 'chromium']);
      }

      lastInstallMessage = 'Installing Chromium runtime...';
      await runCommand(npmCommand, ['exec', '--', 'playwright', 'install', 'chromium']);

      lastInstallMessage = 'Browser runtime installed.';
      return { success: true, message: lastInstallMessage };
    } catch (error) {
      lastInstallMessage = formatInstallError(error);
      return { success: false, message: lastInstallMessage };
    }
  })();

  try {
    return await installPromise;
  } finally {
    installPromise = null;
    runtimeProbeCache = null;
  }
}

function normalizeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('URL is required.');
  }

  const withProtocol = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  const parsed = new URL(withProtocol);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Only http and https URLs are supported.');
  }

  return parsed.toString();
}

function publicSession(session: BrowserUseSession): PublicBrowserUseSession {
  const { ownerId: _ownerId, ...publicFields } = session;
  return publicFields;
}

function ownerSessions(ownerId: string): BrowserUseSession[] {
  return [...sessions.values()].filter((session) => session.ownerId === ownerId);
}

async function closeHandle(sessionId: string): Promise<void> {
  const handle = handles.get(sessionId);
  handles.delete(sessionId);
  await handle?.context?.close?.().catch(() => undefined);
  await handle?.browser?.close().catch(() => undefined);
}

async function expireStaleSessions(now = Date.now()): Promise<void> {
  await Promise.all([...sessions.values()].map(async (session) => {
    if (session.status !== 'ready') {
      return;
    }

    const updatedAt = Date.parse(session.updatedAt);
    if (!Number.isFinite(updatedAt) || now - updatedAt <= SESSION_TTL_MS) {
      return;
    }

    await closeHandle(session.id);
    session.status = 'stopped';
    session.busyAction = null;
    session.updatedAt = new Date(now).toISOString();
    session.lastAction = 'expire';
    session.message = 'Browser session expired after inactivity.';
    recordActivity(session, { actor: 'agent', action: 'expire', detail: '会话超时自动停止', ok: true });
    broadcastBrowserSessionUpdate(session, 'stopped');
  }));
}

async function collectTabs(handle: RuntimeHandle | undefined, activePage: any): Promise<BrowserUseTabInfo[]> {
  const pages = handle?.context?.pages?.();
  if (!Array.isArray(pages) || pages.length === 0) {
    return [];
  }
  return Promise.all(
    pages.map(async (page: any, index: number) => ({
      index,
      url: String(page.url?.() || ''),
      title: String(await page.title?.().catch(() => '') || ''),
      active: page === activePage,
    })),
  );
}

async function captureSession(session: BrowserUseSession, page: any, handle?: RuntimeHandle): Promise<void> {
  const screenshot = await page.screenshot({ type: 'jpeg', quality: 72, fullPage: false });
  session.screenshotDataUrl = `data:image/jpeg;base64,${Buffer.from(screenshot).toString('base64')}`;
  session.title = await page.title().catch(() => null);
  session.url = page.url() || session.url;
  session.viewport = page.viewportSize?.() || session.viewport;
  session.tabs = await collectTabs(handle ?? handles.get(session.id), page);
  session.updatedAt = new Date().toISOString();
}

async function getActionPoint(page: any, input: { selector?: string; text?: string; x?: number; y?: number }) {
  if (typeof input.x === 'number' && typeof input.y === 'number') {
    return { x: input.x, y: input.y };
  }

  const locator = input.selector
    ? page.locator(input.selector).first()
    : input.text
      ? page.getByText(input.text, { exact: false }).first()
      : null;

  if (!locator) {
    return null;
  }

  const box = await locator.boundingBox().catch(() => null);
  if (!box) {
    return null;
  }

  return {
    x: Math.round(box.x + box.width / 2),
    y: Math.round(box.y + box.height / 2),
  };
}

export const browserUseService = {
  async getSettings() {
    return readSettings();
  },

  async updateSettings(settings: Partial<BrowserUseSettings>) {
    const current = readSettings();
    const nextSettings = {
      enabled: typeof settings.enabled === 'boolean' ? settings.enabled : current.enabled,
    };

    const next = writeSettings(nextSettings);
    if (next.enabled) {
      await this.registerAgentMcp();
    } else if (current.enabled) {
      await this.unregisterAgentMcp();
      await this.stopAllSessions();
    }
    return next;
  },

  async getStatus() {
    const settings = readSettings();
    const readiness = getRuntimeReadiness();
    const available = settings.enabled && readiness.playwrightInstalled && readiness.chromiumInstalled;

    return {
      enabled: settings.enabled,
      runtime: getBrowserUseRuntime(),
      available,
      playwrightInstalled: readiness.playwrightInstalled,
      chromiumInstalled: readiness.chromiumInstalled,
      installInProgress: readiness.installInProgress,
      sessionCount: sessions.size,
      message: available
        ? 'Browser runtime is available.'
        : getSetupMessage(settings, readiness),
    };
  },

  async registerAgentMcp() {
    const { command, args } = getMcpCommand();
    await Promise.all(LEGACY_MCP_SERVER_NAMES.map((name) => removeMcpServerFromAllProviders(name)));
    const results = await providerMcpService.addMcpServerToAllProviders({
      name: MCP_SERVER_NAME,
      scope: 'user',
      transport: 'stdio',
      command,
      args,
      env: {
        MINTCLI_BROWSER_USE_MCP_TOKEN: getOrCreateMcpToken(),
        MINTCLI_BROWSER_USE_API_URL: getMcpApiUrl(),
      },
    });
    return { name: MCP_SERVER_NAME, command, args, results };
  },

  getMcpToken() {
    return getOrCreateMcpToken();
  },

  prepareRunForSession(input: { sessionId: string; provider?: string }) {
    const settings = readSettings();
    if (!settings.enabled) {
      return null;
    }
    const { command, args } = getMcpCommand();
    const env: Record<string, string> = {
      MINTCLI_BROWSER_USE_MCP_TOKEN: getOrCreateMcpToken(),
      MINTCLI_BROWSER_USE_API_URL: getMcpApiUrl(),
      MINTCLI_BROWSER_USE_CHAT_SESSION_ID: input.sessionId,
    };
    return {
      extraMcpServers: {
        [MCP_SERVER_NAME]: {
          command,
          args,
          env,
        },
      },
      browserUseAutoAllow: true,
    };
  },

  bindChatSession(sessionId: string, chatSessionId?: string | null) {
    const normalizedChatId = normalizeChatSessionId(chatSessionId);
    if (!normalizedChatId) {
      return;
    }
    const session = sessions.get(sessionId);
    if (session && session.ownerId === AGENT_OWNER_ID) {
      session.chatSessionId = normalizedChatId;
    }
  },

  async unregisterAgentMcp() {
    const results = (await Promise.all(
      [MCP_SERVER_NAME, ...LEGACY_MCP_SERVER_NAMES].map((name) => removeMcpServerFromAllProviders(name)),
    )).flat();
    return { name: MCP_SERVER_NAME, results };
  },

  async installRuntime() {
    const result = await installRuntime();
    return {
      ...result,
      status: await this.getStatus(),
    };
  },

  async listSessions() {
    await expireStaleSessions();
    return [...sessions.values()]
      .filter((session) => session.ownerId === AGENT_OWNER_ID)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .map(publicSession);
  },

  async getSession(sessionId: string) {
    await expireStaleSessions();
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      return null;
    }
    return publicSession(session);
  },

  async refreshSession(sessionId: string) {
    await expireStaleSessions();
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      throw new Error('Browser session not found.');
    }
    const handle = handles.get(sessionId);
    if (handle?.page && session.status === 'ready') {
      await captureSession(session, handle.page, handle);
      broadcastBrowserSessionUpdate(session, 'updated');
    }
    return publicSession(session);
  },

  async createAgentSession(options?: {
    profileName?: string | null;
    chatSessionId?: string | null;
    initialUrl?: string | null;
    createdBy?: 'agent' | 'user';
  }) {
    const settings = readSettings();
    if (!settings.enabled) {
      throw new Error('Browser agent tools are disabled.');
    }

    await expireStaleSessions();
    const profileName = normalizeProfileName(options?.profileName);
    const chatSessionId = normalizeChatSessionId(options?.chatSessionId);
    const actor: 'agent' | 'user' = options?.createdBy === 'user' ? 'user' : 'agent';

    const now = new Date().toISOString();
    const session: BrowserUseSession = {
      id: randomUUID(),
      ownerId: AGENT_OWNER_ID,
      chatSessionId,
      createdBy: actor,
      runtime: getBrowserUseRuntime(),
      status: 'unavailable',
      url: null,
      title: null,
      screenshotDataUrl: null,
      createdAt: now,
      updatedAt: now,
      lastAction: 'create',
      busyAction: 'create',
      message: null,
      profileName,
      viewport: { width: 1440, height: 900 },
      controlMode: actor === 'user' ? 'user' : 'agent',
      cursor: null,
      tabs: [],
      activityLog: [],
    };

    const activeOwnerSessions = ownerSessions(AGENT_OWNER_ID).filter((item) => item.status === 'ready');
    if (activeOwnerSessions.length >= MAX_SESSIONS_PER_OWNER) {
      throw new Error(`Browser is limited to ${MAX_SESSIONS_PER_OWNER} active agent sessions.`);
    }

    const readiness = getRuntimeReadiness();
    if (!settings.enabled || !readiness.playwrightInstalled || !readiness.chromiumInstalled || !readiness.playwright) {
      session.busyAction = null;
      session.message = getSetupMessage(settings, readiness);
      recordActivity(session, { actor, action: 'create', detail: session.message, ok: false });
      sessions.set(session.id, session);
      broadcastBrowserSessionUpdate(session, 'created');
      return publicSession(session);
    }

    let browser: any | undefined;
    let context: any | undefined;
    let page: any;
    const launchOptions = {
      headless: true,
      args: ['--disable-dev-shm-usage'],
    };
    const contextOptions = {
      viewport: { width: 1440, height: 900 },
      serviceWorkers: 'block',
    };

    if (profileName) {
      fs.mkdirSync(PROFILE_ROOT, { recursive: true });
      context = await readiness.playwright.chromium.launchPersistentContext(getProfilePath(profileName), {
        ...launchOptions,
        ...contextOptions,
      });
      page = context.pages()[0] || await context.newPage();
    } else {
      browser = await readiness.playwright.chromium.launch(launchOptions);
      context = await browser.newContext(contextOptions);
      page = await context.newPage();
    }
    session.status = 'ready';
    session.message = 'Browser session is ready.';
    const handle: RuntimeHandle = { browser, context, page };
    sessions.set(session.id, session);
    handles.set(session.id, handle);
    recordActivity(session, {
      actor,
      action: 'create',
      detail: profileName ? `配置: ${profileName}` : '新浏览器会话',
      ok: true,
    });
    if (options?.initialUrl && options.initialUrl.trim()) {
      const normalized = normalizeUrl(options.initialUrl);
      await page.goto(normalized, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      session.lastAction = actor === 'user' ? `user_navigate:${normalized}` : `navigate:${normalized}`;
      recordActivity(session, {
        actor,
        action: actor === 'user' ? 'user_navigate' : 'navigate',
        detail: normalized,
        url: normalized,
        ok: true,
      });
    }
    session.busyAction = null;
    await captureSession(session, page, handle);
    broadcastBrowserSessionUpdate(session, 'created');
    return publicSession(session);
  },

  async listAgentSessions() {
    const settings = readSettings();
    if (!settings.enabled) {
      return [];
    }
    await expireStaleSessions();
    return [...sessions.values()]
      .filter((session) => session.ownerId === AGENT_OWNER_ID)
      .map(publicSession);
  },

  async getAgentSession(sessionId: string) {
    const settings = readSettings();
    if (!settings.enabled) {
      throw new Error('Browser agent tools are disabled.');
    }
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      throw new Error('Browser session not found.');
    }
    if (session.controlMode === 'user') {
      throw new Error('Browser session is currently controlled by the user (Take Control active). Wait until the user releases control.');
    }
    return session;
  },

  async agentNavigate(sessionId: string, rawUrl: string) {
    await this.getAgentSession(sessionId);
    await expireStaleSessions();

    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      throw new Error('Browser session not found.');
    }

    if (session.status !== 'ready') {
      throw new Error(session.message || 'Browser session is not available.');
    }

    const handle = handles.get(sessionId);
    if (!handle?.page) {
      throw new Error('Browser runtime handle is not available.');
    }

    const url = normalizeUrl(rawUrl);
    setSessionBusy(session, `navigate:${url}`);
    try {
      await handle.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      session.lastAction = `navigate:${url}`;
      session.cursor = null;
      await captureSession(session, handle.page, handle);
      recordActivity(session, { actor: 'agent', action: 'navigate', detail: url, url: session.url, ok: true });
      return publicSession(session);
    } catch (error) {
      recordActivity(session, {
        actor: 'agent',
        action: 'navigate',
        detail: `${url} (${error instanceof Error ? error.message : String(error)})`,
        url: session.url,
        ok: false,
      });
      throw error;
    } finally {
      session.busyAction = null;
      broadcastBrowserSessionUpdate(session, 'updated');
    }
  },

  async agentSnapshot(sessionId: string) {
    const session = await this.getAgentSession(sessionId);
    const handle = handles.get(sessionId);
    if (!handle?.page) {
      throw new Error('Browser runtime handle is not available.');
    }
    setSessionBusy(session, 'snapshot');
    try {
      await captureSession(session, handle.page, handle);
      const text = await handle.page.locator('body').innerText({ timeout: 5_000 }).catch(() => '');
      session.lastAction = 'snapshot';
      recordActivity(session, { actor: 'agent', action: 'snapshot', detail: session.title || session.url, url: session.url, ok: true });
      return {
        session: publicSession(session),
        text: text.slice(0, 30_000),
      };
    } finally {
      session.busyAction = null;
      broadcastBrowserSessionUpdate(session, 'updated');
    }
  },

  async agentClick(sessionId: string, input: { selector?: string; text?: string; x?: number; y?: number }) {
    const session = await this.getAgentSession(sessionId);
    const handle = handles.get(sessionId);
    if (!handle?.page) {
      throw new Error('Browser runtime handle is not available.');
    }
    const targetDesc = input.text
      ? `"${input.text}"`
      : input.selector
        ? input.selector
        : typeof input.x === 'number' && typeof input.y === 'number'
          ? `(${input.x}, ${input.y})`
          : '';
    setSessionBusy(session, targetDesc ? `click:${targetDesc}` : 'click');
    try {
      const point = await getActionPoint(handle.page, input);

      if (input.selector) {
        await handle.page.locator(input.selector).first().click({ timeout: 10_000 });
      } else if (input.text) {
        await handle.page.getByText(input.text, { exact: false }).first().click({ timeout: 10_000 });
      } else if (typeof input.x === 'number' && typeof input.y === 'number') {
        await handle.page.mouse.click(input.x, input.y);
      } else {
        throw new Error('Provide selector, text, or x/y coordinates.');
      }

      session.lastAction = targetDesc ? `click:${targetDesc}` : 'click';
      session.cursor = point ? { ...point, actor: 'agent' } : null;
      await captureSession(session, handle.page, handle);
      recordActivity(session, { actor: 'agent', action: 'click', detail: targetDesc || null, url: session.url, ok: true });
      return publicSession(session);
    } catch (error) {
      recordActivity(session, {
        actor: 'agent',
        action: 'click',
        detail: `${targetDesc || 'element'} (${error instanceof Error ? error.message : String(error)})`,
        url: session.url,
        ok: false,
      });
      throw error;
    } finally {
      session.busyAction = null;
      broadcastBrowserSessionUpdate(session, 'updated');
    }
  },

  async agentType(sessionId: string, input: { selector?: string; text: string; submit?: boolean }) {
    const session = await this.getAgentSession(sessionId);
    const handle = handles.get(sessionId);
    if (!handle?.page) {
      throw new Error('Browser runtime handle is not available.');
    }
    const preview = input.text.length > 48 ? `${input.text.slice(0, 48)}…` : input.text;
    setSessionBusy(session, `type:${preview}`);
    try {
      if (input.selector) {
        await handle.page.locator(input.selector).first().fill(input.text, { timeout: 10_000 });
        session.cursor = await getActionPoint(handle.page, input).then((point) => (
          point ? { ...point, actor: 'agent' as const } : null
        ));
      } else {
        await handle.page.keyboard.type(input.text);
      }
      if (input.submit) {
        await handle.page.keyboard.press('Enter');
      }

      session.lastAction = 'type';
      await captureSession(session, handle.page, handle);
      recordActivity(session, {
        actor: 'agent',
        action: 'type',
        detail: input.selector ? `${input.selector}: "${preview}"` : `"${preview}"`,
        url: session.url,
        ok: true,
      });
      return publicSession(session);
    } catch (error) {
      recordActivity(session, {
        actor: 'agent',
        action: 'type',
        detail: error instanceof Error ? error.message : String(error),
        url: session.url,
        ok: false,
      });
      throw error;
    } finally {
      session.busyAction = null;
      broadcastBrowserSessionUpdate(session, 'updated');
    }
  },

  async agentFillForm(sessionId: string, fields: Array<{ selector: string; value: string }>) {
    const session = await this.getAgentSession(sessionId);
    const handle = handles.get(sessionId);
    if (!handle?.page) {
      throw new Error('Browser runtime handle is not available.');
    }
    setSessionBusy(session, `fill_form:${fields.length} fields`);
    try {
      for (const field of fields) {
        await handle.page.locator(field.selector).first().fill(field.value, { timeout: 10_000 });
      }
      session.lastAction = 'fill_form';
      if (fields[0]) {
        session.cursor = await getActionPoint(handle.page, { selector: fields[0].selector }).then((point) => (
          point ? { ...point, actor: 'agent' as const } : null
        ));
      }
      await captureSession(session, handle.page, handle);
      recordActivity(session, { actor: 'agent', action: 'fill_form', detail: `${fields.length} 个表单项`, url: session.url, ok: true });
      return publicSession(session);
    } finally {
      session.busyAction = null;
      broadcastBrowserSessionUpdate(session, 'updated');
    }
  },

  async agentPressKey(sessionId: string, key: string) {
    const session = await this.getAgentSession(sessionId);
    const handle = handles.get(sessionId);
    if (!handle?.page) {
      throw new Error('Browser runtime handle is not available.');
    }
    setSessionBusy(session, `press_key:${key}`);
    try {
      await handle.page.keyboard.press(key);
      session.lastAction = `press_key:${key}`;
      await captureSession(session, handle.page, handle);
      recordActivity(session, { actor: 'agent', action: 'press_key', detail: key, url: session.url, ok: true });
      return publicSession(session);
    } finally {
      session.busyAction = null;
      broadcastBrowserSessionUpdate(session, 'updated');
    }
  },

  async agentSelectOption(sessionId: string, selector: string, values: string[]) {
    const session = await this.getAgentSession(sessionId);
    const handle = handles.get(sessionId);
    if (!handle?.page) {
      throw new Error('Browser runtime handle is not available.');
    }
    setSessionBusy(session, `select_option:${selector}`);
    try {
      await handle.page.locator(selector).first().selectOption(values, { timeout: 10_000 });
      session.lastAction = 'select_option';
      session.cursor = await getActionPoint(handle.page, { selector }).then((point) => (
        point ? { ...point, actor: 'agent' as const } : null
      ));
      await captureSession(session, handle.page, handle);
      recordActivity(session, { actor: 'agent', action: 'select_option', detail: `${selector} -> ${values.join(', ')}`, url: session.url, ok: true });
      return publicSession(session);
    } finally {
      session.busyAction = null;
      broadcastBrowserSessionUpdate(session, 'updated');
    }
  },

  async agentWaitFor(sessionId: string, input: { text?: string; url?: string; timeoutMs?: number }) {
    const session = await this.getAgentSession(sessionId);
    const handle = handles.get(sessionId);
    if (!handle?.page) {
      throw new Error('Browser runtime handle is not available.');
    }
    const timeout = Math.max(250, Math.min(input.timeoutMs || 5_000, 30_000));
    const waitDetail = input.text ? `text "${input.text}"` : input.url ? `url ${input.url}` : `${timeout}ms`;
    setSessionBusy(session, `wait_for:${waitDetail}`);
    try {
      if (input.text) {
        await handle.page.getByText(input.text, { exact: false }).first().waitFor({ timeout });
      } else if (input.url) {
        await handle.page.waitForURL(input.url, { timeout });
      } else {
        await handle.page.waitForTimeout(timeout);
      }
      session.lastAction = 'wait_for';
      await captureSession(session, handle.page, handle);
      recordActivity(session, { actor: 'agent', action: 'wait_for', detail: waitDetail, url: session.url, ok: true });
      return publicSession(session);
    } finally {
      session.busyAction = null;
      broadcastBrowserSessionUpdate(session, 'updated');
    }
  },

  async agentTabs(sessionId: string, input: { action?: 'list' | 'new' | 'select' | 'close'; index?: number; url?: string }) {
    const session = await this.getAgentSession(sessionId);
    const handle = handles.get(sessionId);
    if (!handle?.context || !handle?.page) {
      throw new Error('Browser runtime handle is not available.');
    }
    const action = input.action || 'list';
    setSessionBusy(session, `tabs:${action}`);
    try {
      if (action === 'new') {
        const page = await handle.context.newPage();
        handles.set(sessionId, { ...handle, page });
        if (input.url) {
          const url = normalizeUrl(input.url);
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        }
      } else if (action === 'select') {
        const page = handle.context.pages()[input.index || 0];
        if (!page) {
          throw new Error('Tab not found.');
        }
        handles.set(sessionId, { ...handle, page });
      } else if (action === 'close') {
        const pages = handle.context.pages();
        const page = pages[input.index ?? pages.indexOf(handle.page)];
        if (!page) {
          throw new Error('Tab not found.');
        }
        await page.close();
        handles.set(sessionId, { ...handle, page: handle.context.pages()[0] || await handle.context.newPage() });
      }
      const updatedHandle = handles.get(sessionId);
      await captureSession(session, updatedHandle?.page || handle.page, updatedHandle ?? handle);
      session.lastAction = `tabs:${action}`;
      recordActivity(session, { actor: 'agent', action: 'tabs', detail: input.url ? `${action} ${input.url}` : action, url: session.url, ok: true });
      return {
        session: publicSession(session),
        tabs: session.tabs,
      };
    } finally {
      session.busyAction = null;
      broadcastBrowserSessionUpdate(session, 'updated');
    }
  },

  async setControlMode(sessionId: string, mode: 'agent' | 'user') {
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      throw new Error('Browser session not found.');
    }
    session.controlMode = mode === 'user' ? 'user' : 'agent';
    session.lastAction = mode === 'user' ? 'user_take_control' : 'user_release_control';
    session.updatedAt = new Date().toISOString();
    const handle = handles.get(sessionId);
    if (handle?.page && session.status === 'ready') {
      await captureSession(session, handle.page, handle).catch(() => undefined);
    }
    recordActivity(session, {
      actor: 'user',
      action: mode === 'user' ? 'user_take_control' : 'user_release_control',
      detail: mode === 'user' ? '用户接管浏览器控制' : '归还控制权给 Agent',
      url: session.url,
      ok: true,
    });
    broadcastBrowserSessionUpdate(session, 'control');
    return publicSession(session);
  },

  async userInteract(
    sessionId: string,
    input: {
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
    },
  ) {
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      throw new Error('Browser session not found.');
    }
    const handle = handles.get(sessionId);
    if (!handle?.page || session.status !== 'ready') {
      throw new Error('Browser runtime handle is not available.');
    }

    const viewport = handle.page.viewportSize?.() || session.viewport || { width: 1440, height: 900 };
    const resolveCoords = () => {
      if (typeof input.x === 'number' && typeof input.y === 'number') {
        return {
          x: Math.max(0, Math.min(viewport.width, Math.round(input.x))),
          y: Math.max(0, Math.min(viewport.height, Math.round(input.y))),
        };
      }
      const nx = typeof input.normX === 'number' ? Math.max(0, Math.min(1, input.normX)) : 0.5;
      const ny = typeof input.normY === 'number' ? Math.max(0, Math.min(1, input.normY)) : 0.5;
      return {
        x: Math.round(nx * viewport.width),
        y: Math.round(ny * viewport.height),
      };
    };

    session.controlMode = 'user';
    let activePage = handle.page;
    let activityDetail: string | null = null;

    switch (input.action) {
      case 'click': {
        const pt = resolveCoords();
        await activePage.mouse.click(pt.x, pt.y);
        session.cursor = { ...pt, actor: 'user' };
        session.lastAction = `user_click:${pt.x},${pt.y}`;
        activityDetail = `(${pt.x}, ${pt.y})`;
        break;
      }
      case 'dblclick': {
        const pt = resolveCoords();
        await activePage.mouse.dblclick(pt.x, pt.y);
        session.cursor = { ...pt, actor: 'user' };
        session.lastAction = `user_dblclick:${pt.x},${pt.y}`;
        activityDetail = `(${pt.x}, ${pt.y})`;
        break;
      }
      case 'type': {
        if (input.text) {
          await activePage.keyboard.type(input.text);
          activityDetail = input.text.length > 48 ? `${input.text.slice(0, 48)}…` : input.text;
        }
        session.lastAction = 'user_type';
        break;
      }
      case 'press': {
        if (input.key) {
          await activePage.keyboard.press(input.key);
          activityDetail = input.key;
        }
        session.lastAction = `user_press:${input.key || ''}`;
        break;
      }
      case 'scroll': {
        const deltaY = typeof input.deltaY === 'number' ? input.deltaY : 400;
        await activePage.mouse.wheel(0, deltaY);
        session.lastAction = `user_scroll:${deltaY}`;
        activityDetail = deltaY > 0 ? `向下 ${deltaY}px` : `向上 ${Math.abs(deltaY)}px`;
        break;
      }
      case 'navigate': {
        if (input.url) {
          const url = normalizeUrl(input.url);
          await activePage.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
          session.lastAction = `user_navigate:${url}`;
          activityDetail = url;
        }
        break;
      }
      case 'back':
        await activePage.goBack({ timeout: 10_000 }).catch(() => undefined);
        session.lastAction = 'user_back';
        break;
      case 'forward':
        await activePage.goForward({ timeout: 10_000 }).catch(() => undefined);
        session.lastAction = 'user_forward';
        break;
      case 'reload':
        await activePage.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => undefined);
        session.lastAction = 'user_reload';
        break;
      case 'select_tab': {
        const pages = handle.context?.pages?.() || [];
        const targetPage = pages[input.tabIndex ?? 0];
        if (!targetPage) {
          throw new Error('Tab not found.');
        }
        activePage = targetPage;
        handles.set(sessionId, { ...handle, page: activePage });
        session.lastAction = `user_select_tab:${input.tabIndex ?? 0}`;
        activityDetail = `标签页 #${(input.tabIndex ?? 0) + 1}`;
        break;
      }
      case 'new_tab': {
        if (!handle.context?.newPage) {
          throw new Error('Browser context is not available.');
        }
        activePage = await handle.context.newPage();
        handles.set(sessionId, { ...handle, page: activePage });
        if (input.url) {
          const url = normalizeUrl(input.url);
          await activePage.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
          activityDetail = url;
        }
        session.lastAction = 'user_new_tab';
        break;
      }
      case 'close_tab': {
        const pages = handle.context?.pages?.() || [];
        const targetIdx = typeof input.tabIndex === 'number' ? input.tabIndex : pages.indexOf(activePage);
        const targetPage = pages[targetIdx];
        if (!targetPage) {
          throw new Error('Tab not found.');
        }
        await targetPage.close();
        const remaining = handle.context?.pages?.() || [];
        activePage = remaining[0] || await handle.context.newPage();
        handles.set(sessionId, { ...handle, page: activePage });
        session.lastAction = 'user_close_tab';
        activityDetail = `关闭标签页 #${targetIdx + 1}`;
        break;
      }
    }

    await captureSession(session, activePage, handles.get(sessionId) ?? handle);
    recordActivity(session, {
      actor: 'user',
      action: `user_${input.action}`,
      detail: activityDetail,
      url: session.url,
      ok: true,
    });
    broadcastBrowserSessionUpdate(session, 'updated');
    return publicSession(session);
  },

  async setViewport(
    sessionId: string,
    input: { width: number; height: number; deviceLabel?: string },
  ) {
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      throw new Error('Browser session not found.');
    }
    const handle = handles.get(sessionId);
    if (!handle?.page || session.status !== 'ready') {
      throw new Error('Browser runtime handle is not available.');
    }
    const width = Math.min(2560, Math.max(320, Math.round(Number(input.width) || 1440)));
    const height = Math.min(1800, Math.max(360, Math.round(Number(input.height) || 900)));
    await handle.page.setViewportSize({ width, height });
    session.viewport = { width, height };
    session.lastAction = input.deviceLabel ? `viewport:${input.deviceLabel}` : `viewport:${width}x${height}`;
    await captureSession(session, handle.page, handle);
    recordActivity(session, {
      actor: 'user',
      action: 'viewport',
      detail: input.deviceLabel || `${width}×${height}`,
      url: session.url,
      ok: true,
    });
    broadcastBrowserSessionUpdate(session, 'updated');
    return publicSession(session);
  },

  async pickElementOrRegion(
    sessionId: string,
    input: {
      normX?: number;
      normY?: number;
      rect?: { normX: number; normY: number; normWidth: number; normHeight: number };
    },
  ) {
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      throw new Error('Browser session not found.');
    }
    const handle = handles.get(sessionId);
    if (!handle?.page || session.status !== 'ready') {
      throw new Error('Browser runtime handle is not available.');
    }
    const viewport = handle.page.viewportSize?.() || session.viewport || { width: 1440, height: 900 };
    const centerNormX = input.rect
      ? input.rect.normX + input.rect.normWidth / 2
      : (typeof input.normX === 'number' ? input.normX : 0.5);
    const centerNormY = input.rect
      ? input.rect.normY + input.rect.normHeight / 2
      : (typeof input.normY === 'number' ? input.normY : 0.5);
    const px = Math.round(Math.max(0, Math.min(1, centerNormX)) * viewport.width);
    const py = Math.round(Math.max(0, Math.min(1, centerNormY)) * viewport.height);

    const elementInfo = await handle.page.evaluate(({ x, y }: { x: number; y: number }) => {
      const g = globalThis as any;
      const doc = g.document;
      const cssEscape = (val: string) =>
        g.CSS && typeof g.CSS.escape === 'function' ? String(g.CSS.escape(val)) : val.replace(/[^\w-]/g, '\\$&');
      const el = doc?.elementFromPoint?.(x, y);
      if (!el) return null;
      const buildSelector = (node: any): string => {
        if (node.id) return `#${cssEscape(node.id)}`;
        const parts: string[] = [];
        let cur: any = node;
        for (let depth = 0; cur && depth < 4; depth += 1) {
          let part = String(cur.tagName || 'div').toLowerCase();
          if (cur.id) {
            parts.unshift(`#${cssEscape(cur.id)}`);
            break;
          }
          const cls = typeof cur.className === 'string'
            ? cur.className.trim().split(/\s+/).filter(Boolean).slice(0, 2)
            : [];
          if (cls.length > 0) {
            part += `.${cls.map((c: string) => cssEscape(c)).join('.')}`;
          }
          parts.unshift(part);
          cur = cur.parentElement;
        }
        return parts.join(' > ');
      };
      const rect = el.getBoundingClientRect();
      return {
        tagName: String(el.tagName || '').toLowerCase(),
        id: el.id || null,
        className: typeof el.className === 'string' ? el.className.slice(0, 160) : null,
        role: el.getAttribute?.('role') ?? null,
        ariaLabel: el.getAttribute?.('aria-label') ?? null,
        selector: buildSelector(el),
        text: String(el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 200),
        boundingBox: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      };
    }, { x: px, y: py }).catch(() => null);

    let clip: { x: number; y: number; width: number; height: number } | undefined;
    if (input.rect && input.rect.normWidth > 0.01 && input.rect.normHeight > 0.01) {
      const rx = Math.max(0, Math.floor(input.rect.normX * viewport.width));
      const ry = Math.max(0, Math.floor(input.rect.normY * viewport.height));
      const rw = Math.max(20, Math.min(viewport.width - rx, Math.ceil(input.rect.normWidth * viewport.width)));
      const rh = Math.max(20, Math.min(viewport.height - ry, Math.ceil(input.rect.normHeight * viewport.height)));
      clip = { x: rx, y: ry, width: rw, height: rh };
    } else if (elementInfo?.boundingBox && elementInfo.boundingBox.width >= 10 && elementInfo.boundingBox.height >= 10) {
      const pad = 16;
      const rx = Math.max(0, elementInfo.boundingBox.x - pad);
      const ry = Math.max(0, elementInfo.boundingBox.y - pad);
      const rw = Math.min(viewport.width - rx, elementInfo.boundingBox.width + pad * 2);
      const rh = Math.min(viewport.height - ry, elementInfo.boundingBox.height + pad * 2);
      if (rw >= 20 && rh >= 20) {
        clip = { x: rx, y: ry, width: rw, height: rh };
      }
    }

    const buf = await handle.page
      .screenshot({ type: 'jpeg', quality: 80, ...(clip ? { clip } : { fullPage: false }) })
      .catch(() => null);
    const screenshotDataUrl = buf ? `data:image/jpeg;base64,${Buffer.from(buf).toString('base64')}` : session.screenshotDataUrl;

    return {
      sessionId,
      url: handle.page.url() || session.url,
      title: await handle.page.title().catch(() => session.title),
      point: { x: px, y: py },
      clip: clip ?? null,
      element: elementInfo,
      screenshotDataUrl,
    };
  },

  async stopSession(sessionId: string) {
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      return { stopped: false };
    }

    await closeHandle(sessionId);

    session.status = 'stopped';
    session.busyAction = null;
    session.updatedAt = new Date().toISOString();
    session.lastAction = 'stop';
    session.message = 'Browser session stopped. Create a new session to continue browsing.';
    recordActivity(session, { actor: 'user', action: 'stop', detail: '会话已停止', url: session.url, ok: true });
    broadcastBrowserSessionUpdate(session, 'stopped');
    return { stopped: true, session: publicSession(session) };
  },

  async deleteSession(sessionId: string) {
    const session = sessions.get(sessionId);
    if (!session || session.ownerId !== AGENT_OWNER_ID) {
      return { deleted: false };
    }

    await closeHandle(sessionId);
    sessions.delete(sessionId);
    broadcastBrowserSessionUpdate(session, 'deleted');
    return { deleted: true, sessionId };
  },

  async agentStopSession(sessionId: string) {
    await this.getAgentSession(sessionId);
    return this.stopSession(sessionId);
  },

  async stopAllSessions() {
    await Promise.all([...sessions.keys()].map(async (sessionId) => {
      await closeHandle(sessionId);
      const session = sessions.get(sessionId);
      if (session) {
        session.status = 'stopped';
        session.updatedAt = new Date().toISOString();
        session.lastAction = 'shutdown';
        session.message = 'Browser session stopped during server shutdown.';
      }
    }));
  },
};

process.once('beforeExit', () => {
  void browserUseService.stopAllSessions();
});
