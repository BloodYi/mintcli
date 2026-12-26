import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Suspense } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ChatgptDotsSection,
  OAuthAuthorizePage,
  registerMintcliWebMcp,
} from '@/modules/chatgpt-dots';
import { api } from '@/shared/api';

vi.mock('@/shared/api', () => ({
  api: {
    externalMcp: {
      listProjects: vi.fn(),
      listProviders: vi.fn(),
      listThreads: vi.fn(),
      startThread: vi.fn(),
      sendMessage: vi.fn(),
      getThreadStatus: vi.fn(),
      getThreadMessages: vi.fn(),
      abortThread: vi.fn(),
      listApprovals: vi.fn(),
      resolveApproval: vi.fn(),
      oauth: {
        status: vi.fn(),
        updateConfig: vi.fn(),
        authorizePreview: vi.fn(),
        authorizeDecision: vi.fn(),
        revokeToken: vi.fn(),
        revokeAllTokens: vi.fn(),
        selfCheck: vi.fn(),
      },
    },
  },
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ChatGPT Dots frontend integration', () => {
  it('renders ChatgptDotsSection with local GPT account, runs self-check, and revokes tokens', async () => {
    vi.mocked(api.externalMcp.oauth.status).mockResolvedValue(
      Response.json({
        success: true,
        data: {
          config: {
            enabled: true,
            allowedScopes: ['mintcli:read', 'mintcli:write', 'mintcli:approve'],
            maxPermissionMode: 'default',
            allowArbitraryRedirectUris: false,
            preferredChatgptAccountId: 'acc-1',
          },
          endpoints: {
            canonicalOrigin: 'https://mintcli.example.com',
            requestOrigin: 'https://mintcli.example.com',
            publicOrigins: ['https://mintcli.example.com'],
            mcpUrl: 'https://mintcli.example.com/mcp',
            protectedResourceMetadataUrl: 'https://mintcli.example.com/.well-known/oauth-protected-resource',
            authorizationServerMetadataUrl: 'https://mintcli.example.com/.well-known/oauth-authorization-server',
            authorizeUrl: 'https://mintcli.example.com/oauth/authorize',
            tokenUrl: 'https://mintcli.example.com/oauth/token',
            registrationUrl: 'https://mintcli.example.com/oauth/register',
          },
          availableScopes: ['mintcli:read', 'mintcli:write', 'mintcli:approve'],
          localChatgpt: {
            activeAccountId: 'acc-1',
            accounts: [
              {
                id: 'acc-1',
                name: 'Business',
                email: 'owner@example.com',
                subscriptionTier: 'Business Standard',
                authorized: true,
                active: true,
              },
            ],
          },
          clients: [],
          tokens: [
            {
              id: 'tok-1',
              clientId: 'https://chatgpt.com/oauth/client.json',
              clientName: 'ChatGPT',
              userId: 1,
              scopes: ['mintcli:read', 'mintcli:write'],
              resource: 'https://mintcli.example.com/mcp',
              expiresAt: '2026-12-14T00:00:00.000Z',
              refreshExpiresAt: '2027-01-12T00:00:00.000Z',
              lastUsedAt: null,
              revokedAt: null,
              createdAt: '2026-12-13T10:00:00.000Z',
              active: true,
            },
          ],
        },
      }),
    );
    vi.mocked(api.externalMcp.oauth.selfCheck).mockResolvedValue(
      Response.json({
        success: true,
        data: {
          ok: true,
          canonicalOrigin: 'https://mintcli.example.com',
          mcpUrl: 'https://mintcli.example.com/mcp',
          checks: [
            {
              id: 'oauth_as_metadata',
              label: 'OAuth 2.1 AS Metadata (PKCE S256 / RFC 9207 / CIMD / DCR)',
              ok: true,
              detail: 'https://mintcli.example.com/.well-known/oauth-authorization-server',
            },
          ],
        },
      }),
    );
    vi.mocked(api.externalMcp.oauth.revokeToken).mockResolvedValue(
      Response.json({ success: true, data: { revoked: true } }),
    );

    render(
      <Suspense fallback={null}>
        <ChatgptDotsSection />
      </Suspense>,
    );

    expect((await screen.findAllByText('https://mintcli.example.com/mcp')).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Business \(owner@example\.com\)/)).toBeTruthy();
    expect(screen.getByText('ChatGPT')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /端点自检/ }));
    expect(await screen.findByText(/端点自检结果（全部就绪）/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '吊销' }));
    await waitFor(() => {
      expect(api.externalMcp.oauth.revokeToken).toHaveBeenCalledWith('tok-1');
    });
  });

  it('renders OAuthAuthorizePage consent view and redirects on approve', async () => {
    vi.mocked(api.externalMcp.oauth.authorizePreview).mockResolvedValue(
      Response.json({
        success: true,
        data: {
          client: {
            clientId: 'https://chatgpt.com/oauth/client.json',
            clientName: 'ChatGPT',
            registrationSource: 'cimd',
          },
          redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
          redirectHost: 'chatgpt.com',
          resource: 'https://mintcli.example.com/mcp',
          state: 'st-1',
          scopes: ['mintcli:read', 'mintcli:write'],
          allowedScopes: ['mintcli:read', 'mintcli:write', 'mintcli:approve'],
          maxPermissionMode: 'default',
          localChatgptAccount: {
            id: 'acc-1',
            name: 'Business',
            email: 'owner@example.com',
            subscriptionTier: 'Business Standard',
            authorized: true,
            active: true,
          },
          user: { id: 1, username: 'fan' },
        },
      }),
    );
    vi.mocked(api.externalMcp.oauth.authorizeDecision).mockResolvedValue(
      Response.json({
        success: true,
        data: {
          decision: 'approve',
          redirectUrl: 'https://chatgpt.com/connector_platform_oauth_redirect?code=mcpa_123&state=st-1&iss=https%3A%2F%2Fmintcli.example.com',
        },
      }),
    );

    const onRedirect = vi.fn();
    render(
      <MemoryRouter initialEntries={['/oauth/authorize?response_type=code&client_id=https%3A%2F%2Fchatgpt.com%2Foauth%2Fclient.json&redirect_uri=https%3A%2F%2Fchatgpt.com%2Fconnector_platform_oauth_redirect&code_challenge=abc&code_challenge_method=S256&state=st-1']}>
        <Suspense fallback={null}>
          <OAuthAuthorizePage onRedirect={onRedirect} />
        </Suspense>
      </MemoryRouter>,
    );

    expect(await screen.findByText('ChatGPT')).toBeTruthy();
    expect(screen.getByText('chatgpt.com')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /允许授权/ }));

    await waitFor(() => {
      expect(onRedirect).toHaveBeenCalledWith(
        'https://chatgpt.com/connector_platform_oauth_redirect?code=mcpa_123&state=st-1&iss=https%3A%2F%2Fmintcli.example.com',
      );
    });
  });

  it('registers and executes WebMCP Site Tools against document.modelContext', async () => {
    const tools = new Map<string, { execute: (args?: Record<string, unknown>) => Promise<unknown> }>();
    const unregisterTool = vi.fn((name: string) => {
      tools.delete(name);
    });
    vi.mocked(api.externalMcp.listProjects).mockResolvedValue(
      Response.json({ success: true, data: { projects: [{ path: '/home/ubuntu' }] } }),
    );

    const handle = registerMintcliWebMcp({
      document: {
        modelContext: {
          registerTool: (tool) => {
            tools.set(tool.name, tool);
          },
          unregisterTool,
        },
      },
    });

    expect(handle.registered).toBe(true);
    expect(handle.toolNames).toContain('mintcli_list_projects');
    expect(handle.toolNames).toContain('mintcli_resolve_approval');

    const result = await tools.get('mintcli_list_projects')?.execute({});
    expect(result).toEqual({ projects: [{ path: '/home/ubuntu' }] });

    handle.unregister();
    expect(unregisterTool).toHaveBeenCalled();
    expect(tools.size).toBe(0);
  });
});
