/**
 * Builds and parses shareable Prompt Deep Links (`?draft=...&project=...&provider=...&model=...`)
 * so teams can embed one-click agent launch links in docs, issues, or runbooks.
 */

export type PromptDeepLinkPayload = {
  draft: string;
  projectId?: string;
  provider?: string;
  model?: string;
};

const MAX_DEEP_LINK_DRAFT_CHARS = 6000;

export function buildPromptDeepLink(
  payload: PromptDeepLinkPayload,
  originHref?: string,
): string {
  const base = originHref || (typeof window !== 'undefined' ? window.location.href : 'http://localhost:3122/');
  const url = new URL(base);
  url.searchParams.delete('draft');
  url.searchParams.delete('project');
  url.searchParams.delete('provider');
  url.searchParams.delete('model');

  const trimmedDraft = payload.draft.trim().slice(0, MAX_DEEP_LINK_DRAFT_CHARS);
  if (trimmedDraft) {
    url.searchParams.set('draft', trimmedDraft);
  }
  if (payload.projectId) {
    url.searchParams.set('project', payload.projectId);
  }
  if (payload.provider) {
    url.searchParams.set('provider', payload.provider);
  }
  if (payload.model) {
    url.searchParams.set('model', payload.model);
  }
  return url.toString();
}

export function consumePromptDeepLinkFromWindow(): PromptDeepLinkPayload | null {
  if (typeof window === 'undefined') return null;
  try {
    const url = new URL(window.location.href);
    const draft = url.searchParams.get('draft');
    if (!draft || !draft.trim()) {
      return null;
    }
    const payload: PromptDeepLinkPayload = {
      draft: draft.slice(0, MAX_DEEP_LINK_DRAFT_CHARS),
      projectId: url.searchParams.get('project') || undefined,
      provider: url.searchParams.get('provider') || undefined,
      model: url.searchParams.get('model') || undefined,
    };

    url.searchParams.delete('draft');
    url.searchParams.delete('project');
    url.searchParams.delete('provider');
    url.searchParams.delete('model');
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(window.history.state, '', nextUrl);
    return payload;
  } catch {
    return null;
  }
}
