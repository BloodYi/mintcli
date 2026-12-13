import { ExternalLink, HelpCircle, ShieldAlert } from 'lucide-react';

import { formatToolInputForDisplay } from '@/modules/chat/utils/chatPermissions';
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRequest,
  ConfirmationTitle,
} from '@/modules/chat/composer/Confirmation';
import { AskUserQuestionPanel } from '@/modules/chat/tools/InteractiveRenderers/AskUserQuestionPanel';
import type { ChildPendingApproval } from '@/modules/chat/orchestrator/types';

type ChildApprovalsBannerProps = {
  approvals: ChildPendingApproval[];
  onResolve: (requestId: string, decision: { allow: boolean; updatedInput?: unknown; message?: string }) => void;
  onOpenSession?: (sessionId: string) => void;
};

/**
 * Bubbles pending tool permission requests from background delegated sub-agents
 * right above the parent session's composer so the user can approve or deny
 * without losing context.
 */
export default function ChildApprovalsBanner({
  approvals,
  onResolve,
  onOpenSession,
}: ChildApprovalsBannerProps) {
  if (approvals.length === 0) {
    return null;
  }

  return (
    <div className="mx-auto mb-3 max-w-[var(--mint-chat-max-width,54.25rem)] space-y-2">
      {approvals.map((approval) => {
        const isQuestion = approval.isQuestion || approval.toolName === 'AskUserQuestion';
        const hasStructuredQuestions =
          isQuestion
          && Boolean(approval.input && typeof approval.input === 'object' && Array.isArray((approval.input as { questions?: unknown }).questions));
        const rawInput = formatToolInputForDisplay(approval.input);
        return (
          <Confirmation key={approval.requestId} approval="pending">
            <ConfirmationTitle className="flex items-start gap-3">
              {isQuestion ? (
                <HelpCircle className="mt-0.5 h-4 w-4 shrink-0 text-indigo-500" />
              ) : (
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
              )}
              <ConfirmationRequest>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={
                      isQuestion
                        ? 'rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-indigo-600 dark:text-indigo-400'
                        : 'rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-amber-600 dark:text-amber-400'
                    }
                  >
                    {isQuestion ? '子代理提问' : '子代理审批'} · {approval.childProvider}
                  </span>
                  <span className="font-medium text-foreground">{approval.childTitle}</span>
                  {isQuestion ? (
                    <span className="text-muted-foreground">
                      {approval.parentWoken ? '已自动唤醒父会话代答，您也可以直接回答' : '正在等待回答'}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">
                      请求调用 <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{approval.toolName}</code>
                    </span>
                  )}
                </div>
              </ConfirmationRequest>
            </ConfirmationTitle>

            {hasStructuredQuestions ? (
              <div className="mt-2">
                <AskUserQuestionPanel
                  request={{
                    requestId: approval.requestId,
                    toolName: approval.toolName,
                    input: approval.input,
                    sessionId: approval.childSessionId,
                  }}
                  onDecision={(reqId, decision) => {
                    const id = Array.isArray(reqId) ? reqId[0] : reqId;
                    if (id) {
                      onResolve(id, {
                        allow: decision.allow !== false,
                        updatedInput: decision.updatedInput,
                        message: decision.message,
                      });
                    }
                  }}
                />
              </div>
            ) : (
              <>
                {rawInput && (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                      查看子代理工具参数
                    </summary>
                    <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-md border bg-muted/50 p-2 text-xs text-muted-foreground">
                      {rawInput}
                    </pre>
                  </details>
                )}

                <ConfirmationActions>
                  {onOpenSession && (
                    <ConfirmationAction
                      variant="outline"
                      onClick={() => onOpenSession(approval.childSessionId)}
                    >
                      <ExternalLink className="mr-1 inline h-3 w-3" />
                      打开子会话
                    </ConfirmationAction>
                  )}
                  <ConfirmationAction
                    variant="outline"
                    onClick={() => onResolve(approval.requestId, { allow: false, message: 'User denied sub-agent tool use' })}
                  >
                    拒绝
                  </ConfirmationAction>
                  <ConfirmationAction
                    variant="default"
                    onClick={() => onResolve(approval.requestId, { allow: true })}
                  >
                    允许一次
                  </ConfirmationAction>
                </ConfirmationActions>
              </>
            )}
          </Confirmation>
        );
      })}
    </div>
  );
}
