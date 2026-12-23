import assert from 'node:assert/strict';

import { act, cleanup, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { AuthProvider, useAuth } from '@/modules/auth/context/AuthContext';
import '@/modules/i18n';
import { readSelectedProvider } from '@/shared/selectedProvider';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

/**
 * The chat reads the chosen engine once, when it mounts, and an opened session
 * writes its own engine back. Both need the server's copy of the settings to be
 * in by then: this device's copy can name the engine it was last used with
 * itself, and a new chat would go to that one.
 */

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const issuedAt = Math.floor(Date.now() / 1000);
const token = `${encode({ alg: 'HS256' })}.${encode({ userId: 1, iat: issuedAt, exp: issuedAt + 7 * 86400 })}.sig`;
const user = { id: 1, username: 'triage' };

let answerPreferences: (response: Response) => void;

function Workspace() {
  // Read once, as useChatProviderState does.
  const [provider] = useState(readSelectedProvider);
  return <div>{`new chat with ${provider}`}</div>;
}

function Gate() {
  const { isLoading, user: signedIn, login } = useAuth();
  if (isLoading) return <div>loading</div>;
  return signedIn ? <Workspace /> : <button onClick={() => void login('triage', 'secret')}>sign in</button>;
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  const preferences = new Promise<Response>((resolve) => { answerPreferences = resolve; });
  const answers: Record<string, unknown> = {
    '/api/auth/status': { needsSetup: false },
    '/api/auth/user': { user },
    '/api/auth/login': { token, user },
    '/api/user/onboarding-status': { hasCompletedOnboarding: true },
  };
  vi.stubGlobal('fetch', vi.fn((url: string) => (
    url === '/api/user/preferences' ? preferences : Promise.resolve(Response.json(answers[url] ?? {}))
  )));
  // What this device used last.
  writeUserPreference('selectedProvider', 'codex', false);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

for (const [how, start] of [
  ['opening the app', async () => { localStorage.setItem('auth-token', token); render(<AuthProvider><Gate /></AuthProvider>); }],
  ['signing in', async () => { render(<AuthProvider><Gate /></AuthProvider>); (await screen.findByText('sign in')).click(); }],
] as const) {
  test(`${how}: a new chat uses the engine chosen on another device`, async () => {
    await start();
    await settle();
    assert.ok(!screen.queryByText(/new chat/), 'the workspace was shown before the settings were in');

    answerPreferences(Response.json({ preferences: { selectedProvider: 'antigravity' } }));
    assert.ok(await screen.findByText('new chat with antigravity'));
  });
}

test('settings that cannot be read do not keep the app from opening', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  localStorage.setItem('auth-token', token);
  render(<AuthProvider><Gate /></AuthProvider>);
  answerPreferences(new Response('busy', { status: 503 }));
  assert.ok(await screen.findByText('new chat with codex'));
});
