/**
 * Imported first by main.tsx: asks for everything the first screen waits for.
 *
 * The sign-in check, the settings, the project list and the open conversation are
 * read by components that mount one after the other, each once the previous answer is
 * in. Over a slow connection those round trips are most of the loading time, so
 * they are started here together; `sendAhead` hands each answer to its reader.
 */
import { authenticatedRequest, sessionMessagesUrl } from '@/shared/api';
import { isAuthTokenExpired } from '@/shared/authToken';
import { SESSION_MESSAGES_PAGE_SIZE } from '@/shared/constants';
import { sendAhead } from '@/shared/sentAhead';
import { IS_PLATFORM } from '@/shared/utils';

// "/" and "/session/<id>", also below a path prefix. The guest and OAuth pages read other data.
const route = /\/(?:session\/([\w-]+)\/?)?$/.exec(window.location.pathname);
const token = localStorage.getItem('auth-token');

if (!IS_PLATFORM && route && token && !isAuthTokenExpired(token)) {
  const sessionId = route[1];
  sendAhead([
    '/api/auth/status',
    '/api/auth/user',
    '/api/user/onboarding-status',
    '/api/user/preferences',
    '/api/projects',
    ...(sessionId ? [
      `/api/providers/sessions/${sessionId}`,
      sessionMessagesUrl(sessionId, { limit: SESSION_MESSAGES_PAGE_SIZE, offset: 0 }),
    ] : []),
  ], authenticatedRequest());
  // App.tsx loads the same chunk once the sign-in check is through, and reports a failure.
  import('@/modules/project-workspace').catch(() => undefined);
}
