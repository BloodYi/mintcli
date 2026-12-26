import { Suspense } from 'react';
import { BrowserRouter as Router, Route, Routes, Navigate } from 'react-router-dom';
import { I18nextProvider } from 'react-i18next';

import { lazyPanel } from '@/shared/ui/lazyPanel';
import { ThemeProvider } from '@/shared/context/ThemeContext';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import { useUiAppearance } from '@/shared/hooks/useUiAppearance';
import { AuthProvider, ProtectedRoute } from '@/modules/auth';
import { TaskMasterProvider, TasksSettingsProvider } from '@/modules/task-master';
import { WebSocketProvider } from '@/shared/context/WebSocketContext';
import { PluginsProvider } from '@/modules/plugins';
import { OAuthAuthorizePage } from '@/modules/chatgpt-dots';
import { i18n } from '@/modules/i18n';

// Sign-in and setup can render without downloading the full chat workspace.
const ProjectWorkspaceRoute = lazyPanel(async () => ({
  default: (await import('@/modules/project-workspace')).ProjectWorkspaceRoute,
}));
const GuestSessionView = lazyPanel(() => import('@/modules/guest-session'));

const DEPLOYMENT_ASSET_DIRECTORIES = new Set(['assets', 'static', 'icons', 'images']);

/**
 * Detect the router basename from explicit runtime config or deployment hints.
 *
 * mintcli can be served from a path prefix by a reverse proxy, for example:
 *   /ai/manifest.json
 *   /ai/assets/index-abc123.js
 *   /ai/icons/icon-192x192.png
 *
 * React Router needs that prefix as its basename, but the packaged app should
 * also keep working when served directly from the domain root. The direct-root
 * case is easy to misread because asset URLs such as /icons/icon-192x192.png
 * contain a directory even though there is no application basename.
 */
function detectRouterBasename() {
  // Deployments can pin the router basename by setting window.__ROUTER_BASENAME__ in
  // index.html, so read it through a local widening instead of augmenting global Window.
  const explicitBasename =
    typeof window !== 'undefined'
      ? (window as Window & { __ROUTER_BASENAME__?: string }).__ROUTER_BASENAME__ || ''
      : '';
  if (explicitBasename) {
    // Keep the deployment escape hatch authoritative. A trailing slash is
    // harmless for humans but React Router expects a normalized basename.
    return explicitBasename.replace(/\/+$/, '');
  }

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return '';
  }

  const candidatePaths = [
    { kind: 'manifest' as const, value: document.querySelector('link[rel="manifest"]')?.getAttribute('href') },
    { kind: 'script' as const, value: document.querySelector('script[type="module"][src]')?.getAttribute('src') },
    ...Array.from(
      document.querySelectorAll(
        'link[rel~="icon"][href], link[rel="apple-touch-icon"][href], link[rel="apple-touch-icon-precomposed"][href], link[rel="mask-icon"][href]'
      )
    ).map((node) => ({
      kind: 'icon' as const,
      value: node.getAttribute('href'),
    })),
  ].filter((candidate): candidate is { kind: 'manifest' | 'script' | 'icon'; value: string } => Boolean(candidate.value));

  let detectedBasename = '';
  for (const candidate of candidatePaths) {
    try {
      const candidateUrl = new URL(candidate.value, document.baseURI || window.location.href);
      if (candidateUrl.origin !== window.location.origin) {
        continue;
      }

      const pathname = candidateUrl.pathname;
      const normalizedPathname = pathname.replace(/\/+$/, '');

      let normalized = '';
      if (candidate.kind === 'script') {
        const match = normalizedPathname.match(/^(.*)\/assets\//);
        normalized = match?.[1] ? match[1].replace(/\/+$/, '') : '';
      } else {
        const manifestMatch = normalizedPathname.match(/^(.*)\/(?:manifest\.json|site\.webmanifest)$/);
        const iconMatch = normalizedPathname.match(
          /^(.*)\/(?:favicon(?:\.[^/]+)?|apple-touch-icon(?:-[^/]+)?(?:\.[^/]+)?|mask-icon(?:\.[^/]+)?|[^/]*icon[^/]*)$/
        );
        const match = candidate.kind === 'manifest' ? manifestMatch : iconMatch;
        if (match?.[1]) {
          const segments = match[1].split('/').filter(Boolean);

          // Strip directories that describe where static files live, not where
          // the app is mounted. This must also run for a single segment:
          //   /icons/icon-192x192.png       -> ''
          //   /ai/icons/icon-192x192.png    -> '/ai'
          // The previous implementation only stripped while more than one
          // segment remained, which incorrectly turned root deployments into a
          // Router basename of /icons and caused a blank page after login.
          while (segments.length > 0 && DEPLOYMENT_ASSET_DIRECTORIES.has(segments[segments.length - 1])) {
            segments.pop();
          }

          normalized = segments.length > 0 ? `/${segments.join('/')}` : '';
        }
      }

      if (normalized.length > detectedBasename.length) {
        detectedBasename = normalized;
      }
    } catch {
      // Ignore invalid candidate URLs and continue checking other hints.
    }
  }

  return detectedBasename;
}

function UiAppearanceSync() {
  useUiAppearance();
  return null;
}

// The public viewer has no account. Start workspace requests only after authentication,
// so the plugin list is fetched with the new session and cleared again on logout.
function AccountRoutes() {
  return (
    <AuthProvider>
      <WebSocketProvider>
        <ProtectedRoute>
          <PluginsProvider>
            <TasksSettingsProvider>
              <TaskMasterProvider>
                <Suspense fallback={<div role="status">{i18n.t('common:status.loading')}</div>}>
                  <Routes>
                    <Route path="/" element={<ProjectWorkspaceRoute />} />
                    <Route path="/session/:sessionId" element={<ProjectWorkspaceRoute />} />
                    <Route path="/oauth/authorize" element={<OAuthAuthorizePage />} />
                    <Route path="/antigravity" element={<Navigate to="/" replace />} />
                  </Routes>
                </Suspense>
              </TaskMasterProvider>
            </TasksSettingsProvider>
          </PluginsProvider>
        </ProtectedRoute>
      </WebSocketProvider>
    </AuthProvider>
  );
}

/** Rendered by main.tsx to separate public guest links from the signed-in workspace. */
export default function App() {
  const routerBasename = detectRouterBasename();

  return (
    <I18nextProvider i18n={i18n}>
      <ThemeProvider>
        <UiAppearanceSync />
        <UiPreferencesProvider>
          {/* Changing the address and the selected chat together avoids rendering a chat twice. */}
          <Router basename={routerBasename} useTransitions={false}>
            <Suspense fallback={<div role="status">{i18n.t('common:status.loading')}</div>}>
              <Routes>
                <Route path="/guest/:token" element={<GuestSessionView />} />
                <Route path="/*" element={<AccountRoutes />} />
              </Routes>
            </Suspense>
          </Router>
        </UiPreferencesProvider>
      </ThemeProvider>
    </I18nextProvider>
  );
}
