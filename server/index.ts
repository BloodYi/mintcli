#!/usr/bin/env node
// Load environment variables before other imports execute.
import './load-env.js';
import fs, { promises as fsPromises } from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';

import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import { codexConnectionsRoutes } from './modules/codex-connections/index.js';
import { agentConnectionsRoutes, quotaAutoStart, warmCliAccounts } from './modules/agent-connections/index.js';
import { egressRoutes } from './modules/egress/index.js';
import { tokenMonitorRoutes, tokenMonitorService } from './modules/token-monitor/index.js';
import { githubRoutes, prWatchService } from './modules/github/index.js';
import { antigravityRoutes } from './modules/antigravity/index.js';

import { AppError, findApplicationRoot, getAppDataDir, getModuleDirectory, IS_PLATFORM, terminalTextStyles } from '@/shared/utils.js';
import {
    closeSessionsWatcher,
    initializeSessionsWatcher,
    providerRuntimeService,
} from '@/modules/providers/index.js';
import { chatRunRegistry, closeAllPtySessions, createWebSocketServer } from '@/modules/websocket/index.js';

import { getConnectableHost } from '../shared/networkHosts.js';

import { accessRoutes } from './modules/access-routes/index.js';

import { createGitModule, turnCheckpointsService } from './modules/git/index.js';
import {
    authenticateToken,
    authenticateWebSocket,
    authRoutes,
    validateApiKey,
} from './modules/auth/index.js';
import { taskmasterRoutes } from './modules/taskmaster/index.js';
import { commandsRoutes } from './modules/commands/index.js';
import { settingsRoutes } from './modules/settings/index.js';
import { createPrecompressedAssets, createSystemModule, startTaskIsolation } from './modules/system/index.js';
import { createAgentModule } from './modules/agent/index.js';
import projectModuleRoutes from './modules/projects/projects.routes.js';
import notificationRoutes from './modules/notifications/notifications.routes.js';
import { userRoutes } from './modules/user/index.js';
import {
    getPluginPort,
    pluginsRoutes,
    startEnabledPluginServers,
    stopAllPlugins,
} from './modules/plugins/index.js';
import providerRoutes from './modules/providers/provider.routes.js';
import { voiceRoutes } from './modules/voice/index.js';
import {
    backgroundCompactionService,
    closeScheduledMessageDispatcher,
    dispatchQueuedMessagesSoon,
    goalLoopService,
    idleCompactionService,
    initializeScheduledMessageDispatcher,
    quotaAutoContinueService,
    restartContinuationService,
    scheduledMessagesRoutes,
} from './modules/scheduled-messages/index.js';
import { webhooksOwnerRoutes, webhooksPublicRoutes } from './modules/webhooks/index.js';
import { textGenerationRoutes } from './modules/text-generation/index.js';
import { projectConfigRoutes } from './modules/project-config/index.js';
import { handoffRoutes } from './modules/handoff/index.js';
import { visualToolsRoutes } from './modules/visual-tools/index.js';
import { secretRequestsService, secretsRoutes } from './modules/secrets/index.js';
import { acpRoutes } from './modules/acp/index.js';
import {
    createDotAssistantRouter,
    createExternalMcpRouter,
    createOAuthOwnerRouter,
    createOAuthPublicRouter,
    externalMcpRoutes,
    externalMcpService,
    opsMonitorService,
} from './modules/external-mcp/index.js';
import { guestLinksOwnerRoutes, guestPublicRoutes } from './modules/guest-links/index.js';
import browserUseRoutes from './modules/browser-use/browser-use.routes.js';
import { assetsRoutes } from './modules/assets/index.js';
import { fileTreeRoutes } from './modules/file-tree/index.js';
import { worktreesRoutes } from './modules/worktrees/index.js';
import browserUseMcpRoutes from './modules/browser-use/browser-use-mcp.routes.js';
import { browserUseService } from './modules/browser-use/browser-use.service.js';
import {
    orchestratorMcpRoutes,
    orchestratorRoutes,
    orchestratorService,
} from './modules/orchestrator/index.js';
import { closeConnection, initializeDatabase, sessionsDb } from './modules/database/index.js';
import { configureWebPush } from './modules/notifications/index.js';

const __dirname = getModuleDirectory(import.meta.url);
// The server source runs from /server, while the compiled output runs from /dist-server/server.
// Resolving the app root once keeps every repo-level lookup below aligned across both layouts.
const APP_ROOT = findApplicationRoot(__dirname);
const installMode = fs.existsSync(path.join(APP_ROOT, '.git')) ? 'git' : 'npm';
// Version of the code that is actually running, captured once at process
// startup. This intentionally does NOT re-read version.json per request: after
// an update replaces the files on disk, version.json reflects the NEW version
// while this long-lived process still runs the OLD code. The frontend bundle
// knows the version that last changed the server, so a lower value here means
// the server was updated but not restarted.
const RUNNING_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'server/version.json'), 'utf8')).version || null;
    } catch {
        return null;
    }
})();
const systemRoutes = createSystemModule({
    appRoot: APP_ROOT,
    installMode,
    isPlatform: IS_PLATFORM,
});
console.log('SERVER_PORT from env:', process.env.SERVER_PORT);

const app = express();
const server = http.createServer(app);
const queryClaude = providerRuntimeService.getRunner('claude');
const queryCursor = providerRuntimeService.getRunner('cursor');
const queryCodex = providerRuntimeService.getRunner('codex');
const queryOpenCode = providerRuntimeService.getRunner('opencode');
const queryAntigravity = providerRuntimeService.getRunner('antigravity');
const gitRoutes = createGitModule({
    queryClaude,
    queryCursor,
});
const agentRoutes = createAgentModule({
    queryClaude,
    queryCursor,
    queryCodex,
    queryOpenCode,
    queryAntigravity,
});

// Single WebSocket server that handles chat, shell, and plugin proxy paths.
// A completed run stays subscribable while its session's background work
// (agents, workflows, backgrounded commands) is still reporting through it.
chatRunRegistry.setRetentionGuard((sessionId) => providerRuntimeService.hasBackgroundWork(sessionId));

chatRunRegistry.setCompletionHandler(async sessionId => {
    const row = sessionsDb.getSessionById(sessionId);
    if (row) await tokenMonitorService.checkpoint([row]);
});

chatRunRegistry.setTurnHooks({
    onPrepareRun: ({ sessionId, provider, userId, permissionMode, projectPath, connectionId }) => {
        const orch = orchestratorService.prepareRunForSession({
            sessionId,
            provider,
            userId,
            permissionMode,
            projectPath,
            connectionId,
        });
        const browser = browserUseService.prepareRunForSession({
            sessionId,
            provider,
        });
        if (!orch && !browser) {
            return null;
        }
        const mergedMcpServers = {
            ...(orch?.extraMcpServers ?? {}),
            ...(browser?.extraMcpServers ?? {}),
        };
        return {
            ...(Object.keys(mergedMcpServers).length > 0 ? { extraMcpServers: mergedMcpServers } : {}),
            ...(orch?.extraEnv ? { extraEnv: orch.extraEnv } : {}),
            ...(orch?.orchestratorAutoAllow ? { orchestratorAutoAllow: true } : {}),
            ...(browser?.browserUseAutoAllow ? { browserUseAutoAllow: true } : {}),
        };
    },
    onTurnStart: async ({ sessionId, provider, userId, command, projectPath, isApiConnection, connectionId, enableQuotaAutoContinue }) => {
        restartContinuationService.recordRunStart({
            sessionId,
            provider,
            userId,
            projectPath,
            command,
        });
        quotaAutoContinueService.onTurnStart({
            sessionId,
            provider,
            userId,
            connectionId,
            enableQuotaAutoContinue,
        });
        if (provider === 'claude') {
            idleCompactionService.recordTurnStart(sessionId, {
                userId,
                command,
                isApiKey: isApiConnection,
            });
        }
        backgroundCompactionService.observeTurnStart(sessionId, command);
        return turnCheckpointsService.captureTurnStart(sessionId, projectPath);
    },
    onTokenBudget: ({ sessionId, provider, tokenBudget }) => {
        if (provider === 'claude') {
            idleCompactionService.recordTokenBudget(sessionId, tokenBudget);
        }
        backgroundCompactionService.observeTokenBudget(sessionId, provider, tokenBudget);
    },
    onTurnEnd: async ({ sessionId, provider, startToken, aborted, undeliveredPrompt }) => {
        const finishedRun = chatRunRegistry.getRun(sessionId);
        restartContinuationService.recordRunEnd(sessionId, Boolean(aborted));
        if (provider === 'claude') {
            idleCompactionService.recordTurnCompleted(sessionId);
        }
        backgroundCompactionService.observeTurnEnd(sessionId);
        if (!aborted) {
            dispatchQueuedMessagesSoon();
        }
        await turnCheckpointsService.captureTurnEnd(startToken as Parameters<typeof turnCheckpointsService.captureTurnEnd>[0]);
        if (!aborted && finishedRun && chatRunRegistry.getRun(sessionId) === finishedRun) {
            const handledQuotaExhaustion = await quotaAutoContinueService.handleQuotaExhaustionOnTurnEnd({
                sessionId,
                provider,
                finishedRun,
                undeliveredPrompt,
            });
            if (!handledQuotaExhaustion && chatRunRegistry.getRun(sessionId) === finishedRun) {
                const goalResult = await goalLoopService.onTurnCompleted(sessionId);
                if (chatRunRegistry.getRun(sessionId) === finishedRun) {
                    await quotaAutoContinueService.handleNormalTurnEnd({
                        sessionId,
                        provider,
                        finishedRun,
                        goalContinued: goalResult.action === 'continued',
                    });
                }
            }
        }
        externalMcpService.emitWebhookEvent('turn_completed', { sessionId, provider });
    },
    onAbortSession: async (sessionId) => {
        restartContinuationService.recordUserStop(sessionId);
        quotaAutoContinueService.onUserAbort(sessionId);
        await orchestratorService.cancelChildrenForParent(sessionId, 'Parent session stopped.');
    },
    onPermissionEvent: (event) => {
        orchestratorService.handlePermissionEvent(event);
        if (event.kind === 'permission_request') {
            externalMcpService.emitWebhookEvent('permission_requested', {
                sessionId: event.sessionId,
                provider: event.provider,
                requestId: event.requestId,
                toolName: event.toolName,
            });
        }
    },
});

const configuredCorsOrigins = (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

function isAllowedCorsOrigin(origin: string, req: Request): boolean {
    if (configuredCorsOrigins.includes('*') && !IS_PLATFORM) {
        return true;
    }
    if (configuredCorsOrigins.includes(origin)) {
        return true;
    }
    if (origin.startsWith('app://') || origin.startsWith('mintcli://')) {
        return true;
    }
    if (origin === 'null') {
        return !IS_PLATFORM;
    }

    let parsedOrigin: URL;
    try {
        parsedOrigin = new URL(origin);
    } catch {
        return false;
    }

    // Only web origins can qualify via the host or loopback checks below.
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
        return false;
    }

    const forwardedHost = req.header('x-forwarded-host')?.split(',')[0]?.trim();
    const requestHost = forwardedHost || req.header('host')?.trim();
    if (requestHost && parsedOrigin.host.toLowerCase() === requestHost.toLowerCase()) {
        return true;
    }

    const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
    if (loopbackHosts.has(parsedOrigin.hostname.toLowerCase()) && !IS_PLATFORM) {
        return true;
    }

    return false;
}

const wss = createWebSocketServer(server, {
    verifyClient: {
        isPlatform: IS_PLATFORM,
        authenticateWebSocket,
    },
    chat: {
        runtime: providerRuntimeService,
    },
    shell: {
        resolveProviderSessionId: (sessionId, provider) => {
            const dbSession = sessionsDb.getSessionById(sessionId);
            if (dbSession) {
                return dbSession.provider_session_id ?? null;
            }

            return null;
        },
    },
    getPluginPort,
});

app.use(cors((req, callback) => {
    const origin = req.header('origin');
    const isMcpOrOAuthPath =
        req.path === '/mcp'
        || req.path.startsWith('/mcp/')
        || req.path.startsWith('/.well-known/')
        || req.path.startsWith('/oauth/');
    const allowOrigin = !origin || isMcpOrOAuthPath || isAllowedCorsOrigin(origin, req);
    callback(null, {
        origin: allowOrigin,
        exposedHeaders: [
            'X-Refreshed-Token',
            'X-Auth-Error',
            'X-File-Tree-Truncated',
            'Mcp-Session-Id',
            'Mcp-Protocol-Version',
            'WWW-Authenticate',
        ],
    });
}));
app.use(express.json({
    limit: '50mb',
    type: (req) => {
        // Skip multipart/form-data requests (for file uploads like images)
        const contentType = req.headers['content-type'] || '';
        if (contentType.includes('multipart/form-data')) {
            return false;
        }
        return contentType.includes('json');
    },
    verify: (req, _res, buf) => {
        // Preserve raw bytes for HMAC webhook signature verification on inbound ingest routes.
        const url = req.url || '';
        if (url.startsWith('/api/webhooks/ingest')) {
            (req as http.IncomingMessage & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
        }
    }
}));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Public health check endpoint (no authentication required)
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        appName: 'mintcli',
        updatesEnabled: false,
        timestamp: new Date().toISOString(),
        installMode,
        version: RUNNING_VERSION
    });
});

// Public MCP OAuth 2.1 discovery, DCR, token & revocation endpoints (RFC 9728 / RFC 8414 / RFC 7591 / RFC 7009)
app.use(createOAuthPublicRouter());

// Optional API key validation (if configured)
app.use('/api', validateApiKey);

// Authentication routes (public)
app.use('/api/auth', authRoutes);
app.use('/api/codex-connections', authenticateToken, codexConnectionsRoutes);
app.use('/api/antigravity', authenticateToken, antigravityRoutes);
app.use('/api/agent-connections', authenticateToken, agentConnectionsRoutes);
app.use('/api/egress', authenticateToken, egressRoutes);
app.use('/api/access-routes', authenticateToken, accessRoutes);
app.use('/api/token-monitor', authenticateToken, tokenMonitorRoutes);
app.use('/api/github', authenticateToken, githubRoutes);

// File Tree API Routes (protected)
app.use('/api/file-tree', authenticateToken, fileTreeRoutes);

// Projects API Routes (protected)
app.use('/api/projects', authenticateToken, projectModuleRoutes);

// Chat attachment upload/serving (global ~/.mintcli/assets store, protected)
app.use('/api/assets', authenticateToken, assetsRoutes);

// Git API Routes (protected)
app.use('/api/git', authenticateToken, gitRoutes);

// Git worktree management (protected)
app.use('/api/worktrees', authenticateToken, worktreesRoutes);

// TaskMaster API Routes (protected)
app.use('/api/taskmaster', authenticateToken, taskmasterRoutes);

// Commands API Routes (protected)
app.use('/api/commands', authenticateToken, commandsRoutes);

// Settings API Routes (protected)
app.use('/api/settings', authenticateToken, settingsRoutes);

app.use('/api/system', authenticateToken, systemRoutes);

app.use('/api/notifications', authenticateToken, notificationRoutes);

// User API Routes (protected)
app.use('/api/user', authenticateToken, userRoutes);

// Plugins API Routes (protected)
app.use('/api/plugins', authenticateToken, pluginsRoutes);

// Browser MCP bridge API (local token protected)
app.use('/api/browser-use-mcp', browserUseMcpRoutes);

// Cross-provider subagent orchestrator MCP bridge (ephemeral per-session token protected)
app.use('/api/orchestrator-mcp', orchestratorMcpRoutes);

// Cross-provider subagent orchestrator UI API (protected)
app.use('/api/orchestrator', authenticateToken, orchestratorRoutes);

// Browser API Routes (protected)
app.use('/api/browser-use', authenticateToken, browserUseRoutes);

// Unified provider MCP routes (protected)
app.use('/api/providers', authenticateToken, providerRoutes);
app.use('/api/scheduled-messages', authenticateToken, scheduledMessagesRoutes);
app.use('/api/text-generation', authenticateToken, textGenerationRoutes);
app.use('/api/project-config', authenticateToken, projectConfigRoutes);
app.use('/api/handoff', authenticateToken, handoffRoutes);
app.use('/api/visual-tools', authenticateToken, visualToolsRoutes);
app.use('/api/secrets', authenticateToken, secretsRoutes);
app.use('/api/acp', authenticateToken, acpRoutes);

// Guest Links: public unauthenticated viewer/proposal endpoints & owner management endpoints
app.use('/api/guest', guestPublicRoutes);
app.use('/api/guest-links', authenticateToken, guestLinksOwnerRoutes);

// Inbound event-driven webhooks (public HMAC-verified ingest + authenticated owner management)
app.use('/api/webhooks/ingest', webhooksPublicRoutes);
app.use('/api/webhooks', authenticateToken, webhooksOwnerRoutes);

// ChatGPT Dots / External MCP OAuth owner management & consent API (strictly JWT-authenticated)
app.use('/api/external-mcp/oauth', createOAuthOwnerRouter());

// Built-in Dot Assistant drawer API (strictly JWT-authenticated)
app.use('/api/external-mcp/dot-assistant', createDotAssistantRouter());

// External MCP Server & Dedicated VPS Direct Control Endpoint (`/mcp/vps`, `/mcp`, `/api/external-mcp`)
const vpsControlMcpRouter = createExternalMcpRouter({ surface: 'vps' });
app.use('/api/external-mcp', externalMcpRoutes);
app.use('/mcp/vps', vpsControlMcpRouter);
app.use('/mcp', externalMcpRoutes);

// Agent API Routes (uses API key authentication)
app.use('/api/agent', agentRoutes);

app.use('/api/voice', authenticateToken, voiceRoutes);

// Former workspace links now lead into the single native application.
app.get(['/classic', '/classic/*', '/login'], (_req, res) => res.redirect(302, '/'));
app.use('/api', (_req, res) => { res.status(404).json({ error: 'API endpoint not found' }); });

// Serves a folder of static files, each kind with the caching it allows. What is
// not named here (icons, the manifest, the service worker) is checked on every use.
const serveStaticFiles = (root: string) => express.static(root, {
    // Don't expose the private representation directories through their on-disk paths.
    dotfiles: 'ignore',
    setHeaders: (res, filePath) => {
        const [folder] = path.relative(root, filePath).split(path.sep);
        if (filePath.endsWith('.html')) {
            // Prevent HTML caching to avoid service worker issues after builds
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        } else if (folder === 'assets') {
            // Build output is named by its content, so it can be kept for a year
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (folder === 'themes' || folder === 'companion') {
            // Art is named by version: draw the stored copy at once and look for a
            // newer one afterwards, instead of a round trip per picture first
            res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=604800');
        }
    }
});

// Serve public files (like api-docs.html)
app.use(serveStaticFiles(path.join(APP_ROOT, 'public')));

// Static files served after API routes
app.use(createPrecompressedAssets(path.join(APP_ROOT, 'dist')));
app.use(serveStaticFiles(path.join(APP_ROOT, 'dist')));

// API Routes (protected)
// /api/config endpoint removed - no longer needed
// Frontend now uses window.location for WebSocket URLs

// Chat uploads live under /api/assets (server/modules/assets), which stores
// images and general files in the global ~/.mintcli/assets folder.

// Serve React app for all other routes (excluding static files)
app.get('*', (req, res) => {
    // Skip requests for static assets (files with extensions)
    if (path.extname(req.path)) {
        return res.status(404).send('Not found');
    }

    // Only serve index.html for HTML routes, not for static assets
    // Static assets should already be handled by express.static middleware above
    const indexPath = path.join(APP_ROOT, 'dist', 'index.html');

    // Check if dist/index.html exists (production build available)
    if (fs.existsSync(indexPath)) {
        // Set no-cache headers for HTML to prevent service worker issues
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.sendFile(indexPath);
    } else {
        // In development, redirect to Vite dev server only if dist doesn't exist
        const redirectHost = getConnectableHost(req.hostname);
        res.redirect(`${req.protocol}://${redirectHost}:${VITE_PORT}`);
    }
});

// global error middleware must be last
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
  }

  if (err instanceof URIError) {
    return res.status(400).json({
      success: false,
      error: {
        code: 'INVALID_URI',
        message: 'Malformed request URI',
      },
    });
  }

  console.error(err);

  return res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    },
  });
});

const SERVER_PORT = Number.parseInt(process.env.SERVER_PORT || '3001', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DISPLAY_HOST = getConnectableHost(HOST);
const VITE_PORT = process.env.VITE_PORT || 5173;
const LOCAL_SERVER_MARKER_PATH = path.join(getAppDataDir(), 'local-server.json');

function getErrorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null || !('code' in error)) {
        return undefined;
    }
    return String(error.code);
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function writeLocalServerMarker() {
    const marker = {
        pid: process.pid,
        host: HOST,
        port: Number.parseInt(String(SERVER_PORT), 10),
        url: `http://${DISPLAY_HOST}:${SERVER_PORT}`,
        installMode,
        appRoot: APP_ROOT,
        updatedAt: new Date().toISOString(),
    };

    await fsPromises.mkdir(path.dirname(LOCAL_SERVER_MARKER_PATH), { recursive: true });
    await fsPromises.writeFile(LOCAL_SERVER_MARKER_PATH, JSON.stringify(marker, null, 2), 'utf8');
}

async function removeLocalServerMarker() {
    try {
        const raw = await fsPromises.readFile(LOCAL_SERVER_MARKER_PATH, 'utf8');
        const marker = JSON.parse(raw);
        if (marker.pid && marker.pid !== process.pid) return;
    } catch (error) {
        if (getErrorCode(error) === 'ENOENT') return;
    }

    try {
        await fsPromises.unlink(LOCAL_SERVER_MARKER_PATH);
    } catch (error) {
        if (getErrorCode(error) !== 'ENOENT') {
            console.warn('[WARN] Could not remove local server marker:', getErrorMessage(error));
        }
    }
}

// Initialize database and start server
async function startServer() {
    try {
        // First, so that every process started from here on is included
        await startTaskIsolation();

        // Initialize authentication database
        await initializeDatabase();
        // Include existing and archived conversations even if nobody opens the dashboard.
        void tokenMonitorService.lifetime().catch(error => console.warn('[Usage] Backfill failed', error));

        // Configure Web Push (VAPID keys)
        configureWebPush();

        // Check if running in production mode (dist folder exists)
        const distIndexPath = path.join(APP_ROOT, 'dist', 'index.html');
        const isProduction = fs.existsSync(distIndexPath);

        // Log Claude implementation mode
        console.log(`${terminalTextStyles.info('[INFO]')} Using Claude Agents SDK for Claude integration`);
        console.log('');

        if (isProduction) {
            console.log(`${terminalTextStyles.info('[INFO]')} To run in production mode, go to http://${DISPLAY_HOST}:${SERVER_PORT}`);
        }

        console.log(`${terminalTextStyles.info('[INFO]')} To run in development mode with hot-module replacement, go to http://${DISPLAY_HOST}:${VITE_PORT}`);
   
        server.listen(SERVER_PORT, HOST, async () => {
            const appInstallPath = APP_ROOT;
            await writeLocalServerMarker().catch((error) => {
                console.warn('[WARN] Could not write local server marker:', error.message);
            });

            console.log('');
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log(`  ${terminalTextStyles.bright('mintcli Server - Ready')}`);
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log('');
            console.log(`${terminalTextStyles.info('[INFO]')} Server URL:  ${terminalTextStyles.bright('http://' + DISPLAY_HOST + ':' + SERVER_PORT)}`);
            console.log(`${terminalTextStyles.info('[INFO]')} Installed at: ${terminalTextStyles.dim(appInstallPath)}`);
            console.log(`${terminalTextStyles.tip('[TIP]')}  Run "mintcli status" for full configuration details`);
            console.log('');

            // Start watching the projects folder for changes
            await initializeSessionsWatcher();
            // Sends anything that came due while the server was not running,
            // then keeps polling.
            initializeScheduledMessageDispatcher(providerRuntimeService);
            orchestratorService.recoverStaleTasks();
            prWatchService.startPoller();
            opsMonitorService.startScheduler((eventType, payload) => {
                externalMcpService.emitWebhookEvent(eventType, payload);
            });
            secretRequestsService.startCleanupTimer();
            restartContinuationService.scheduleStartupRecovery();
            warmCliAccounts();
            quotaAutoStart.start();

            // Start server-side plugin processes for enabled plugins
            startEnabledPluginServers().catch(err => {
                console.error('[Plugins] Error during startup:', err.message);
            });
        });

        // Dedicated standalone VPS Control HTTP port for direct Dot / local / tunnel control (default 127.0.0.1:3129; disable with VPS_CONTROL_PORT=0)
        const rawVpsPort = process.env.VPS_CONTROL_PORT;
        const vpsControlPort = rawVpsPort !== undefined ? Number(rawVpsPort) : 3129;
        const vpsControlHost = (process.env.VPS_CONTROL_HOST || '127.0.0.1').trim() || '127.0.0.1';
        let vpsControlServer: http.Server | null = null;
        if (Number.isInteger(vpsControlPort) && vpsControlPort > 0 && vpsControlPort <= 65535 && vpsControlPort !== Number(SERVER_PORT)) {
            const vpsApp = express();
            vpsApp.set('trust proxy', 1);
            vpsApp.use(cors({
                origin: true,
                exposedHeaders: ['Mcp-Session-Id', 'Mcp-Protocol-Version', 'WWW-Authenticate'],
            }));
            vpsApp.use(express.json({ limit: '16mb' }));
            vpsApp.use(express.urlencoded({ limit: '16mb', extended: true }));
            vpsApp.get('/health', (_req, res) => {
                const fleet = opsMonitorService.listControllableVpsHosts();
                res.json({
                    status: 'ok',
                    service: 'mintcli-vps-control',
                    local: fleet.local,
                    activeFleetTotal: fleet.activeFleetTotal,
                    activeRemoteCount: fleet.activeRemoteCount,
                    mcpEndpoint: '/mcp/vps',
                    restBase: '/api/vps',
                    timestamp: new Date().toISOString(),
                });
            });
            vpsApp.use(createOAuthPublicRouter());
            vpsApp.use('/mcp/vps', vpsControlMcpRouter);
            vpsApp.use('/mcp', vpsControlMcpRouter);
            vpsApp.use('/api/vps', vpsControlMcpRouter);
            vpsApp.use('/', vpsControlMcpRouter);
            vpsApp.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
                const status = typeof (err as { statusCode?: unknown })?.statusCode === 'number'
                    ? (err as { statusCode: number }).statusCode
                    : 500;
                const code = typeof (err as { code?: unknown })?.code === 'string'
                    ? (err as { code: string }).code
                    : 'INTERNAL_ERROR';
                res.status(status).json({
                    success: false,
                    error: { code, message: getErrorMessage(err) },
                });
            });
            vpsControlServer = http.createServer(vpsApp);
            vpsControlServer.on('error', (err) => {
                console.warn(`[VPS-Control] Dedicated port ${vpsControlHost}:${vpsControlPort} unavailable: ${getErrorMessage(err)}`);
            });
            vpsControlServer.listen(vpsControlPort, vpsControlHost, () => {
                console.log(`${terminalTextStyles.info('[INFO]')} VPS Control Port: http://${vpsControlHost}:${vpsControlPort}/mcp/vps (REST: /api/vps/*)`);
            });
        }

        // Clean up runtime services and persistent handles on shutdown
        let shuttingDown = false;
        const shutdownRuntimeServices = async () => {
            if (shuttingDown) return;
            shuttingDown = true;

            const forceExitTimer = setTimeout(() => {
                console.warn('[WARN] Shutdown timed out after 15s; forcing exit');
                process.exit(1);
            }, 15_000);
            forceExitTimer.unref();

            quotaAutoStart.close();
            closeScheduledMessageDispatcher();
            restartContinuationService.close();
            prWatchService.stopPoller();
            opsMonitorService.stopScheduler();
            secretRequestsService.stopCleanupTimer();
            try {
                await closeSessionsWatcher();
            } catch (err) {
                console.error('[Watcher] Error closing sessions watcher during shutdown:', getErrorMessage(err));
            }
            try {
                closeAllPtySessions();
            } catch (err) {
                console.error('[Shell] Error closing PTY sessions during shutdown:', getErrorMessage(err));
            }
            try {
                for (const client of wss.clients) {
                    try {
                        client.close(1001, 'Server shutting down');
                    } catch {
                        // Ignore half-closed sockets during shutdown.
                    }
                }
                await new Promise<void>((resolve) => {
                    const wsDrainTimer = setTimeout(() => {
                        for (const client of wss.clients) {
                            try {
                                client.terminate();
                            } catch {
                                // Ignore already closed sockets.
                            }
                        }
                        resolve();
                    }, 500);
                    wsDrainTimer.unref();
                    wss.close(() => {
                        clearTimeout(wsDrainTimer);
                        resolve();
                    });
                });
            } catch (err) {
                console.error('[WebSocket] Error closing WebSocket server during shutdown:', getErrorMessage(err));
            }
            try {
                await new Promise<void>((resolve) => {
                    if (!server.listening) {
                        resolve();
                        return;
                    }
                    const httpDrainTimer = setTimeout(() => {
                        server.closeAllConnections?.();
                        resolve();
                    }, 3_000);
                    httpDrainTimer.unref();
                    server.close(() => {
                        clearTimeout(httpDrainTimer);
                        resolve();
                    });
                    server.closeIdleConnections?.();
                });
            } catch (err) {
                console.error('[HTTP] Error closing HTTP server during shutdown:', getErrorMessage(err));
            }
            if (vpsControlServer) {
                try {
                    const srv = vpsControlServer;
                    await new Promise<void>((resolve) => {
                        if (!srv.listening) {
                            resolve();
                            return;
                        }
                        const timer = setTimeout(() => {
                            srv.closeAllConnections?.();
                            resolve();
                        }, 2_000);
                        timer.unref();
                        srv.close(() => {
                            clearTimeout(timer);
                            resolve();
                        });
                        srv.closeIdleConnections?.();
                    });
                } catch (err) {
                    console.error('[VPS-Control] Error closing VPS control server during shutdown:', getErrorMessage(err));
                }
            }
            try {
                await browserUseService.stopAllSessions();
            } catch (err) {
                console.error('[Browser] Error stopping sessions during shutdown:', getErrorMessage(err));
            }
            try {
                await stopAllPlugins();
            } catch (err) {
                console.error('[Plugins] Error stopping plugins during shutdown:', getErrorMessage(err));
            }
            try {
                await removeLocalServerMarker();
            } catch (err) {
                console.error('[Local Server] Error removing server marker during shutdown:', getErrorMessage(err));
            }
            try {
                closeConnection();
            } catch (err) {
                console.error('[Database] Error closing SQLite connection during shutdown:', getErrorMessage(err));
            }
            clearTimeout(forceExitTimer);
            process.exit(0);
        };
        process.on('SIGTERM', () => void shutdownRuntimeServices());
        process.on('SIGINT', () => void shutdownRuntimeServices());
    } catch (error) {
        console.error('[ERROR] Failed to start server:', error);
        process.exit(1);
    }
}

startServer();
