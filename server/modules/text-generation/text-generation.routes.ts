import express from 'express';
import type { Request, Response } from 'express';

import { providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import { sessionsDb } from '@/modules/database/index.js';
import { broadcastSessionUpserted } from '@/modules/websocket/index.js';
import { AppError, asyncHandler } from '@/shared/utils.js';
import type { NormalizedMessage, ProviderRuntimeWriter } from '@/shared/types.js';

import { textGenerationService } from './text-generation.service.js';

type SideChatMessage = {
  role: 'user' | 'assistant';
  content: string;
};

const MAX_PARENT_CONTEXT_CHARS = 18_000;
const MAX_SIDE_HISTORY_MESSAGES = 20;

function formatParentMessagesExcerpt(messages: NormalizedMessage[], maxChars = MAX_PARENT_CONTEXT_CHARS): string {
  const relevant = messages
    .filter((msg) => (msg.kind === 'text' || msg.kind === 'error') && typeof msg.content === 'string' && msg.content.trim())
    .slice(-14);

  let excerpt = '';
  for (const msg of relevant) {
    const role = msg.role === 'user' ? 'User' : 'Assistant';
    const chunk = `[${role}]: ${String(msg.content).trim().slice(0, 2500)}\n\n`;
    if (excerpt.length + chunk.length > maxChars) {
      break;
    }
    excerpt += chunk;
  }
  return excerpt.trim();
}

function normalizeSideHistory(raw: unknown): SideChatMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is SideChatMessage => (
      Boolean(item)
      && typeof item === 'object'
      && ((item as Record<string, unknown>).role === 'user' || (item as Record<string, unknown>).role === 'assistant')
      && typeof (item as Record<string, unknown>).content === 'string'
      && Boolean(String((item as Record<string, unknown>).content).trim())
    ))
    .slice(-MAX_SIDE_HISTORY_MESSAGES)
    .map((item) => ({
      role: item.role,
      content: item.content.trim().slice(0, 8000),
    }));
}

async function runFallbackProviderSideChat(
  prompt: string,
  cwd: string | undefined,
  preferredProvider: string,
): Promise<{ text: string; model: string }> {
  const candidates: Array<'claude' | 'cursor'> = preferredProvider === 'cursor'
    ? ['cursor', 'claude']
    : ['claude', 'cursor'];

  const provider = candidates.find((candidate) => providerRuntimeService.hasRuntime(candidate));
  if (!provider) {
    throw new AppError(
      '尚未配置轻量文本模型，且当前无可用的一键侧聊引擎。请在「设置 → API → 轻量文本模型」中配置后重试。',
      { code: 'SIDE_CHAT_UNAVAILABLE', statusCode: 400 },
    );
  }

  let responseText = '';
  const writer: ProviderRuntimeWriter = {
    isWebSocketWriter: false,
    send: (data: unknown) => {
      try {
        const parsed = (typeof data === 'string' ? JSON.parse(data) : data) as Record<string, unknown>;
        if (parsed.kind === 'text' && typeof parsed.content === 'string') {
          responseText += parsed.content;
        } else if (parsed.kind === 'stream_delta' && typeof parsed.content === 'string') {
          responseText += parsed.content;
        } else if (parsed.type === 'cursor-output' && typeof parsed.output === 'string') {
          responseText += parsed.output;
        }
      } catch {
        // Ignore unparseable frames.
      }
    },
    setSessionId: () => {},
  };

  if (provider === 'claude') {
    await providerRuntimeService.getRunner('claude')(
      prompt,
      {
        cwd: cwd || process.cwd(),
        permissionMode: 'plan',
        model: 'haiku',
        toolsSettings: {
          allowedTools: ['Read', 'Glob', 'Grep'],
          disallowedTools: ['Bash', 'Edit', 'Write', 'NotebookEdit', 'Agent'],
          skipPermissions: false,
        },
      },
      writer,
    );
  } else {
    await providerRuntimeService.getRunner('cursor')(
      prompt,
      {
        cwd: cwd || process.cwd(),
        skipPermissions: false,
      },
      writer,
    );
  }

  const trimmed = responseText.trim();
  if (!trimmed) {
    throw new AppError('侧聊未收到回复，请配置轻量文本模型或稍后重试', {
      code: 'SIDE_CHAT_EMPTY',
      statusCode: 502,
    });
  }

  return { text: trimmed, model: provider === 'claude' ? 'claude (side)' : 'cursor (side)' };
}

const router = express.Router();

router.get(
  '/config',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({
      config: textGenerationService.getConfig(),
      connections: textGenerationService.listReusableConnections(),
    });
  }),
);

router.put(
  '/config',
  asyncHandler(async (req: Request, res: Response) => {
    const config = textGenerationService.updateConfig((req.body ?? {}) as Record<string, unknown>);
    res.json({ config });
  }),
);

router.post(
  '/test',
  asyncHandler(async (req: Request, res: Response) => {
    const patch = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : undefined;
    const result = await textGenerationService.testConnection(patch);
    res.json({ ok: true, ...result });
  }),
);

router.post(
  '/session-title',
  asyncHandler(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    const apply = body.apply !== false;
    let transcriptExcerpt = typeof body.transcriptExcerpt === 'string' ? body.transcriptExcerpt.trim() : '';

    if (!transcriptExcerpt && sessionId) {
      const history = await sessionsService.fetchHistory(sessionId, { limit: 12 });
      transcriptExcerpt = formatParentMessagesExcerpt(history.messages, 4000);
    }

    const generated = await textGenerationService.generateSessionTitle({
      sessionId: sessionId || undefined,
      transcriptExcerpt,
      apply,
    });

    if (!generated) {
      throw new AppError('轻量文本模型未启用会话标题生成，请先在「设置 → API → 轻量文本模型」中开启。', {
        code: 'TEXT_GEN_DISABLED',
        statusCode: 400,
      });
    }

    if (apply && sessionId) {
      void broadcastSessionUpserted(sessionId).catch(() => undefined);
    }

    res.json(generated);
  }),
);

router.post(
  '/polish-voice',
  asyncHandler(async (req: Request, res: Response) => {
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    const result = await textGenerationService.polishVoiceTranscript(text);
    res.json(result);
  }),
);

router.post(
  '/side-chat',
  asyncHandler(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) {
      throw new AppError('请输入侧聊问题', { code: 'SIDE_CHAT_MESSAGE_REQUIRED', statusCode: 400 });
    }

    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    const quotedText = typeof body.quotedText === 'string' ? body.quotedText.trim().slice(0, 6000) : '';
    const provider = typeof body.provider === 'string' ? body.provider.trim() : 'claude';
    const history = normalizeSideHistory(body.history);

    let parentExcerpt = '';
    let projectPath: string | undefined;
    if (sessionId) {
      const session = sessionsDb.getSessionById(sessionId);
      projectPath = session?.project_path ?? undefined;
      try {
        const loaded = await sessionsService.fetchHistory(sessionId, { limit: 14 });
        parentExcerpt = formatParentMessagesExcerpt(loaded.messages);
      } catch {
        // Side chat still works even when the parent session has no persisted transcript yet.
      }
    }

    const systemParts = [
      'You are answering a lightweight side-chat question alongside a main coding conversation.',
      'Be concise, direct, and technical. Answer in the same language as the user question.',
      'Do not pretend to edit files; focus on clear explanation, tradeoffs, and concrete answers that the user can optionally bring back into the main chat.',
    ];
    if (parentExcerpt) {
      systemParts.push(`\n<main_conversation_context>\n${parentExcerpt}\n</main_conversation_context>`);
    }
    if (quotedText) {
      systemParts.push(`\n<quoted_excerpt>\n${quotedText}\n</quoted_excerpt>`);
    }
    const systemPrompt = systemParts.join('\n');

    const messages: SideChatMessage[] = [...history, { role: 'user', content: message }];

    // Prefer the fast lightweight text model when enabled; otherwise fall back to an isolated read-only run.
    if (textGenerationService.isTaskEnabled('sideChat')) {
      const generated = await textGenerationService.generate({
        task: 'sideChat',
        systemPrompt,
        messages,
        maxTokens: 1600,
        temperature: 0.3,
        timeoutMs: 35_000,
      });
      if (generated) {
        res.json({ reply: generated.text, model: generated.model, source: 'light_text_gen' });
        return;
      }
    }

    const flatPrompt = [
      systemPrompt,
      '',
      ...messages.map((item) => `[${item.role === 'user' ? 'User' : 'Assistant'}]: ${item.content}`),
    ].join('\n');

    const fallback = await runFallbackProviderSideChat(flatPrompt, projectPath, provider);
    res.json({ reply: fallback.text, model: fallback.model, source: 'ephemeral_provider' });
  }),
);

function buildHeuristicFollowupSuggestion(lastAssistantText: string): string {
  const text = lastAssistantText.trim();
  const hasCjk = /[一-鿿]/.test(text);
  if (/FAIL|AssertionError|TypeError|SyntaxError|失败|报错|错误/i.test(text)) {
    return hasCjk ? '请帮我定位并修复上面的错误，然后重新运行验证。' : 'Fix the failing errors above and re-run verification.';
  }
  if (/plan|步骤|方案|建议|阶段|roadmap/i.test(text) && !/已完成|PASS|completed/i.test(text)) {
    return hasCjk ? '按这个方案直接开始实现，并补充对应测试。' : 'Proceed with implementing this plan and add tests.';
  }
  if (/test|spec|vitest|pytest|单测/i.test(text) && /PASS|通过/i.test(text)) {
    return hasCjk ? '帮我检查一下 git diff，确认没有遗漏后准备提交。' : 'Review the git diff for any issues and prepare a commit.';
  }
  if (/systemctl restart|重启/i.test(text)) {
    return hasCjk ? '请帮我执行重启并冒烟验证新接口是否生效。' : 'Restart the service and smoke-test the updated endpoints.';
  }
  if (/diff|修改|实现|已添加|updated|created/i.test(text)) {
    return hasCjk ? '帮我跑一下类型检查、lint 和相关单元测试验证改动。' : 'Run typecheck, lint, and relevant tests to verify the changes.';
  }
  return hasCjk ? '继续推进下一步并验证结果。' : 'Continue with the next step and verify the result.';
}

router.post(
  '/suggest-followup',
  asyncHandler(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const lastAssistantText = typeof body.lastAssistantText === 'string' ? body.lastAssistantText.trim().slice(-3000) : '';
    const lastUserText = typeof body.lastUserText === 'string' ? body.lastUserText.trim().slice(-800) : '';
    if (!lastAssistantText) {
      res.json({ suggestion: '', source: 'empty' });
      return;
    }

    if (textGenerationService.getConfig().enabled) {
      const generated = await textGenerationService.generate({
        task: 'sideChat',
        systemPrompt: 'Suggest ONE concise, natural next user prompt (<= 24 words or <= 38 Chinese characters) to send to a coding agent based on its last reply. Output ONLY the single prompt line with no quotes, markdown, or prefix. Match the language of the conversation.',
        messages: [
          ...(lastUserText ? [{ role: 'user' as const, content: `Previous user message:\n${lastUserText}` }] : []),
          { role: 'user', content: `Assistant last reply:\n${lastAssistantText}` },
        ],
        maxTokens: 90,
        temperature: 0.35,
        timeoutMs: 6_000,
      }).catch(() => null);

      const cleaned = generated?.text?.trim().replace(/^["'“”`]+|["'“”`]+$/g, '').split('\n')[0]?.trim();
      if (cleaned && cleaned.length >= 4 && cleaned.length <= 160) {
        res.json({ suggestion: cleaned, source: 'light_text_gen', model: generated?.model });
        return;
      }
    }

    res.json({
      suggestion: buildHeuristicFollowupSuggestion(lastAssistantText),
      source: 'heuristic',
    });
  }),
);

export default router;
