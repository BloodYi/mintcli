# Repository guidance

## Permanent product invariant: Non-interrupting mid-turn live steering

Across **every** agent chat provider (Claude, Codex, Antigravity, OpenCode, Cursor, and any future provider), sending a user message while a turn is already running **must** deliver the message immediately into the active run so the agent receives it right away and processes it combined with the ongoing task — matching native desktop agent apps:

- **NEVER abort, cancel, stop, or restart the running task** when a user sends a mid-turn follow-up message. Proceed directly in-place.
- Every provider runtime whose upstream protocol supports live mid-turn input **must** implement `runtime.injectMessage(sessionId, command, options)` and register its startup injector/buffer synchronously before any async setup awaits so rapid follow-ups never miss live injection:
  - **Claude**: persistent streaming stdin (`heldPrompt.push` via `@anthropic-ai/claude-agent-sdk`) with `--replay-user-messages`.
  - **Codex**: `codex app-server` JSON-RPC stdio with live `turn/steer` (`{ threadId, expectedTurnId, input }`). Never regress Codex back to one-shot `codex exec` without steering.
  - **Antigravity**: `agy acp` concurrent `session/prompt` steering (and `claude-agy` held stdin), with `WebTurn.inject` waiting for startup injector registration.
  - **OpenCode**: local `opencode serve` SSE + HTTP `POST /session/:id/prompt_async` into the active `SessionPrompt.run` loop. Never regress OpenCode back to one-shot `opencode run` with closed stdin.
  - **Cursor** (or any CLI that currently offers no non-aborting steer protocol): preserve non-interrupting ordered continuation in `chat-websocket.service.ts`; never use abort-and-restart (`pendingPromptCancel`) as a fake steer.
- Remember this rule permanently for all future refactors, provider upgrades, and new agent integrations.

## Version number

`server/version.json` holds the MintCLI version. The production build raises it by itself whenever the sources changed (`MINTCLI_AUTO_VERSION=1` in the live `.env.production.local`), and the sidebar compares it with the same file on GitHub `main`.

- Never edit the number by hand, and never pin a version or commit for the build.
- Build after the last source change, then deploy `server/version.json` together with `dist/`, and include it when publishing to GitHub.

## Backend code

For every task that creates, modifies, refactors, or reviews backend code under `server/`, load and follow `$backend-module-standards` from `.agents/skills/backend-module-standards/SKILL.md`. Apply it only to backend code; do not impose those architecture rules on the frontend.

## Frontend code

For every task that creates, modifies, refactors, or reviews frontend code under `src/`, load and follow `$frontend-module-standards` from `.agents/skills/frontend-module-standards/SKILL.md`. Apply it only to frontend code; do not impose those architecture rules on the backend.
