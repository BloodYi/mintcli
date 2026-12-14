// Internal only. The caller must first authorize the requested connection for
// the current principal and supply its trusted, per-connection model list.
// Never use client-provided metadata or an instance-wide list as a grant.
type ConnectionGrant = {
  authorized: true;
  connectionId: string;
  agent: 'claude' | 'antigravity' | 'codex' | 'chat';
  models: readonly string[];
  defaultModel?: string;
};

type Selection = { connectionId: string; provider?: string; model?: string };

export function validateConnectionSelection(selection: Selection, grant?: ConnectionGrant) {
  if (grant?.authorized !== true || typeof selection.connectionId !== 'string' ||
      !/^api:[\w.-]+$/.test(selection.connectionId) || selection.connectionId !== grant.connectionId)
    throw new Error('Connection unavailable');

  const provider = grant.agent === 'chat' ? 'codex' : grant.agent;
  if (!['claude', 'antigravity', 'codex'].includes(provider) ||
      (selection.provider !== undefined && selection.provider !== provider))
    throw new Error('Incompatible provider');

  const model = selection.model === undefined ? grant.defaultModel : selection.model;
  if (typeof model !== 'string' || !model || model.trim() !== model ||
      !Array.isArray(grant.models) || !grant.models.includes(model))
    throw new Error('Model unavailable');

  return { connectionId: grant.connectionId, provider, agent: grant.agent, model };
}
