import express from 'express';

import { acpClientService } from '@/modules/acp/index.js';
import { secretRequestsService } from '@/modules/secrets/index.js';
import { buildSandboxedHtmlDocument } from '@/modules/visual-tools/index.js';
import { AppError } from '@/shared/utils.js';
import type { LLMProvider } from '@/shared/types.js';

import { orchestratorService, type OrchestratorSessionScope } from './orchestrator.service.js';

const router = express.Router();

type AuthenticatedMcpRequest = express.Request & {
  orchestratorScope?: OrchestratorSessionScope;
};

function readBearerToken(header: unknown): string | null {
  if (typeof header !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(\S.*)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

router.use((req: AuthenticatedMcpRequest, res, next) => {
  const token = readBearerToken(req.headers.authorization) || String(req.headers['x-orchestrator-mcp-token'] || '');
  const scope = orchestratorService.resolveSessionToken(token);
  if (!scope) {
    res.status(401).json({ success: false, error: 'Invalid or expired Orchestrator MCP session token.' });
    return;
  }
  req.orchestratorScope = scope;
  next();
});

router.post('/tools/:toolName', async (req: AuthenticatedMcpRequest, res) => {
  try {
    const scope = req.orchestratorScope!;
    const input = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const toolName = req.params.toolName;
    let result: unknown;

    switch (toolName) {
      case 'orchestrator_capabilities':
        result = await orchestratorService.getCapabilities(scope);
        break;
      case 'delegate_task':
        result = await orchestratorService.delegateTask(scope, {
          provider: typeof input.provider === 'string' && input.provider.trim()
            ? (input.provider.trim() as LLMProvider | 'api')
            : undefined,
          connectionId: typeof input.connectionId === 'string' ? input.connectionId : undefined,
          task: String(input.task || ''),
          title: typeof input.title === 'string' ? input.title : undefined,
          model: typeof input.model === 'string' ? input.model : undefined,
          effort: typeof input.effort === 'string' ? input.effort : undefined,
          role: typeof input.role === 'string' ? input.role : undefined,
          isolation: input.isolation === 'worktree' ? 'worktree' : 'shared',
          mode: input.mode === 'wait' ? 'wait' : 'async',
          permissionMode: typeof input.permissionMode === 'string' ? input.permissionMode : undefined,
          timeoutSec: typeof input.timeoutSec === 'number' ? input.timeoutSec : undefined,
        });
        break;
      case 'task_status':
        result = await orchestratorService.getTaskStatus(
          String(input.taskId || ''),
          scope.parentSessionId,
        );
        break;
      case 'task_send':
        result = await orchestratorService.sendToTask(scope, {
          taskId: String(input.taskId || ''),
          message: String(input.message || ''),
          mode: input.mode === 'wait' ? 'wait' : 'async',
          timeoutSec: typeof input.timeoutSec === 'number' ? input.timeoutSec : undefined,
        });
        break;
      case 'task_cancel':
        result = await orchestratorService.cancelTask(String(input.taskId || ''), {
          parentSessionId: scope.parentSessionId,
          reason: typeof input.reason === 'string' ? input.reason : undefined,
        });
        break;
      case 'task_answer_question':
        result = orchestratorService.answerChildQuestion(scope, {
          taskId: String(input.taskId || ''),
          requestId: String(input.requestId || ''),
          answers:
            input.answers && typeof input.answers === 'object' && !Array.isArray(input.answers)
              ? (input.answers as Record<string, string>)
              : undefined,
          answerText: typeof input.answerText === 'string' ? input.answerText : undefined,
        });
        break;
      case 'html_render':
        result = buildSandboxedHtmlDocument({
          title: typeof input.title === 'string' ? input.title : undefined,
          html: typeof input.html === 'string' ? input.html : '',
          height: typeof input.height === 'number' ? input.height : undefined,
          projectPath: scope.projectPath,
          localImages:
            input.localImages && typeof input.localImages === 'object' && !Array.isArray(input.localImages)
              ? (input.localImages as Record<string, string>)
              : undefined,
        });
        break;
      case 'request_secret':
        result = await secretRequestsService.requestSecret({
          sessionId: scope.parentSessionId,
          label: typeof input.label === 'string' ? input.label : '',
          description: typeof input.description === 'string' ? input.description : undefined,
          deliveryMode: input.deliveryMode === 'direct' ? 'direct' : 'file',
          envVarName: typeof input.envVarName === 'string' ? input.envVarName : undefined,
          timeoutSec: typeof input.timeoutSec === 'number' ? input.timeoutSec : undefined,
        });
        break;
      case 'delegate_acp':
        result = await acpClientService.runAgent({
          agentId: String(input.agentId || ''),
          cwd: scope.projectPath || process.cwd(),
          prompt: String(input.prompt || ''),
          autoApprovePermissions: scope.permissionMode === 'bypassPermissions' || scope.permissionMode === 'auto',
          timeoutSec: typeof input.timeoutSec === 'number' ? input.timeoutSec : undefined,
        });
        break;
      default:
        res.status(404).json({ success: false, error: `Unknown Orchestrator MCP tool "${toolName}".` });
        return;
    }

    res.json({ success: true, data: result });
  } catch (error) {
    const status = error instanceof AppError ? error.statusCode : 400;
    res.status(status).json({
      success: false,
      error: error instanceof Error ? error.message : 'Orchestrator MCP tool failed.',
    });
  }
});

export default router;
