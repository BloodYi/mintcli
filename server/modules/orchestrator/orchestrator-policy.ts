import type { LLMProvider, NormalizedMessage } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export type DelegatedTaskRole =
  | 'general'
  | 'implementation'
  | 'research'
  | 'review'
  | 'design'
  | 'test';

export type DelegatedTaskIsolation = 'shared' | 'worktree';

export type DelegatedTaskMode = 'async' | 'wait';

export type DelegatedTaskStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type OrchestratorConfig = {
  enabled: boolean;
  maxConcurrencyPerParent: number;
  maxDepth: number;
  defaultWaitTimeoutSec: number;
  autoCleanupWorktrees: boolean;
  autoWakeParentOnQuestion: boolean;
};

export type DelegatedTaskRecord = {
  id: string;
  parentSessionId: string;
  childSessionId: string;
  rootSessionId: string;
  provider: LLMProvider;
  connectionId: string | null;
  connectionName: string | null;
  model: string | null;
  effort: string | null;
  role: DelegatedTaskRole;
  title: string;
  taskPrompt: string;
  isolation: DelegatedTaskIsolation;
  worktreePath: string | null;
  branchName: string | null;
  permissionMode: string;
  mode: DelegatedTaskMode;
  status: DelegatedTaskStatus;
  depth: number;
  resultSummary: string | null;
  error: string | null;
  wakeupSent: boolean;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export const DEFAULT_ORCHESTRATOR_CONFIG: OrchestratorConfig = {
  enabled: true,
  maxConcurrencyPerParent: 4,
  maxDepth: 1,
  defaultWaitTimeoutSec: 300,
  autoCleanupWorktrees: false,
  autoWakeParentOnQuestion: true,
};

export const DELEGATED_TASK_ROLES: readonly DelegatedTaskRole[] = [
  'general',
  'implementation',
  'research',
  'review',
  'design',
  'test',
] as const;

export const SUPPORTED_ORCHESTRATOR_PROVIDERS: readonly LLMProvider[] = [
  'claude',
  'codex',
  'antigravity',
  'cursor',
  'opencode',
] as const;

const PERMISSION_MODE_RANKS: Record<string, number> = {
  plan: 0,
  default: 1,
  acceptEdits: 2,
  auto: 3,
  bypassPermissions: 4,
};

export function normalizeOrchestratorConfig(
  raw?: Partial<OrchestratorConfig> | null,
): OrchestratorConfig {
  const maxConcurrency = Number(raw?.maxConcurrencyPerParent);
  const maxDepth = Number(raw?.maxDepth);
  const waitTimeout = Number(raw?.defaultWaitTimeoutSec);

  return {
    enabled: raw?.enabled === undefined ? DEFAULT_ORCHESTRATOR_CONFIG.enabled : Boolean(raw.enabled),
    maxConcurrencyPerParent: Number.isFinite(maxConcurrency)
      ? Math.min(12, Math.max(1, Math.round(maxConcurrency)))
      : DEFAULT_ORCHESTRATOR_CONFIG.maxConcurrencyPerParent,
    maxDepth: Number.isFinite(maxDepth)
      ? Math.min(4, Math.max(1, Math.round(maxDepth)))
      : DEFAULT_ORCHESTRATOR_CONFIG.maxDepth,
    defaultWaitTimeoutSec: Number.isFinite(waitTimeout)
      ? Math.min(600, Math.max(15, Math.round(waitTimeout)))
      : DEFAULT_ORCHESTRATOR_CONFIG.defaultWaitTimeoutSec,
    autoCleanupWorktrees: raw?.autoCleanupWorktrees === true,
    autoWakeParentOnQuestion:
      raw?.autoWakeParentOnQuestion === undefined
        ? DEFAULT_ORCHESTRATOR_CONFIG.autoWakeParentOnQuestion
        : Boolean(raw.autoWakeParentOnQuestion),
  };
}

export function normalizeDelegatedTaskRole(value?: string | null): DelegatedTaskRole {
  if (!value) return 'general';
  const normalized = value.trim().toLowerCase();
  return (DELEGATED_TASK_ROLES as readonly string[]).includes(normalized)
    ? (normalized as DelegatedTaskRole)
    : 'general';
}

export function permissionModeRank(mode: string): number {
  return PERMISSION_MODE_RANKS[mode] ?? PERMISSION_MODE_RANKS.default;
}

/**
 * Resolves the child session's permission mode while enforcing the parent ceiling:
 * - Child mode may NEVER be broader than the parent session's permission mode.
 * - When inheriting, if the target provider does not support the parent's exact
 *   mode, step down to the broadest supported mode whose rank <= parent's rank.
 * - When explicitly requested, refuse unsupported modes or escalations.
 */
export function resolveChildPermissionMode(input: {
  parentMode?: string | null;
  requestedMode?: string | null;
  supportedModes: readonly string[];
  targetProvider: string;
}): string {
  const parentMode = input.parentMode && input.parentMode in PERMISSION_MODE_RANKS
    ? input.parentMode
    : 'default';
  const parentRank = permissionModeRank(parentMode);
  const requestedRaw = input.requestedMode?.trim();
  const inherited = !requestedRaw || requestedRaw === 'inherit';

  if (!inherited) {
    if (!(requestedRaw in PERMISSION_MODE_RANKS)) {
      throw new AppError(
        `Unknown permissionMode "${requestedRaw}". Allowed values: inherit, plan, default, acceptEdits, auto, bypassPermissions.`,
        { code: 'INVALID_PERMISSION_MODE', statusCode: 400 },
      );
    }

    if (permissionModeRank(requestedRaw) > parentRank) {
      throw new AppError(
        `Child permissionMode "${requestedRaw}" is broader than parent session mode "${parentMode}". Permission escalation is not allowed.`,
        { code: 'PERMISSION_ESCALATION_DENIED', statusCode: 403 },
      );
    }

    if (input.supportedModes.length > 0 && !input.supportedModes.includes(requestedRaw)) {
      throw new AppError(
        `Provider "${input.targetProvider}" does not support permissionMode "${requestedRaw}". Supported modes: ${input.supportedModes.join(', ')}.`,
        { code: 'UNSUPPORTED_PERMISSION_MODE', statusCode: 400 },
      );
    }

    return requestedRaw;
  }

  if (input.supportedModes.length === 0 || input.supportedModes.includes(parentMode)) {
    return parentMode;
  }

  const eligible = input.supportedModes
    .filter((mode) => mode in PERMISSION_MODE_RANKS && permissionModeRank(mode) <= parentRank)
    .sort((left, right) => permissionModeRank(right) - permissionModeRank(left));

  if (eligible.length === 0) {
    throw new AppError(
      `Provider "${input.targetProvider}" does not offer a permission mode within the parent ceiling "${parentMode}" (supported: ${input.supportedModes.join(', ')}).`,
      { code: 'PERMISSION_CEILING_UNSATISFIED', statusCode: 403 },
    );
  }

  return eligible[0];
}

export function deriveTaskTitle(taskPrompt: string, explicitTitle?: string | null): string {
  const custom = explicitTitle?.trim();
  if (custom) {
    return custom.slice(0, 80);
  }
  const firstLine = taskPrompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || 'Delegated Subagent Task';
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
}

export function buildWorktreeBranchName(title: string, taskId: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'task';
  const shortId = taskId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'sub';
  return `subagent/${slug}-${shortId}`;
}

export function buildDelegatedTaskPrompt(input: {
  task: string;
  role: DelegatedTaskRole;
  title: string;
  worktreePath?: string | null;
  branchName?: string | null;
}): string {
  const headerLines: string[] = [];
  if (input.role !== 'general') {
    headerLines.push(`Act as the ${input.role} sub-agent for this delegated task.`);
  } else {
    headerLines.push('You are running as a delegated sub-agent spawned by a parent session.');
  }
  if (input.worktreePath && input.branchName) {
    headerLines.push(
      `You are working inside an isolated git worktree at "${input.worktreePath}" on branch "${input.branchName}".`,
    );
  }
  headerLines.push(
    'Complete the task thoroughly and conclude with a concise, actionable summary of findings, files modified, and verification results so the parent agent can integrate your work.',
  );

  return `${headerLines.join('\n')}\n\n${input.task.trim()}`;
}

export function buildParentWakeupPrompt(record: DelegatedTaskRecord): string {
  const lines = [
    `[Sub-agent ${record.status.toUpperCase()}]`,
    `Task ID: ${record.id}`,
    `Title: ${record.title}`,
    `Provider: ${record.provider}${record.connectionName ? ` [${record.connectionName}]` : ''}${record.model ? ` (${record.model})` : ''}`,
    `Role: ${record.role}`,
    `Child Session ID: ${record.childSessionId}`,
  ];
  if (record.worktreePath && record.branchName) {
    lines.push(`Worktree: ${record.worktreePath} (branch: ${record.branchName})`);
  }
  if (record.error) {
    lines.push('', 'Error:', record.error);
  }
  if (record.resultSummary) {
    lines.push('', 'Sub-agent Result:', record.resultSummary);
  }
  lines.push(
    '',
    'Review the sub-agent outcome above and continue the user\'s main task (or call task_send / task_status if further follow-up is needed).',
  );
  return lines.join('\n');
}

const INTERACTIVE_QUESTION_TOOLS = new Set([
  'AskUserQuestion',
  'ask_user_question',
  'request_user_input',
]);

export function isInteractiveQuestionTool(toolName?: string | null): boolean {
  if (!toolName) return false;
  return INTERACTIVE_QUESTION_TOOLS.has(toolName.trim());
}

type QuestionItem = {
  question?: string;
  header?: string;
  options?: Array<{ label?: string; description?: string }>;
  multiSelect?: boolean;
};

export function extractQuestionItems(input: unknown): QuestionItem[] {
  if (!input || typeof input !== 'object') return [];
  const raw = (input as { questions?: unknown }).questions;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is QuestionItem => Boolean(item && typeof item === 'object'));
}

function invalidAnswer(message: string): never {
  throw new AppError(message, { code: 'INVALID_QUESTION_ANSWERS', statusCode: 400 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// A wake-up notification is not evidence that a question is still pending.
export function findLiveQuestion(pending: unknown[], sessionId: string, requestId: string) {
  const matches = pending.filter(isRecord).filter(item => item.requestId === requestId);
  if (!matches.length) return null;
  const question = matches[0];
  const toolName = question.toolName;
  if (matches.length !== 1 || question.sessionId !== sessionId ||
      typeof toolName !== 'string' || !isInteractiveQuestionTool(toolName)) {
    invalidAnswer('Expected one live question belonging to the child session.');
  }
  return { toolName, input: question.input };
}

export function buildQuestionAnswersInput(
  originalInput: unknown,
  answers?: Record<string, string>,
  answerText?: string,
): Record<string, unknown> {
  if (!isRecord(originalInput) || !Array.isArray(originalInput.questions) || !originalInput.questions.length)
    invalidAnswer('The original questions are required.');
  const keys = Array.from(originalInput.questions, (item: unknown) => {
    if (!isRecord(item) || typeof item.question !== 'string' || !item.question.trim())
      invalidAnswer('Each question requires nonempty text.');
    return item.question;
  });
  if (new Set(keys.map(key => key.trim())).size !== keys.length)
    invalidAnswer('Duplicate question text cannot be answered unambiguously.');

  if (answerText !== undefined) {
    if (keys.length !== 1 || answers !== undefined || typeof answerText !== 'string' || !answerText.trim())
      invalidAnswer('Use answerText alone for a single question.');
    return { ...originalInput, answers: { [keys[0]]: answerText.trim() } };
  }
  if (!isRecord(answers) || Object.keys(answers).length !== keys.length)
    invalidAnswer('Supply one answer per question using the exact question text.');
  const entries = keys.map(key => {
    const value = answers[key];
    if (!Object.hasOwn(answers, key) || typeof value !== 'string' || !value.trim())
      invalidAnswer('Missing or invalid answer.');
    return [key, value.trim()];
  });
  return { ...originalInput, answers: Object.fromEntries(entries) };
}

export function buildParentQuestionWakeupPrompt(input: {
  task: DelegatedTaskRecord;
  requestId: string;
  toolName: string;
  toolInput: unknown;
}): string {
  const lines = [
    '[Sub-agent QUESTION — Action Needed]',
    `Task ID: ${input.task.id}`,
    `Title: ${input.task.title}`,
    `Provider: ${input.task.provider}${input.task.connectionName ? ` [${input.task.connectionName}]` : ''}${input.task.model ? ` (${input.task.model})` : ''}`,
    `Child Session ID: ${input.task.childSessionId}`,
    `Request ID: ${input.requestId}`,
    `Tool: ${input.toolName}`,
  ];

  const questions = extractQuestionItems(input.toolInput);
  if (questions.length > 0) {
    lines.push('', 'Questions asked by the sub-agent:');
    questions.forEach((q, idx) => {
      const title = q.header ? `[${q.header}] ` : '';
      lines.push(`${idx + 1}. ${title}${q.question || '(question)'}`);
      if (Array.isArray(q.options) && q.options.length > 0) {
        q.options.forEach((opt, optIdx) => {
          const desc = opt.description ? ` — ${opt.description}` : '';
          lines.push(`   ${optIdx + 1}) ${opt.label || ''}${desc}`);
        });
      }
    });
  } else if (input.toolInput !== undefined) {
    lines.push('', 'Question Payload:', JSON.stringify(input.toolInput, null, 2).slice(0, 2000));
  }

  lines.push(
    '',
    `The sub-agent is blocked waiting for an answer. If the answer follows directly from the user's instructions or codebase context, call \`task_answer_question\` with taskId="${input.task.id}", requestId="${input.requestId}", and \`answers\` (mapping each exact question string to your chosen answer) or, for a single question only, \`answerText\`.`,
    'If the question genuinely depends on the user\'s personal preference or an ambiguous product decision, ask the user first and then answer the sub-agent once they reply. If the user already answered directly in the UI, `task_answer_question` will report that it is no longer pending.',
  );

  return lines.join('\n');
}

const MAX_SUMMARY_CHARS = 6_000;

export function extractAssistantSummaryFromMessages(messages: readonly NormalizedMessage[]): string | null {
  if (!messages || messages.length === 0) {
    return null;
  }

  // Focus on messages after the last user turn so multi-turn follow-ups return the latest answer.
  let startIndex = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') {
      startIndex = index + 1;
      break;
    }
  }

  const slice = messages.slice(startIndex);
  const assistantTexts: string[] = [];
  const streamChunks: string[] = [];

  for (const message of slice) {
    if (message.kind === 'text' && message.role === 'assistant' && typeof message.content === 'string') {
      const trimmed = message.content.trim();
      if (trimmed) {
        assistantTexts.push(trimmed);
      }
    } else if (message.kind === 'stream_delta' && typeof message.delta === 'string') {
      streamChunks.push(message.delta);
    }
  }

  const combined = assistantTexts.length > 0
    ? assistantTexts.join('\n\n')
    : streamChunks.join('').trim();

  if (!combined) {
    return null;
  }

  if (combined.length <= MAX_SUMMARY_CHARS) {
    return combined;
  }

  return `${combined.slice(0, MAX_SUMMARY_CHARS - 20).trimEnd()}\n\n...[truncated]`;
}
