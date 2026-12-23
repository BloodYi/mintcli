import { createHash } from 'node:crypto';

import { textGenerationService } from './text-generation.service.js';

type FollowupSuggestion = {
  suggestion: string;
  source: 'light_text_gen' | 'heuristic';
  model?: string;
};

/** How many model-written suggestions are kept; the one unused for longest goes first. */
const MAX_KEPT_SUGGESTIONS = 200;

/**
 * Model-written suggestions by the exchange they were written for.
 *
 * Every page that opens a finished conversation asks for the suggestion again,
 * on every device, and each time used to be another call to the user's model.
 */
const keptSuggestions = new Map<string, Promise<FollowupSuggestion | null>>();

/** A fixed phrase that fits what the reply is about, in its language. */
function pickPhrase(lastAssistantText: string): string {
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

/** Asks the configured light text model; null when it gives nothing usable. */
async function askModel(
  lastAssistantText: string,
  lastUserText: string,
  fetchImpl?: typeof fetch,
): Promise<FollowupSuggestion | null> {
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
  }, fetchImpl).catch(() => null);

  const suggestion = generated?.text?.trim().replace(/^["'“”`]+|["'“”`]+$/g, '').split('\n')[0]?.trim();
  return suggestion && suggestion.length >= 4 && suggestion.length <= 160
    ? { suggestion, source: 'light_text_gen', model: generated?.model }
    : null;
}

/**
 * Suggests what the user might send next after a reply.
 *
 * Used by the `/suggest-followup` route for the chip above the composer. The
 * light text model writes the suggestion when it is switched on, once per
 * exchange; a fixed phrase stands in when it is off or gives no answer.
 */
export async function suggestFollowup(
  lastAssistantText: string,
  lastUserText: string,
  fetchImpl?: typeof fetch,
): Promise<FollowupSuggestion> {
  const config = textGenerationService.getConfig();
  if (config.enabled) {
    const key = createHash('sha256')
      .update(JSON.stringify([config.connectionId, config.baseUrl, config.model, lastUserText, lastAssistantText]))
      .digest('base64');
    const asked = keptSuggestions.get(key) ?? askModel(lastAssistantText, lastUserText, fetchImpl);
    keptSuggestions.delete(key);
    keptSuggestions.set(key, asked);
    if (keptSuggestions.size > MAX_KEPT_SUGGESTIONS) {
      keptSuggestions.delete(keptSuggestions.keys().next().value as string);
    }

    const written = await asked;
    if (written) {
      return written;
    }
    // A model that failed once may answer the next time.
    keptSuggestions.delete(key);
  }

  return { suggestion: pickPhrase(lastAssistantText), source: 'heuristic' };
}
