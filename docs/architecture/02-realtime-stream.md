# The realtime stream

See [WebSocket transport](./01-websocket-transport.md) for connections,
[conversation handoff](./03-conversation-handoff.md) for session identity and
[tool views](./06-tool-view.md) for cards.

## From provider to screen

1. A provider runtime emits a growing assistant text or thinking row with a stable
   id and `isStreaming: true`. Writers opt in with `acceptsPartialRows`. Consumers
   that only process completed rows can continue to use full messages.
2. `ChatSessionWriter` in `server/modules/websocket/services` gives the rows to
   `LiveTextStream`. The first nonblank piece goes out immediately. During continuous
   writing a shared timer sends pending changes every 150 ms. Any intervening event
   flushes pending text first so tool calls and answers stay in order.
3. Each `text_delta` carries `rowId`, `rowKind`, `offset` and `content`, plus
   provider, timestamp and optional model and parent tool information. Apply it as
   `old.slice(0, offset) + content` using JavaScript string indices. A provider can
   rewrite the end of a row. Blind concatenation duplicates text on correction or replay.
4. The registry maps the native id to the application session, increments the run's
   sequence number and fans events out through the writer. It retains one offset-zero
   snapshot per unfinished row in `unfinishedText`. Reconnect merges snapshots with
   retained events in sequence order after the requested cursor. A mismatched run id
   resets the cursor. A snapshot can cover many deltas.
5. `useChatRealtimeHandlers` routes these events directly to
   `useSessionStore.appendTextDelta` in `src/modules/chat/hooks`. The store uses the
   session and row id, checks live and historical rows, and skips an offset beyond
   available text. A later snapshot or full message supplies the missing prefix.
   Background tabs and other sessions have independent rows.
6. A full row supersedes pending text for that id. If the provider only learns the
   permanent id at completion, `replacesRowId` identifies the temporary row. The store
   reconciles the row in place and the registry discards its unfinished snapshot.
   A terminal event or error settles otherwise unfinished rows with `isCutOff`.
   Late partials after abort are ignored. Persistence still depends on the provider's
   history. A stopped Codex reply may disappear after a page reload if the upstream
   omitted it from history.

## Provider paths

| Provider | Source of visible text | Input during a run |
| --- | --- | --- |
| Claude | Agent SDK partial messages, followed by canonical assistant blocks | Persistent SDK stdin with replay enabled |
| Codex | App-server item updates and completed items | `turn/steer` on the active thread and turn |
| OpenCode | Local server SSE parts and completed messages | `prompt_async` on the current session |
| Antigravity | Bridge steps, with streaming flags on active content | Concurrent ACP prompts or held Claude stdin |
| Cursor | CLI partial output through `CursorLiveText` | Ordered continuation when the CLI lacks steering |
| Chat Completions | SSE content through `compatible-chat.service.ts` with credential masking and a final history record | Text-only provider with no native tool loop |

Register live input before asynchronous startup work. A follow-up never aborts or
restarts a running task. Only an explicit stop should use `chat.abort`.
The legacy `stream_delta` and `stream_end` path still buffers chunks on the client
for compatible senders. Keep the 100 ms legacy timer separate from `text_delta`.
A broken upstream response and a browser reconnect have different recovery paths.
Reconnect replays the running turn. An incomplete third-party chat response preserves
received output and reports the failure so the user can retry.

## Incremental markdown rendering

Parsing the whole reply on each update repeats work — O(length) per tick, O(length²) over a reply. `StreamingMarkdown` fixes
that by cutting the text into a **settled** prefix and a **pending** tail at a safe block
boundary and rendering them as two memoised `<MarkdownBody>` siblings. The settled half's
props change only when a block completes, so a tick re-parses one block.

The whole thing rests on one property, and the source states it precisely:

> Correctness rests on markdown blocks being independent across a blank line: rendering
> `settled` and `pending` as two documents must equal rendering their concatenation. That
> does NOT hold inside a fenced code block, a display-math block, a list, a blockquote, a
> table, an indented code block, or across a link-reference/footnote definition and its
> usage — the boundary search skips all of them.
> — `src/modules/chat/utils/streamingMarkdown.ts:12-17`

`splitStreamingMarkdown` walks the lines tracking the open code fence and `$$` math
state, and considers only blank lines that are outside both. A blank line is rejected as
a boundary if the nearest non-blank line on **either** side matches
`CONTEXT_SENSITIVE_LINE` — a list item, an indented continuation, a blockquote, a table
row, or a link-reference definition. The **last** surviving candidate wins, so the
settled half is as long as it can safely be.

Three surprises, all of them intended:

- **Settled blocks can un-settle.** The boundary is recomputed from scratch each tick, so
  a paragraph that was settled goes back to pending as soon as a list or a table starts
  after it. `streamingMarkdown.test.ts` has a monotonicity test, but it uses
  paragraphs-only content; monotonicity is not a general guarantee, and retraction is
  what keeps the two halves equal to the unsplit document. Measured at about a third of
  realistic replies, once each.
- **A block that crosses the boundary loses transient in-block state.** It changes parent,
  so its DOM is recreated: a code block's "Copied" tick and any text selection inside it
  are gone. Do not park state in a streamed block.
- **The same component renders finished replies**, with `isStreaming: false` and no split.
  That is deliberate. `MessageComponent` used to swap `<StreamingMarkdown>` for
  `<Markdown>` at that position, and React treats a different element type in the same
  position as a different component — so every reply threw away its DOM the moment it
  completed, destroying a selection the user had started. `messageStreamEnd.test.tsx`
  asserts on node identity, not HTML, because identity is what the browser keys a
  selection to.

## Run lifecycle and busy state

The activity indicator, the abort button and the status text all derive from one
`Map<sessionId, SessionActivity>` in `useSessionProtection`. Nothing in the transcript
feeds it. It is written in exactly four places:

| Event | Effect on the map |
| --- | --- |
| The composer sends | `markSessionProcessing(sessionId, { statusText: null, canInterrupt: true })`, before the frame goes out |
| `chat_subscribed` with `isProcessing` | Marks processing — this is the authoritative answer after a reload |
| `chat_subscribed` idle | Deletes the entry, **unless** a newer local request started after the subscribe was sent. That guard is `ifStartedBefore`, compared against `startedAt` |
| `complete` or `protocol_error` | Deletes the entry |

The `complete` branch runs in a fixed order: flush and finalise streaming text, delete the
busy entry, clear pending permissions for the viewed session, then branch on outcome.

| Outcome | Signal | What the client does |
| --- | --- | --- |
| Aborted | `msg.aborted` | Nothing further. Clearing the entry was the whole job |
| Failed | `msg.success === false` | No sound, no title indicator |
| Succeeded | neither | Title indicator plus completion sound |

Then, **for the viewed session only**, `requestLatestMessages` re-reads the persisted
tail. A background session that finishes keeps its live rows until it is opened.

Abort is a server-side transaction. `chat.abort` requires a run in `running` status —
otherwise the server answers `protocol_error` with code `NO_ACTIVE_RUN` — then kills the
runtime and calls `completeRun` with `aborted: true`. The killed process usually emits its
own `complete` a moment later; `decorateAndRecordEvent` drops it, because a run already
marked completed cannot complete twice. The partial reply that streamed before the abort
can remain visible as a cut-off row until history is reloaded.

`error` is not part of any of this:

> 'error' is an informational message row, not a terminal event — providers emit it for
> mid-run stderr output too. Run teardown is always signalled by the unified 'complete'
> that follows.
> — `useChatRealtimeHandlers.ts:281-283`

Collapsed thinking blocks skip body rendering. The header, translation state and
stream lifecycle remain active. Reopening or exporting renders the current body.

## Permission requests

The Claude runtime's `canUseTool`
callback emits `permission_request` with a `requestId` and blocks until the client answers
with `chat.permission-response`. When an answer arrives it emits `permission_resolved`
with the same id; if the run ends or the request times out it emits `permission_cancelled`
instead. The distinction matters because the answer itself travels only on the inbound
socket: without the outbound `permission_resolved`, the `permission_request` sitting in
the replay buffer had nothing to retract it, so a mid-run page refresh resurrected an
already-answered prompt — and a second tab kept it forever. `permissionPromptReplay.test.tsx`
pins the replayed request-then-resolution netting out to nothing.

The client keeps the pending list in `ChatInterface` state, not in the store — permission
kinds are among the five that are never persisted as rows. The rules:

- A request plays a notification sound, **except** for `ExitPlanMode` / `exit_plan_mode`,
  which are not actionable prompts.
- The list is only maintained for the **viewed** session. A request for a background
  session still marks that session processing and still plays the sound, but does not
  enter the list.
- Duplicate `requestId`s are ignored, because `chat_subscribed` also carries the full
  pending set and can race with a live `permission_request`.
- `permission_resolved` and `permission_cancelled` remove their `requestId` from the
  list, whichever tab or replay delivered the request.
- `chat_subscribed` replaces the list wholesale, and plays the sound only on the
  transition from "no actionable requests" to "some".
- `complete` empties the list for the viewed session.


## Release checks

Build the candidate, then run `npm run check:chat-speed` inside the isolated test
network. Set `MINTCLI_BENCH_DIR` to the fixture root containing `access.json`
(with the test user's `new.token`) and `work/new-demo`. The test server listens
on loopback port 4102 and serves this checkout's dist. Select the simulated Claude
connection and enable the desktop sidebar. Playwright needs Chromium installed.
The simulator waits 500 ms then emits 240 numbered words 25 ms apart.

The command exits unsuccessfully on missing data or a breached limit. It measures
click to WebSocket send, first and last visible word, initial HTML and loaded JS/CSS
compressed with gzip, sidebar click to restored text, and the empty composer and
visible controls at 390 × 844 and 1440 × 900. Thresholds live in
`scripts/check-chat-speed.mjs`. Recheck after rebuilding. Compare full reply time
against the previous build with identical input and upstream timing.

For protocol changes run the websocket live-text and provider runtime tests, the
session store and streaming transcript tests, and a browser run with a dropped
socket, an upstream interruption, an explicit stop and a reload.
