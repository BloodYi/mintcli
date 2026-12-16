---
name: control-mintcli
description: Drive projects, threads, approvals, and coding agents in mintcli through the mintcli MCP server.
---

# Controlling mintcli from ChatGPT Dots

Use the connected `mintcli` MCP server to inspect projects, launch or continue coding threads across Claude, Codex, Antigravity, Cursor, and OpenCode, monitor progress, and handle tool approvals safely.

## Standard Operating Flow

1. **Discover first**:
   - Call `mintcli_list_projects` to confirm exact workspace paths.
   - Call `mintcli_list_threads` or `mintcli_list_providers_models` before starting a new thread so you can reuse existing sessions and pick an available provider/model.
2. **Start and monitor asynchronously**:
   - For multi-step coding, build, or test tasks, call `mintcli_start_thread` or `mintcli_send_message` with `wait: false` so the tool call never times out.
   - Poll with `mintcli_get_thread_status` or `mintcli_wait_thread` (`timeoutSec: 30` to `60`).
   - Read detailed output with `mintcli_get_thread_messages`.
3. **Handle approvals and agent questions carefully**:
   - Whenever `state === "waiting_for_input"` or `pendingApprovalsCount > 0`, call `mintcli_list_pending_approvals`.
   - Summarize the exact `toolName` and `input` (or question choices) to the user and wait for explicit confirmation before calling `mintcli_resolve_approval`, unless the user has already pre-approved that exact action.
   - For `AskUserQuestion` prompts, pass `allow: true` with `answers` (map of question text to answer) or `answerText`.
4. **Stop runaway work cleanly**:
   - Call `mintcli_abort_thread` only when the user asks to stop a run or the task is clearly stuck.
