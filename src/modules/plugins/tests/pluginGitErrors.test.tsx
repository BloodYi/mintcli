import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';

import '@/modules/i18n';
import { AgyApiConnectionProvider, useAgyApiConnection } from '@/modules/antigravity';
import { PluginsProvider, usePlugins } from '@/modules/plugins/context/PluginsContext';
import PluginSettingsTab from '@/modules/plugins/PluginSettingsTab';
import { UiPreferencesProvider, useUiPreferences } from '@/shared/context/UiPreferencesContext';
import type { Plugin } from '@/shared/types';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

type StubbedReply = { status: number; body: unknown };

// Every plugin route hands its failures to the global error middleware, which
// answers with the structured AppError envelope.
const envelope = (code: string, message: string, details: unknown = { gitCommand: 'git clone', exitCode: 128, gitOutput: 'fatal: …' }) => ({
  success: false,
  error: { code, message, details },
});

const AUTH_MESSAGE = 'Could not install the plugin: git could not authenticate to the repository\'s host, '
  + 'so the repository is private or does not exist.';
const UPDATE_MESSAGE = 'Could not update the plugin: the repository was not found. Check the URL.';

const installedPlugin: Plugin = {
  name: 'private-demo',
  displayName: 'Private Demo',
  version: '1.0.0',
  description: '',
  author: '',
  icon: '',
  type: 'module',
  slot: 'tab',
  entry: 'index.js',
  server: null,
  permissions: [],
  enabled: true,
  serverRunning: false,
  dirName: 'private-demo',
  repoUrl: 'https://git.example.test/acme/private-demo',
};

// `api.plugins.*` calls the global fetch, so stubbing it drives the real
// PluginsProvider and settings tab without module mocks.
function stubPluginsApi(replies: Record<string, StubbedReply>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const reply = replies[url] ?? { status: 404, body: { error: 'Not found' } };
      return new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }),
  );
}

function renderPluginSettings() {
  function ChatPreferencesProbe() {
    const { setUsingApiConnection } = useAgyApiConnection();
    const { showThinking } = useUiPreferences();
    return (
      <>
        <button onClick={() => setUsingApiConnection(true)}>Use an API connection</button>
        <output aria-label="Thinking visibility">{String(showThinking)}</output>
      </>
    );
  }

  render(
    <UiPreferencesProvider>
      <AgyApiConnectionProvider>
        <PluginsProvider>
          <ChatPreferencesProbe />
          <PluginSettingsTab />
        </PluginsProvider>
      </AgyApiConnectionProvider>
    </UiPreferencesProvider>,
  );
}

describe('Settings > Plugins shows why a git install or update failed', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the message of a failed install and keeps the settings view', async () => {
    stubPluginsApi({
      '/api/plugins': { status: 200, body: { plugins: [] } },
      '/api/plugins/install': { status: 422, body: envelope('PLUGIN_GIT_AUTH_REQUIRED', AUTH_MESSAGE) },
    });
    renderPluginSettings();

    const input = await screen.findByLabelText('Plugin git repository URL');
    fireEvent.change(input, { target: { value: 'https://github.com/acme/private-plugin' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(await screen.findByText(AUTH_MESSAGE)).toBeTruthy();
    expect(screen.getByLabelText('Plugin git repository URL')).toBeTruthy();
  });

  it('shows the message of a failed update on the plugin card', async () => {
    stubPluginsApi({
      '/api/plugins': { status: 200, body: { plugins: [installedPlugin] } },
      '/api/plugins/private-demo/update': {
        status: 422,
        body: envelope('PLUGIN_GIT_REPO_NOT_FOUND', UPDATE_MESSAGE),
      },
    });
    renderPluginSettings();

    fireEvent.click(await screen.findByRole('button', { name: 'Pull latest from git' }));

    expect(await screen.findByText(UPDATE_MESSAGE)).toBeTruthy();
    expect(screen.getByText('Private Demo')).toBeTruthy();
  });
});

describe('PluginsContext reads the structured error envelope of every plugin call', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the message of a failed uninstall', async () => {
    const message = 'Plugin directory is busy';
    stubPluginsApi({
      '/api/plugins': { status: 200, body: { plugins: [installedPlugin] } },
      '/api/plugins/private-demo': { status: 409, body: envelope('PLUGIN_BUSY', message, { path: 'private-demo' }) },
    });
    renderPluginSettings();

    // The first click asks for confirmation, the banner's Remove button confirms.
    fireEvent.click(await screen.findByRole('button', { name: 'Uninstall plugin' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));

    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.getByText('Private Demo')).toBeTruthy();
  });

  it('shows the message of a failed enable/disable toggle', async () => {
    const message = 'Plugin server could not be stopped';
    stubPluginsApi({
      '/api/plugins': { status: 200, body: { plugins: [installedPlugin] } },
      '/api/plugins/private-demo/enable': { status: 500, body: envelope('PLUGIN_STOP_FAILED', message, { pid: 42 }) },
    });
    renderPluginSettings();

    fireEvent.click(await screen.findByRole('switch', { name: 'Disable Private Demo' }));

    expect(await screen.findByText(message)).toBeTruthy();
  });

  it('exposes the message of a failed plugin list as pluginsError', async () => {
    const message = 'Plugins directory is not readable';
    stubPluginsApi({
      '/api/plugins': { status: 500, body: envelope('PLUGINS_UNREADABLE', message, { path: '~/.mintcli/plugins' }) },
    });

    const { result } = renderHook(() => usePlugins(), { wrapper: PluginsProvider });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.pluginsError).toBe(message);
  });
});

describe('Settings > Plugins displays the installed inventory and the AGY controls', () => {
  beforeEach(() => {
    localStorage.clear();
    resetUserPreferences();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('puts AGY above all installed plugins, including disabled ones, and omits recommendations', async () => {
    stubPluginsApi({
      '/api/plugins': { status: 200, body: { plugins: [{ ...installedPlugin, enabled: false }] } },
      '/api/antigravity/agy-fast/status': { status: 200, body: { installed: false } },
    });
    renderPluginSettings();

    expect(await screen.findByRole('switch', { name: 'Enable Private Demo' })).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 4 }).map(({ textContent }) => textContent)).toEqual([
      'AGY plugins',
      'Installed plugins',
    ]);
    expect(screen.queryByText('Project Stats')).toBeNull();
    expect(screen.queryByText('Token Cost Calculator')).toBeNull();
    expect(screen.queryByRole('switch', { name: 'agy-fast' })).toBeNull();
  });

  it('opens AGY switches from settings and keeps native-only controls disabled for API connections', async () => {
    writeUserPreference('uiPreferences', { showThinking: false, agyThinkTranslate: false }, false);
    stubPluginsApi({
      '/api/plugins': { status: 200, body: { plugins: [] } },
      '/api/antigravity/agy-fast/status': {
        status: 200,
        body: { installed: true, installed_version: '1.2.3', auto_update_enabled: true, adapted_tools: [] },
      },
    });
    renderPluginSettings();

    const fast = await screen.findByRole<HTMLInputElement>('switch', { name: 'agy-fast' });
    const claude = screen.getByRole<HTMLInputElement>('switch', { name: 'Claude → agy' });
    const thinking = screen.getByRole<HTMLInputElement>('switch', { name: 'Auto translation' });
    expect(fast.disabled).toBe(false);
    expect(claude.disabled).toBe(false);
    expect(screen.getByLabelText('Thinking visibility').textContent).toBe('false');
    fireEvent.click(thinking);
    expect(thinking.checked).toBe(true);
    expect(screen.getByLabelText('Thinking visibility').textContent).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Use an API connection' }));
    expect(fast.disabled).toBe(true);
    expect(claude.disabled).toBe(true);
    expect(thinking.disabled).toBe(false);
  });

  it('toggles Free / FreePro auto-switch translation pool and remembers previous account', async () => {
    const savedBodies: Array<Record<string, unknown>> = [];
    let currentAccountId = 'agy:freepro-user@example.com';
    const sampleAccounts = [
      {
        id: 'agy:freepro-user@example.com',
        email: 'freepro-user@example.com',
        subscription_tier: 'FreePro',
        label: 'agy:freepro-user@example.com (FreePro)',
        translate_quota: { five_hour_pct: 75, weekly_pct: 0, exhausted: true, reason: '周额度已用尽（0%）' },
      },
      {
        id: 'agy:agy-starter',
        email: 'starter@example.com',
        subscription_tier: 'Antigravity Starter Quota',
        label: 'agy:starter@example.com (Antigravity Starter Quota)',
        translate_quota: { five_hour_pct: null, weekly_pct: 100, exhausted: false, reason: null },
      },
      { id: 'agy:paid-pro', email: 'paid@example.com', subscription_tier: 'PaidPro', label: 'agy:paid@example.com (PaidPro)' },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/plugins') {
          return new Response(JSON.stringify({ plugins: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url === '/api/antigravity/agy-fast/status') {
          return new Response(JSON.stringify({ installed: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url === '/api/antigravity/think-translate/config' && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              account_id: currentAccountId,
              model: 'gemini-4-hydrogen-medium',
              target_lang: 'zh-CN',
              accounts: sampleAccounts,
              models: [{ id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url === '/api/antigravity/think-translate/config' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
          savedBodies.push(body);
          if (typeof body.account_id === 'string') currentAccountId = body.account_id;
          return new Response(
            JSON.stringify({
              ok: true,
              account_id: currentAccountId,
              model: 'gemini-4-hydrogen-medium',
              target_lang: 'zh-CN',
              models: [{ id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }),
    );

    renderPluginSettings();
    const refreshBtn = await screen.findByRole('button', { name: 'Refresh accounts and models' });
    fireEvent.click(refreshBtn);

    const poolSwitch = await screen.findByRole<HTMLInputElement>('switch', {
      name: 'Auto-switch between Free and FreePro accounts',
    });
    await waitFor(() => expect(screen.getByText(/Eligible pool \(2\)/)).toBeTruthy());
    expect(screen.getByText(/5h 75% \/ 周 0% · 已自动跳过/)).toBeTruthy();
    expect(screen.getByText(/周 100%/)).toBeTruthy();
    expect(poolSwitch.checked).toBe(false);

    fireEvent.click(poolSwitch);
    await waitFor(() => expect(poolSwitch.checked).toBe(true));
    expect(savedBodies[0]).toEqual({ account_id: 'agy:auto-free-freepro' });
    expect((screen.getByLabelText('Translation account') as HTMLSelectElement).value).toBe('agy:auto-free-freepro');

    fireEvent.click(poolSwitch);
    await waitFor(() => expect(poolSwitch.checked).toBe(false));
    expect(savedBodies[1]).toEqual({ account_id: 'agy:freepro-user@example.com' });
  });
});
