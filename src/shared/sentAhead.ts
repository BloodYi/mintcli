/**
 * Answers asked for before the code that reads them exists.
 *
 * The first screen is built from components that mount one after the other, each
 * once the answer to the previous one is in. startup.ts asks for all of those
 * answers together, and api.ts hands each to the first request for its URL.
 */

type SentAhead = { authorization: string | null; response: Promise<Response>; controller: AbortController; sentAt: number };

/** An answer nobody has read by now is too old to stand in for a new request. */
const MAX_AGE_MS = 15_000;

const waiting = new Map<string, SentAhead>();
const handedOut = new WeakSet<Response>();

/** Sends a GET for each URL. Used by startup.ts. */
export function sendAhead(urls: string[], request: RequestInit): void {
  const authorization = new Headers(request.headers).get('Authorization');
  for (const url of urls) {
    const controller = new AbortController();
    const response = fetch(url, { ...request, signal: controller.signal });
    // Its reader sends the request again; until there is one, nobody handles a failure.
    response.catch(() => undefined);
    waiting.set(url, { authorization, response, controller, sentAt: Date.now() });
  }
}

/** `fetch`, except that an answer sent ahead is used, once. One that failed is asked for again. Used by api.ts. */
export function fetchUnlessSentAhead(url: string, request: RequestInit = {}): Promise<Response> {
  const ahead = waiting.get(url);
  if (!ahead || request.method || request.signal?.aborted) return fetch(url, request);

  waiting.delete(url);
  // The public setup check has no user data. All other answers belong to the
  // login that requested them, even if a different account opens the same URL.
  const changedLogin = url !== '/api/auth/status'
    && new Headers(request.headers).get('Authorization') !== ahead.authorization;
  if (changedLogin || Date.now() - ahead.sentAt > MAX_AGE_MS) {
    ahead.controller.abort();
    return fetch(url, request);
  }
  request.signal?.addEventListener('abort', () => ahead.controller.abort(), { once: true });
  return ahead.response.then((response) => {
    if (!response.ok) return fetch(url, request);
    handedOut.add(response);
    return response;
  }, () => fetch(url, request));
}

/**
 * Whether this answer was sent ahead, and so shows a state from before the
 * request that got it. Used by the chat's session store.
 */
export function wasSentAhead(response: Response): boolean {
  return handedOut.has(response);
}
