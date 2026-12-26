import path from 'path';

import express, { type NextFunction, type Request, type Response } from 'express';

import { agentConnectionsService, assertAccountOverageAllowed } from '@/modules/agent-connections/index.js';
import type { LLMProvider, ProviderRunFunction } from '@/shared/types.js';

import { AppError, normalizeProjectPath, readErrorMessage } from '../../shared/utils.js';

import { createAgentGithubService } from './agent-github.service.js';
import { ResponseCollector, SSEStreamWriter } from './agent-response.service.js';

/** The providers an Agent API run can start: the ones with a runtime and a model catalog. */
const AGENT_RUN_PROVIDERS: readonly LLMProvider[] = ['claude', 'cursor', 'codex', 'opencode', 'antigravity'];

type AgentAuthenticatedUser = {
  id: number;
  username?: string;
  [key: string]: unknown;
};

type AgentRequest = Request & {
  user?: AgentAuthenticatedUser;
};

/** What the route reads off a session row it continues: the row, not the request, says which provider and project a session belongs to. */
type AgentSessionRow = {
  session_id: string;
  provider: string;
  provider_session_id: string | null;
  project_path: string | null;
};

type AgentRouterDependencies = {
  fileSystem: typeof import('node:fs/promises');
  crypto: typeof import('node:crypto');
  homeDirectory(): string;
  spawnProcess: (
    ...args: Parameters<typeof import('cross-spawn')>
  ) => ReturnType<typeof import('cross-spawn')>;
  platformMode: boolean;
  users: { getFirstUser(): unknown };
  apiKeys: { validateApiKey(apiKey: string): unknown };
  githubTokens: { getActiveGithubToken(userId: number): string | null };
  projects: { createProjectPath(projectPath: string, customName: string | null): unknown };
  models: typeof import('../providers/index.js').providerModelsService;
  /** The session gateway: an API run gets an app session row like a chat send, so the UI can list, open and subscribe to it. */
  sessions: {
    getSessionById(sessionId: string): AgentSessionRow | null | undefined;
    getSessionByProviderSessionId(providerSessionId: string): AgentSessionRow | null | undefined;
    createAppSession(provider: string, projectPath: string, initialMessage: string): { sessionId: string };
  };
  /** The live-run registry the chat socket uses; registering here is what puts an API run on the running-sessions list. */
  runs: Pick<typeof import('../websocket/index.js').chatRunRegistry, 'startRun' | 'completeRunIfCurrent' | 'isProcessing'>;
  queryClaude: ProviderRunFunction;
  queryCursor: ProviderRunFunction;
  queryCodex: ProviderRunFunction;
  queryOpenCode: ProviderRunFunction;
  queryAntigravity?: ProviderRunFunction;
  GithubClient: typeof import('@octokit/rest').Octokit;
};

/**
 * Creates Agent routes around explicit authentication, repository, provider,
 * filesystem, subprocess, runtime, and GitHub dependencies.
 */
export function createAgentRouter(dependencies: AgentRouterDependencies): express.Router {
  const fs = dependencies.fileSystem;
  const crypto = dependencies.crypto;
  const os = { homedir: dependencies.homeDirectory };
  const IS_PLATFORM = dependencies.platformMode;
  const userDb = dependencies.users;
  const apiKeysDb = dependencies.apiKeys;
  const githubTokensDb = dependencies.githubTokens;
  const projectsDb = dependencies.projects;
  const providerModelsService = dependencies.models;
  const sessionGateway = dependencies.sessions;
  const runRegistry = dependencies.runs;
  const queryClaudeSDK = dependencies.queryClaude;
  const spawnCursor = dependencies.queryCursor;
  const queryCodex = dependencies.queryCodex;
  const spawnOpenCode = dependencies.queryOpenCode;
  const queryAntigravity = dependencies.queryAntigravity;
  const { cloneGitHubRepo, cleanupProject, createBranchAndPullRequest } = createAgentGithubService(dependencies);
  const router = express.Router();

  /**
   * Middleware to authenticate agent API requests.
   */
  const validateExternalApiKey = (req: AgentRequest, res: Response, next: NextFunction) => {
    // Platform mode: Authentication is handled externally (e.g., by a proxy layer).
    // Trust the request and use the default user context.
    if (IS_PLATFORM) {
      try {
        const user = userDb.getFirstUser() as AgentAuthenticatedUser | null | undefined;
        if (!user) {
          return res.status(500).json({ error: 'Platform mode: No user found in database' });
        }
        req.user = user;
        return next();
      } catch (error) {
        console.error('Platform mode error:', error);
        return res.status(500).json({ error: 'Platform mode: Failed to fetch user' });
      }
    }

    // Self-hosted mode: Validate API key from header or query parameter
    const headerKey = req.headers['x-api-key'];
    const queryKey = req.query.apiKey;
    const apiKey = typeof headerKey === 'string'
      ? headerKey
      : typeof queryKey === 'string'
        ? queryKey
        : '';

    if (!apiKey) {
      return res.status(401).json({ error: 'API key required' });
    }

    const user = apiKeysDb.validateApiKey(apiKey) as AgentAuthenticatedUser | null | undefined;

    if (!user) {
      return res.status(401).json({ error: 'Invalid or inactive API key' });
    }

    req.user = user;
    next();
  };

  // ===============================
  // External API Endpoint
  // ===============================

  /**
   * POST /api/agent
   *
   * Trigger an AI agent to work on a project.
   * Supports automatic GitHub branch and pull request creation after successful completion.
   *
   * ================================================================================================
   * REQUEST BODY PARAMETERS
   * ================================================================================================
   *
   * @param {string} githubUrl - (Conditionally Required) GitHub repository URL to clone.
   *                             Supported formats:
   *                             - HTTPS: https://github.com/owner/repo
   *                             - HTTPS with .git: https://github.com/owner/repo.git
   *                             - SSH: git@github.com:owner/repo
   *                             - SSH with .git: git@github.com:owner/repo.git
   *
   * @param {string} projectPath - (Conditionally Required) Path to existing project OR destination for cloning.
   *                               Behavior depends on usage:
   *                               - If used alone: Must point to existing project directory
   *                               - If used with githubUrl: Target location for cloning
   *                               - If omitted with githubUrl: Auto-generates temporary path in ~/.claude/external-projects/
   *
   * @param {string} message - (Required) Task description for the AI agent. Used as:
   *                          - Instructions for the agent
   *                          - Source for auto-generated branch names (if createBranch=true and no branchName)
   *                          - Fallback for PR title if no commits are made
   *
   * @param {string} provider - (Optional) AI provider to use. Options: 'claude' | 'cursor' | 'codex' | 'opencode'
   *                           Default: 'claude'
   *
   * @param {boolean} stream - (Optional) Enable Server-Sent Events (SSE) streaming for real-time updates.
   *                          Default: true
   *                          - true: Returns text/event-stream with incremental updates
   *                          - false: Returns complete JSON response after completion
   *
   * @param {string} sessionId - (Optional) Continue an existing session: the id an earlier
   *                             response reported as `sessionId` / in its `session-id` event.
   *                             A session already mid-run is refused (409); an unknown id, 404.
   *                             Omitted: a new session is created for the run.
   *
   * @param {string} model - (Optional) Model identifier for providers.
   *                        Omitted: the provider's catalog DEFAULT from GET /api/providers/:provider/models,
   *                        which is the first custom model while "Use only my models" is on. Cursor
   *                        without that setting leaves the choice to its CLI.
   *
   *                        Claude models: 'default', 'sonnet', 'opus', 'haiku', 'sonnet[1m]', 'opus[1m]', 'fable'
   *                        Cursor models: 'gpt-5' (default), 'gpt-5.2', 'gpt-5.2-high', 'sonnet-4.5', 'opus-4.5',
   *                                       'composer-1', 'auto', 'gpt-5.1', 'gpt-5.1-high',
   *                                       'gpt-5.1-codex', 'gpt-5.1-codex-high', 'gpt-5.1-codex-max',
   *                                       'gpt-5.1-codex-max-high', 'opus-4.1', 'grok', and thinking variants
   *                        Codex models: 'gpt-5.4' (default), 'gpt-5.5', 'gpt-5.4-mini'
   *
   * @param {string} effort - (Optional) Reasoning effort for providers/models that support it.
   *                          Claude supports: 'low', 'medium', 'high', 'xhigh', 'max' depending on model.
   *                          Codex supports: 'low', 'medium', 'high', 'xhigh'.
   *                          'default' or omission lets the provider decide.
   *
   * @param {boolean} cleanup - (Optional) Auto-cleanup project directory after completion.
   *                           Default: true
   *                           Behavior:
   *                           - Only applies when cloning via githubUrl (not for existing projectPath)
   *                           - Deletes cloned repository after 5 seconds
   *                           - Also deletes associated Claude session directory
   *                           - Remote branch and PR remain on GitHub if created
   *
   * @param {string} githubToken - (Optional) GitHub Personal Access Token for authentication.
   *                              Overrides stored token from user settings.
   *                              Required for:
   *                              - Private repositories
   *                              - Branch/PR creation features
   *                              Token must have 'repo' scope for full functionality.
   *
   * @param {string} branchName - (Optional) Custom name for the Git branch.
   *                             If provided, createBranch is automatically set to true.
   *                             Validation rules (errors returned if violated):
   *                             - Cannot be empty or whitespace only
   *                             - Cannot start or end with dot (.)
   *                             - Cannot contain consecutive dots (..)
   *                             - Cannot contain spaces
   *                             - Cannot contain special characters: ~ ^ : ? * [ \
   *                             - Cannot contain @{
   *                             - Cannot start or end with forward slash (/)
   *                             - Cannot contain consecutive slashes (//)
   *                             - Cannot end with .lock
   *                             - Cannot contain ASCII control characters
   *                             Examples: 'feature/user-auth', 'bugfix/login-error', 'refactor/db-optimization'
   *
   * @param {boolean} createBranch - (Optional) Create a new Git branch after successful agent completion.
   *                                Default: false (or true if branchName is provided)
   *                                Behavior:
   *                                - Creates branch locally and pushes to remote
   *                                - If branch exists locally: Checks out existing branch (no error)
   *                                - If branch exists on remote: Uses existing branch (no error)
   *                                - Branch name: Custom (if branchName provided) or auto-generated from message
   *                                - Requires either githubUrl OR projectPath with GitHub remote
   *
   * @param {boolean} createPR - (Optional) Create a GitHub Pull Request after successful completion.
   *                            Default: false
   *                            Behavior:
   *                            - PR title: First commit message (or fallback to message parameter)
   *                            - PR description: Auto-generated from all commit messages
   *                            - Base branch: Always 'main' (currently hardcoded)
   *                            - If PR already exists: GitHub returns error with details
   *                            - Requires either githubUrl OR projectPath with GitHub remote
   *
   * ================================================================================================
   * PATH HANDLING BEHAVIOR
   * ================================================================================================
   *
   * Scenario 1: Only githubUrl provided
   *   Input:  { githubUrl: "https://github.com/owner/repo" }
   *   Action: Clones to auto-generated temporary path: ~/.claude/external-projects/<hash>/
   *   Cleanup: Yes (if cleanup=true)
   *
   * Scenario 2: Only projectPath provided
   *   Input:  { projectPath: "/home/user/my-project" }
   *   Action: Uses existing project at specified path
   *   Validation: Path must exist and be accessible
   *   Cleanup: No (never cleanup existing projects)
   *
   * Scenario 3: Both githubUrl and projectPath provided
   *   Input:  { githubUrl: "https://github.com/owner/repo", projectPath: "/custom/path" }
   *   Action: Clones githubUrl to projectPath location
   *   Validation:
   *     - If projectPath exists with git repo:
   *       - Compares remote URL with githubUrl
   *       - If URLs match: Reuses existing repo
   *       - If URLs differ: Returns error
   *   Cleanup: Yes (if cleanup=true)
   *
   * ================================================================================================
   * GITHUB BRANCH/PR CREATION REQUIREMENTS
   * ================================================================================================
   *
   * For createBranch or createPR to work, one of the following must be true:
   *
   * Option A: githubUrl provided
   *   - Repository URL directly specified
   *   - Works with both cloning and existing paths
   *
   * Option B: projectPath with GitHub remote
   *   - Project must be a Git repository
   *   - Must have 'origin' remote configured
   *   - Remote URL must point to github.com
   *   - System auto-detects GitHub URL via: git remote get-url origin
   *
   * Additional Requirements:
   *   - Valid GitHub token (from settings or githubToken parameter)
   *   - Token must have 'repo' scope for private repos
   *   - Project must have commits (for PR creation)
   *
   * ================================================================================================
   * VALIDATION & ERROR HANDLING
   * ================================================================================================
   *
   * Input Validations (400 Bad Request):
   *   - Either githubUrl OR projectPath must be provided (not neither)
   *   - message must be non-empty string
   *   - provider must be 'claude', 'cursor', 'codex', or 'opencode'
   *   - createBranch/createPR requires githubUrl OR projectPath (not neither)
   *   - branchName must pass Git naming rules (if provided)
   *
   * Runtime Validations (500 Internal Server Error or specific error in response):
   *   - projectPath must exist (if used alone)
   *   - GitHub URL format must be valid
   *   - Git remote URL must include github.com (for projectPath + branch/PR)
   *   - GitHub token must be available (for private repos and branch/PR)
   *   - Directory conflicts handled (existing path with different repo)
   *
   * Branch Name Validation Errors (returned in response, not HTTP error):
   *   Invalid names return: { branch: { error: "Invalid branch name: <reason>" } }
   *   Examples:
   *   - "my branch" → "Branch name cannot contain spaces"
   *   - ".feature" → "Branch name cannot start with a dot"
   *   - "feature.lock" → "Branch name cannot end with .lock"
   *
   * ================================================================================================
   * RESPONSE FORMATS
   * ================================================================================================
   *
   * Every run is registered with the chat run registry like a message sent
   * from the UI: it is on GET /api/providers/sessions/running while it goes,
   * a tab that opens the session subscribes to it live, and its events
   * reach this response the way they reach a tab — `sessionId` is the app
   * session id, each event carries a `seq`, and the provider's own
   * `session_created` is folded into the session row instead of forwarded.
   *
   * Streaming Response (stream=true):
   *   Content-Type: text/event-stream
   *   Events:
   *     - { type: "status", message: "...", projectPath: "..." }
   *     - { type: "session-id", sessionId: "..." }   // the app session id, usable as `sessionId` later
   *     - { kind: "text" | "tool_use" | ... , sessionId, seq, ... }   // the provider's normalized events
   *     - { kind: "complete", ... }
   *     - { type: "status", message: "Run aborted", aborted: true }   // only when a tab aborted the run; no branch/PR follows
   *     - { type: "github-branch", branch: { name: "...", url: "..." } }
   *     - { type: "github-pr", pullRequest: { number: 42, url: "..." } }
   *     - { type: "github-error", error: "..." }
   *     - { type: "done" }
   *
   * Non-Streaming Response (stream=false):
   *   Content-Type: application/json
   *   {
   *     success: true,          // false, with aborted: true, when a tab aborted the run
   *     sessionId: "session-123",          // the app session id; pass it back as `sessionId` to continue
   *     providerSessionId: "native-id",    // the provider's own id, for tooling that drives the CLI directly
   *     messages: [...],        // The assistant's replies: the run's normalized `text` events
   *     tokens: {
   *       inputTokens: 150,
   *       outputTokens: 50,
   *       cacheReadTokens: 0,
   *       cacheCreationTokens: 0,
   *       totalTokens: 200
   *     },
   *     projectPath: "/path/to/project",
   *     branch: {               // Only if createBranch=true
   *       name: "feature/xyz",
   *       url: "https://github.com/owner/repo/tree/feature/xyz"
   *     } | { error: "..." },
   *     pullRequest: {          // Only if createPR=true
   *       number: 42,
   *       url: "https://github.com/owner/repo/pull/42"
   *     } | { error: "..." }
   *   }
   *
   * Error Response:
   *   HTTP Status: 400, 401, 404 (unknown sessionId), 409 (session already mid-run), 500
   *   Content-Type: application/json
   *   { success: false, error: "Error description" }
   *
   * ================================================================================================
   * EXAMPLES
   * ================================================================================================
   *
   * Example 1: Clone and process with auto-cleanup
   *   POST /api/agent
   *   { "githubUrl": "https://github.com/user/repo", "message": "Fix bug" }
   *
   * Example 2: Use existing project with custom branch and PR
   *   POST /api/agent
   *   {
   *     "projectPath": "/home/user/project",
   *     "message": "Add feature",
   *     "branchName": "feature/new-feature",
   *     "createPR": true
   *   }
   *
   * Example 3: Clone to specific path with auto-generated branch
   *   POST /api/agent
   *   {
   *     "githubUrl": "https://github.com/user/repo",
   *     "projectPath": "/tmp/work",
   *     "message": "Refactor code",
   *     "createBranch": true,
   *     "cleanup": false
   *   }
   */
  router.post('/', validateExternalApiKey, async (req: AgentRequest, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
    const { githubUrl, projectPath, message, model, githubToken, branchName } = body;
    // Transport input is typed here, before anything binds it to a query:
    // the lookup below runs outside the try, where a throw would be an
    // unhandled rejection.
    if (body.sessionId !== undefined && body.sessionId !== null && typeof body.sessionId !== 'string') {
      return res.status(400).json({ error: 'sessionId must be a string' });
    }
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null;
    const requestedProvider = body.provider === undefined || body.provider === null ? null : String(body.provider);
    const effort = typeof body.effort === 'string' && body.effort.trim()
      ? body.effort.trim()
      : undefined;

    // Parse stream and cleanup as booleans (handle string "true"/"false" from curl)
    const stream = body.stream === undefined ? true : (body.stream === true || body.stream === 'true');
    const cleanup = body.cleanup === undefined ? true : (body.cleanup === true || body.cleanup === 'true');

    // If branchName is provided, automatically enable createBranch
    const createBranch = branchName ? true : (body.createBranch === true || body.createBranch === 'true');
    const createPR = body.createPR === true || body.createPR === 'true';

    // Validate inputs
    if (!githubUrl && !projectPath) {
      return res.status(400).json({ error: 'Either githubUrl or projectPath is required' });
    }

    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'message is required' });
    }

    if (requestedProvider !== null && !AGENT_RUN_PROVIDERS.includes(requestedProvider as LLMProvider)) {
      return res.status(400).json({ error: 'provider must be "claude", "cursor", "codex", "opencode", or "antigravity"' });
    }

    // Validate GitHub branch/PR creation requirements
    // Allow branch/PR creation with projectPath as long as it has a GitHub remote
    if ((createBranch || createPR) && !githubUrl && !projectPath) {
      return res.status(400).json({ error: 'createBranch and createPR require either githubUrl or projectPath with a GitHub remote' });
    }

    let sessionRow: AgentSessionRow | null = null;
    if (sessionId) {
      sessionRow = sessionGateway.getSessionById(sessionId) ?? sessionGateway.getSessionByProviderSessionId(sessionId) ?? null;
      if (!sessionRow) {
        return res.status(404).json({ error: `Session "${sessionId}" was not found` });
      }
      if (requestedProvider !== null && requestedProvider !== sessionRow.provider) {
        return res.status(400).json({ error: `Session "${sessionRow.session_id}" belongs to provider "${sessionRow.provider}"` });
      }
      if (runRegistry.isProcessing(sessionRow.session_id)) {
        return res.status(409).json({ error: `Session "${sessionRow.session_id}" already has a run in progress` });
      }
    }
    const provider = sessionRow?.provider ?? requestedProvider ?? 'claude';
    const userId = Number(req.user?.id ?? 0);

    let finalProjectPath: string | null = null;
    let clonedProjectCreated = false;
    let sseWriter: SSEStreamWriter | null = null;
    let collectorWriter: ResponseCollector | null = null;
    let run: ReturnType<AgentRouterDependencies['runs']['startRun']> = null;

    try {
      // Determine the final project path
      if (githubUrl) {
        // Clone repository (to projectPath if provided, otherwise generate path)
        const tokenToUse = githubToken || githubTokensDb.getActiveGithubToken(userId);

        let targetPath: string;
        if (projectPath) {
          targetPath = String(projectPath);
        } else {
          // Generate a unique path for cloning
          const repoHash = crypto.createHash('md5').update(String(githubUrl) + Date.now()).digest('hex');
          targetPath = path.join(os.homedir(), '.claude', 'external-projects', repoHash);
        }

        const clonedProject = await cloneGitHubRepo(String(githubUrl).trim(), tokenToUse, targetPath);
        finalProjectPath = clonedProject.path;
        clonedProjectCreated = clonedProject.created;
      } else {
        // Use existing project path
        finalProjectPath = normalizeProjectPath(path.resolve(String(projectPath)));

        // Verify the path exists
        try {
          await fs.access(finalProjectPath);
        } catch {
          throw new Error(`Project path does not exist: ${finalProjectPath}`);
        }
      }

      finalProjectPath = normalizeProjectPath(finalProjectPath);

      if (sessionRow && sessionRow.project_path && normalizeProjectPath(sessionRow.project_path) !== finalProjectPath) {
        throw new Error(`Session "${sessionRow.session_id}" belongs to project ${sessionRow.project_path}, not ${finalProjectPath}`);
      }

      // Register project path in DB (or reuse existing active registration)
      const registrationResult = projectsDb.createProjectPath(finalProjectPath, null) as {
        outcome?: string;
        project?: unknown;
      };
      if (registrationResult?.outcome === 'active_conflict') {
        console.log('Project registration already exists for:', finalProjectPath);
      } else {
        console.log('Project registered:', registrationResult?.project);
      }

      const appSessionId = sessionRow
        ? sessionRow.session_id
        : sessionGateway.createAppSession(provider, finalProjectPath, message.trim()).sessionId;

      if (stream) {
        sseWriter = new SSEStreamWriter(res);
      } else {
        collectorWriter = new ResponseCollector();
      }
      const audience = sseWriter ?? collectorWriter!;
      run = runRegistry.startRun({
        appSessionId,
        provider: provider as LLMProvider,
        providerSessionId: sessionRow?.provider_session_id ?? null,
        connection: audience as unknown as Parameters<AgentRouterDependencies['runs']['startRun']>[0]['connection'],
        userId,
      });
      if (!run) {
        if (cleanup && githubUrl && clonedProjectCreated) {
          void cleanupProject(finalProjectPath, null);
        }
        return res.status(409).json({ error: `Session "${appSessionId}" already has a run in progress` });
      }

      if (stream) {
        // Set up SSE headers for streaming
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering
      }

      audience.send({
        type: 'status',
        message: githubUrl ? 'Repository cloned and session started' : 'Session started',
        projectPath: finalProjectPath
      });
      audience.send({ type: 'session-id', sessionId: appSessionId });

      const providerModels = AGENT_RUN_PROVIDERS.includes(provider as LLMProvider)
        ? await providerModelsService.getProviderModels(provider as LLMProvider)
        : null;
      const cursorDefaultModel = providerModels?.CUSTOM_MODELS_ONLY === true
        && providerModels.OPTIONS.some((option) => option.isCustom)
        ? providerModels.DEFAULT
        : undefined;

      // Enforce user's per-account overage/balance OFF guard before spawning a provider run.
      assertAccountOverageAllowed(provider as LLMProvider);

      // Start the appropriate session
      if (provider === 'claude') {
        console.log('🤖 Starting Claude SDK session');

        await queryClaudeSDK(message.trim(), {
          projectPath: finalProjectPath,
          cwd: finalProjectPath,
          sessionId: appSessionId,
          model: model || providerModels?.DEFAULT,
          effort,
          permissionMode: 'bypassPermissions'
        }, run.writer);

      } else if (provider === 'cursor') {
        console.log('🖱️ Starting Cursor CLI session');

        await spawnCursor(message.trim(), {
          projectPath: finalProjectPath,
          cwd: finalProjectPath,
          sessionId: appSessionId,
          model: model || cursorDefaultModel,
          skipPermissions: true
        }, run.writer);
      } else if (provider === 'codex') {
        console.log('🤖 Starting Codex SDK session');

        await queryCodex(message.trim(), {
          projectPath: finalProjectPath,
          cwd: finalProjectPath,
          sessionId: appSessionId,
          model: model || providerModels?.DEFAULT,
          effort,
          permissionMode: 'bypassPermissions'
        }, run.writer);
      } else if (provider === 'opencode') {
        console.log('Starting OpenCode CLI session');

        await spawnOpenCode(message.trim(), {
          projectPath: finalProjectPath,
          cwd: finalProjectPath,
          sessionId: appSessionId,
          model: model || providerModels?.DEFAULT,
          effort,
          permissionMode: 'bypassPermissions'
        }, run.writer);
      } else if (provider === 'antigravity') {
        if (!queryAntigravity) {
          throw new Error('Antigravity runtime is not configured');
        }
        console.log('🚀 Starting Antigravity session');

        await queryAntigravity(message.trim(), {
          projectPath: finalProjectPath,
          cwd: finalProjectPath,
          sessionId: appSessionId,
          model: model || providerModels?.DEFAULT,
          effort,
          permissionMode: 'bypassPermissions'
        }, run.writer);
      }

      const aborted = run.events.some((event) => event.kind === 'complete' && event.aborted === true);
      if (aborted) {
        audience.send({ type: 'status', message: 'Run aborted', aborted: true });
      }

      // Handle GitHub branch and PR creation after successful agent completion
      let branchInfo: Record<string, unknown> | null = null;
      let prInfo: Record<string, unknown> | null = null;

      if (!aborted && (createBranch || createPR)) {
        try {
          console.log('🔄 Starting GitHub branch/PR creation workflow...');

          ({ branchInfo, prInfo } = await createBranchAndPullRequest({
            token: githubToken || githubTokensDb.getActiveGithubToken(userId),
            githubUrl,
            projectPath: finalProjectPath,
            message,
            branchName,
            createBranch,
            createPR,
          }));

          if (stream && sseWriter) {
            if (branchInfo) {
              sseWriter.send({
                type: 'github-branch',
                branch: branchInfo
              });
            }
            if (prInfo) {
              sseWriter.send({
                type: 'github-pr',
                pullRequest: prInfo
              });
            }
          }

        } catch (error) {
          const errMessage = readErrorMessage(error);
          console.error('❌ GitHub branch/PR creation error:', error);

          if (stream && sseWriter) {
            sseWriter.send({
              type: 'github-error',
              error: errMessage
            });
          }
          if (!stream) {
            branchInfo = { error: errMessage };
            prInfo = { error: errMessage };
          }
        }
      }

      if (stream && sseWriter) {
        sseWriter.end();
      } else if (collectorWriter) {
        const assistantMessages = collectorWriter.getAssistantMessages();
        const tokenSummary = collectorWriter.getTotalTokens();

        const response: Record<string, unknown> = {
          success: !aborted,
          ...(aborted ? { aborted: true } : {}),
          sessionId: appSessionId,
          providerSessionId: run.writer.getSessionId(),
          messages: assistantMessages,
          tokens: tokenSummary,
          projectPath: finalProjectPath
        };

        if (branchInfo) {
          response.branch = branchInfo;
        }
        if (prInfo) {
          response.pullRequest = prInfo;
        }

        res.json(response);
      }

      if (cleanup && githubUrl && clonedProjectCreated && finalProjectPath) {
        const projectPathForCleanup = finalProjectPath;
        const sessionIdForCleanup = run.writer.getSessionId();
        setTimeout(() => {
          void cleanupProject(projectPathForCleanup, sessionIdForCleanup);
        }, 5000);
      }

    } catch (error) {
      const errMessage = readErrorMessage(error);
      console.error('❌ External session error:', error);

      if (finalProjectPath && cleanup && githubUrl && clonedProjectCreated) {
        const sessionIdForCleanup = run ? run.writer.getSessionId() : null;
        void cleanupProject(finalProjectPath, sessionIdForCleanup);
      }

      if (stream) {
        if (!sseWriter) {
          res.setHeader('Content-Type', 'text/event-stream');
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader('Connection', 'keep-alive');
          res.setHeader('X-Accel-Buffering', 'no');
          sseWriter = new SSEStreamWriter(res);
        }

        if (!res.writableEnded) {
          sseWriter.send({
            type: 'error',
            error: errMessage,
            message: `Failed: ${errMessage}`
          });
          sseWriter.end();
        }
      } else if (!res.headersSent) {
        res.status(500).json({
          success: false,
          error: errMessage
        });
      }
    } finally {
      if (run) {
        runRegistry.completeRunIfCurrent(run, { exitCode: 1 });
      }
    }
  });

  /**
   * GET /api/agent/overage-balances
   * Public API-key-protected endpoint exposing all 4 CLI providers' own balance/credits status and ON/OFF state.
   */
  router.get('/overage-balances', validateExternalApiKey, async (req: AgentRequest, res: Response) => {
    try {
      res.json(await agentConnectionsService.overageBalances(req.query.refresh === 'true'));
    } catch (error) {
      const statusCode = error instanceof AppError ? error.statusCode : 500;
      res.status(statusCode).json({ error: readErrorMessage(error) });
    }
  });

  /**
   * GET /api/agent/overage-balances/:id
   * Inspect one CLI account's own balance/credits & overage toggle state.
   */
  router.get('/overage-balances/:id', validateExternalApiKey, async (req: AgentRequest, res: Response) => {
    try {
      res.json(await agentConnectionsService.getOverageBalance(String(req.params.id), req.query.force === 'true'));
    } catch (error) {
      const statusCode = error instanceof AppError ? error.statusCode : 500;
      res.status(statusCode).json({ error: readErrorMessage(error) });
    }
  });

  /**
   * POST /api/agent/overage-balances/:id
   * Enable or disable running tasks with a CLI account's own balance/credits.
   */
  router.post('/overage-balances/:id', validateExternalApiKey, async (req: AgentRequest, res: Response) => {
    try {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : null;
      if (!body || typeof body.enabled !== 'boolean') {
        return res.status(400).json({ error: 'enabled (boolean) is required' });
      }
      const rawLimit = body.hardLimitDollars;
      if (rawLimit !== undefined && (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit) || rawLimit <= 0 || rawLimit > 2_147_483_647)) {
        return res.status(400).json({ error: 'hardLimitDollars must be a positive number' });
      }
      res.json(await agentConnectionsService.setOverageBalance(String(req.params.id), {
        enabled: body.enabled,
        ...(rawLimit !== undefined ? { hardLimitDollars: rawLimit } : {}),
      }));
    } catch (error) {
      const statusCode = error instanceof AppError ? error.statusCode : 500;
      res.status(statusCode).json({ error: readErrorMessage(error) });
    }
  });

  return router;
}
