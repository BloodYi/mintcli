import React from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlertIcon } from 'lucide-react';

import type { PendingPermissionRequest } from '@/shared/types';
import { buildClaudeToolPermissionEntry, formatToolInputForDisplay } from '@/modules/chat/utils/chatPermissions';
import { getClaudeSettings } from '@/modules/chat/utils/chatStorage';
import { getPermissionPanel, registerPermissionPanel } from '@/modules/chat/tools/configs/permissionPanelRegistry';
import { AskUserQuestionPanel } from '@/modules/chat/tools/InteractiveRenderers/AskUserQuestionPanel';
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRequest,
  ConfirmationTitle,
} from '@/modules/chat/composer/Confirmation';

registerPermissionPanel('AskUserQuestion', AskUserQuestionPanel);

type PermissionRequestsBannerProps = {
  pendingPermissionRequests: PendingPermissionRequest[];
  handlePermissionDecision: (
    requestIds: string | string[],
    decision: { allow?: boolean; message?: string; rememberEntry?: string | null; updatedInput?: unknown },
  ) => void;
  handleGrantToolPermission: (suggestion: { entry: string; toolName: string }) => { success: boolean };
};

type Target = { id: string; input: string; label: string };

function targetLabel(request: PendingPermissionRequest) {
  const input = request.input;
  if (input && typeof input === 'object' && 'file_path' in input && typeof input.file_path === 'string') {
    return input.file_path;
  }
  return '';
}

function BatchApproval({ targets, decide }: {
  targets: Target[];
  decide: PermissionRequestsBannerProps['handlePermissionDecision'];
}) {
  const [review, setReview] = React.useState<Target[] | null>(null);
  if (!review) {
    return <button type="button" className="self-start text-sm underline" onClick={() => setReview(targets)}>
      查看匹配的 {targets.length} 项
    </button>;
  }
  // Confirm only the inputs displayed when review began, even if more arrive.
  const changed = review.some(old => !targets.some(item => item.id === old.id && item.input === old.input));
  return (
    <div className="min-w-0 space-y-2 rounded border p-2 text-sm">
      <ol className="max-h-48 list-inside list-decimal overflow-auto" aria-label="待批量批准的目标">
        {review.map(item => <li key={item.id} className="break-all">
          {item.label || '请求'} · {item.id}
          <details open={!item.label}>
            <summary className="cursor-pointer">完整输入</summary>
            <pre className="whitespace-pre-wrap">{item.input || '无输入'}</pre>
          </details>
        </li>)}
      </ol>
      {changed && <p role="alert">请求已变化，请取消后重新核对。</p>}
      <button type="button" className="mr-3 underline" onClick={() => setReview(null)}>取消</button>
      <button type="button" className="underline disabled:opacity-50" disabled={changed}
        onClick={() => decide(review.map(item => item.id), { allow: true })}>
        确认仅本次批准以上 {review.length} 项
      </button>
    </div>
  );
}

/**
 * Rendered by chat's ChatComposer above the input to surface pending tool
 * permission requests and their allow/deny/remember actions.
 */
export default function PermissionRequestsBanner({
  pendingPermissionRequests,
  handlePermissionDecision,
  handleGrantToolPermission,
}: PermissionRequestsBannerProps) {
  const { t } = useTranslation();
  // Filter out plan tool requests — they are handled inline by PlanDisplay
  const filteredRequests = pendingPermissionRequests.filter(
    (r) => r.toolName !== 'ExitPlanMode' && r.toolName !== 'exit_plan_mode'
  );

  if (!filteredRequests.length) {
    return null;
  }

  // Format long tool inputs once, then group only generic requests from the same session.
  const groups = new Map<string, Target[]>();
  const cards = filteredRequests.map(request => {
    const CustomPanel = getPermissionPanel(request.toolName);
    const rawInput = CustomPanel ? '' : formatToolInputForDisplay(request.input);
    const permissionEntry = CustomPanel ? null : buildClaudeToolPermissionEntry(request.toolName, rawInput);
    const key = JSON.stringify([request.sessionId, request.toolName, permissionEntry]);
    const matches = groups.get(key) ?? [];
    if (permissionEntry) {
      matches.push({ id: request.requestId, input: rawInput, label: targetLabel(request) });
      groups.set(key, matches);
    }
    return { request, CustomPanel, rawInput, permissionEntry, matches };
  });

  return (
    <div className="mb-3 max-h-[50dvh] space-y-2 overflow-y-auto">
      {cards.map(({ request, CustomPanel, rawInput, permissionEntry, matches }) => {
        if (CustomPanel) {
          return (
            <CustomPanel
              key={request.requestId}
              request={request}
              onDecision={handlePermissionDecision}
            />
          );
        }

        const alreadyAllowed = permissionEntry && getClaudeSettings().allowedTools.includes(permissionEntry);

        return (
          <Confirmation key={request.requestId} approval="pending">
            <ConfirmationTitle className="flex items-start gap-3">
              <ShieldAlertIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
              <ConfirmationRequest>
                <div>
                  <span className="font-medium text-foreground">Permission required</span>
                  <span className="ml-2 text-muted-foreground">
                    Tool: <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{request.toolName}</code>
                  </span>
                </div>
                {permissionEntry && (
                  <div className="mt-1 text-xs text-muted-foreground">
                    保存后，未来自动允许{request.toolName === 'Bash' ? '匹配规则的命令' : '该工具的所有输入'}： <code className="rounded bg-muted px-1 py-0.5 text-xs">{permissionEntry}</code>
                  </div>
                )}
              </ConfirmationRequest>
            </ConfirmationTitle>

            {rawInput && (
              <details className="mt-2">
                <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                  View tool input
                </summary>
                <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md border bg-muted/50 p-2 text-xs text-muted-foreground">
                  {rawInput}
                </pre>
              </details>
            )}

            {matches.length > 1 && matches[0].id === request.requestId && (
              <BatchApproval targets={matches} decide={handlePermissionDecision} />
            )}
            <ConfirmationActions className="flex-wrap">
              <ConfirmationAction
                variant="outline"
                onClick={() => handlePermissionDecision(request.requestId, { allow: false, message: t('chat:misc.userDeniedTool') })}
              >
                Deny
              </ConfirmationAction>
              <ConfirmationAction
                variant="outline"
                onClick={() => {
                  if (permissionEntry && !alreadyAllowed) {
                    handleGrantToolPermission({ entry: permissionEntry, toolName: request.toolName });
                  }
                  handlePermissionDecision(request.requestId, { allow: true, rememberEntry: permissionEntry });
                }}
                disabled={!permissionEntry}
              >
                {alreadyAllowed ? '允许当前项（规则已保存）' : '允许当前项并保存未来规则'}
              </ConfirmationAction>
              <ConfirmationAction
                variant="default"
                onClick={() => handlePermissionDecision(request.requestId, { allow: true })}
              >
                Allow once
              </ConfirmationAction>
            </ConfirmationActions>
          </Confirmation>
        );
      })}
    </div>
  );
}
