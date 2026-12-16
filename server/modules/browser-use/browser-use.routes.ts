import express from 'express';
import type { Response } from 'express';

import { browserUseService } from '@/modules/browser-use/browser-use.service.js';

const router = express.Router();

/**
 * Stable machine-readable error codes for the browser-use API.
 *
 * The server always replies with the structured envelope used by AppError
 * (`{ success: false, error: { code, message, details } }`). Clients map
 * `code` to localized copy; `message` is an English fallback and `details`
 * may carry the underlying error text for diagnostics.
 */
export const BROWSER_USE_ERROR_CODES = {
  STATUS_LOAD_FAILED: 'BROWSER_USE_STATUS_LOAD_FAILED',
  SETTINGS_LOAD_FAILED: 'BROWSER_USE_SETTINGS_LOAD_FAILED',
  SETTINGS_SAVE_FAILED: 'BROWSER_USE_SETTINGS_SAVE_FAILED',
  RUNTIME_INSTALL_FAILED: 'BROWSER_USE_RUNTIME_INSTALL_FAILED',
  SESSIONS_LOAD_FAILED: 'BROWSER_USE_SESSIONS_LOAD_FAILED',
  SESSION_STOP_FAILED: 'BROWSER_USE_SESSION_STOP_FAILED',
  SESSION_DELETE_FAILED: 'BROWSER_USE_SESSION_DELETE_FAILED',
} as const;

function sendError(
  res: Response,
  statusCode: number,
  code: string,
  message: string,
  details?: unknown,
): void {
  res.status(statusCode).json({
    success: false,
    error: {
      code,
      message,
      details,
    },
  });
}

function readParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] || '' : value || '';
}

router.get('/status', async (_req, res) => {
  try {
    res.json({ success: true, data: await browserUseService.getStatus() });
  } catch (error) {
    sendError(
      res,
      500,
      BROWSER_USE_ERROR_CODES.STATUS_LOAD_FAILED,
      'Failed to load Browser status.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.get('/settings', async (_req, res) => {
  try {
    res.json({ success: true, data: { settings: await browserUseService.getSettings() } });
  } catch (error) {
    sendError(
      res,
      500,
      BROWSER_USE_ERROR_CODES.SETTINGS_LOAD_FAILED,
      'Failed to load Browser settings.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.put('/settings', async (req, res) => {
  try {
    const settings = await browserUseService.updateSettings(req.body || {});
    res.json({ success: true, data: { settings } });
  } catch (error) {
    sendError(
      res,
      400,
      BROWSER_USE_ERROR_CODES.SETTINGS_SAVE_FAILED,
      'Failed to save Browser settings.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.post('/runtime/install', async (_req, res) => {
  try {
    const result = await browserUseService.installRuntime();
    if (result.success) {
      res.json({ success: true, data: result });
      return;
    }
    sendError(
      res,
      500,
      BROWSER_USE_ERROR_CODES.RUNTIME_INSTALL_FAILED,
      'Failed to install Browser runtime.',
      result.message,
    );
  } catch (error) {
    sendError(
      res,
      500,
      BROWSER_USE_ERROR_CODES.RUNTIME_INSTALL_FAILED,
      'Failed to install Browser runtime.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.get('/sessions', async (_req, res) => {
  try {
    res.json({ success: true, data: { sessions: await browserUseService.listSessions() } });
  } catch (error) {
    sendError(
      res,
      401,
      BROWSER_USE_ERROR_CODES.SESSIONS_LOAD_FAILED,
      'Failed to list browser sessions.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.post('/sessions', async (req, res) => {
  try {
    const session = await browserUseService.createAgentSession({
      profileName: typeof req.body?.profileName === 'string' ? req.body.profileName : null,
      chatSessionId: typeof req.body?.chatSessionId === 'string' ? req.body.chatSessionId : null,
      initialUrl: typeof req.body?.url === 'string' ? req.body.url : null,
      createdBy: 'user',
    });
    res.json({ success: true, data: { session } });
  } catch (error) {
    sendError(
      res,
      400,
      'BROWSER_USE_SESSION_CREATE_FAILED',
      'Failed to create browser session.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.get('/sessions/:sessionId', async (req, res) => {
  try {
    const session = await browserUseService.getSession(readParam(req.params.sessionId));
    if (!session) {
      sendError(res, 404, 'BROWSER_USE_SESSION_NOT_FOUND', 'Browser session not found.');
      return;
    }
    res.json({ success: true, data: { session } });
  } catch (error) {
    sendError(
      res,
      400,
      BROWSER_USE_ERROR_CODES.SESSIONS_LOAD_FAILED,
      'Failed to load browser session.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.post('/sessions/:sessionId/refresh', async (req, res) => {
  try {
    const session = await browserUseService.refreshSession(readParam(req.params.sessionId));
    res.json({ success: true, data: { session } });
  } catch (error) {
    sendError(
      res,
      400,
      'BROWSER_USE_REFRESH_FAILED',
      'Failed to refresh browser screenshot.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.post('/sessions/:sessionId/stop', async (req, res) => {
  try {
    const result = await browserUseService.stopSession(readParam(req.params.sessionId));
    res.json({ success: true, data: result });
  } catch (error) {
    sendError(
      res,
      400,
      BROWSER_USE_ERROR_CODES.SESSION_STOP_FAILED,
      'Failed to stop browser session.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.post('/sessions/:sessionId/control', async (req, res) => {
  try {
    const mode = req.body?.mode === 'user' ? 'user' : 'agent';
    const session = await browserUseService.setControlMode(readParam(req.params.sessionId), mode);
    res.json({ success: true, data: { session } });
  } catch (error) {
    sendError(
      res,
      400,
      'BROWSER_USE_CONTROL_FAILED',
      'Failed to switch browser control mode.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.post('/sessions/:sessionId/interact', async (req, res) => {
  try {
    const session = await browserUseService.userInteract(
      readParam(req.params.sessionId),
      (req.body ?? {}) as Parameters<typeof browserUseService.userInteract>[1],
    );
    res.json({ success: true, data: { session } });
  } catch (error) {
    sendError(
      res,
      400,
      'BROWSER_USE_INTERACT_FAILED',
      'Failed to forward user interaction to browser.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.post('/sessions/:sessionId/viewport', async (req, res) => {
  try {
    const session = await browserUseService.setViewport(readParam(req.params.sessionId), {
      width: Number(req.body?.width),
      height: Number(req.body?.height),
      deviceLabel: typeof req.body?.deviceLabel === 'string' ? req.body.deviceLabel : undefined,
    });
    res.json({ success: true, data: { session } });
  } catch (error) {
    sendError(
      res,
      400,
      'BROWSER_USE_VIEWPORT_FAILED',
      'Failed to update browser viewport size.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.post('/sessions/:sessionId/pick-element', async (req, res) => {
  try {
    const picked = await browserUseService.pickElementOrRegion(
      readParam(req.params.sessionId),
      (req.body ?? {}) as Parameters<typeof browserUseService.pickElementOrRegion>[1],
    );
    res.json({ success: true, data: picked });
  } catch (error) {
    sendError(
      res,
      400,
      'BROWSER_USE_PICK_FAILED',
      'Failed to inspect browser element or region.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.delete('/sessions/:sessionId', async (req, res) => {
  try {
    const result = await browserUseService.deleteSession(readParam(req.params.sessionId));
    res.json({ success: true, data: result });
  } catch (error) {
    sendError(
      res,
      400,
      BROWSER_USE_ERROR_CODES.SESSION_DELETE_FAILED,
      'Failed to delete browser session.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

export default router;
