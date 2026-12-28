# Token Monitor · mintcli adapter

This is a mintcli integration using the MIT-licensed session detail parser from [Javis603/token-monitor](https://github.com/Javis603/token-monitor), not the upstream Electron application. The pinned upstream version and commit are recorded in `vendor/provenance.json`; `vendor/LICENSE` retains its license.

Open **真实返回** beside the model picker, **监控窗口** at the far right of the account quota row, or the Token Monitor plugin tab. The quota row's **收起 / 展开** preference survives reloads. The inspector shows the latest response-reported model, reply text, selected numeric response fields, session/recent token totals, and individual usage snapshots. A configured `turn_context.model` never counts as a response-reported model. Native Codex runs now relay Responses over a per-turn loopback listener and capture the HTTP response `model`, response ID, output item IDs and timestamps in app-session metadata. The relay passes response content through and preserves request authentication; it stores no prompts, headers, tool payloads or reasoning. ChatGPT and third-party Responses connections use this path; Chat Completions retains its existing native response records. Historical sessions without captured response metadata and APIs omitting `model` display **未报告**. Send a new message after updating to capture its reported model. No backend identity attestation is implied by a provider's model label.

The adapter reads all indexed Codex and Claude JSONL sessions, including archives, and AGY native conversations through the authenticated loopback bridge. The **全部历史会话** browser searches titles/providers/models and opens any conversation without changing the active chat. Requested models from Codex turn context and AGY history are labeled separately from actual response evidence. AGY returned models come from persisted routeInfo response fields, never the selected message model; its historical metrics are native cumulative snapshots, so only the latest snapshot supplies the total and cache retains the native separate reporting convention. Other providers without a supported source report unavailable. Chat Completions requests ask for streamed usage and retain the response model/usage in native records. Cache input is disjoint from uncached input; reasoning is a subset of output and never added twice. Claude response blocks and replayed lines count once using the upstream parser.

The inspector reads at most the most recent 4 MiB of reply bodies and displays 30 replies and 60 usage entries. A separate streaming scan reads the entire transcript for historical model names and usage, discarding text, images, tools and reasoning immediately. Summaries are cached by file size/mtime and response capture timestamp with a bounded cache. The latest native cumulative Codex snapshot is preferred for session totals; Claude full-file totals use the upstream response/replay deduplicator. Scans run with bounded concurrency; unreadable sessions remain listed without hiding other history. Reply previews cap each reply at 100,000 characters. The inspector projects text, model and numeric usage; it does not expose HTTP headers, credentials, tools or reasoning bodies. It refreshes serially every 3 seconds while open and every 15 seconds in the background, cancelling stale requests when changing sessions. It uses the same authenticated session access as the workbench.

Interface/read failures and missing usage produce in-app reminders. Latest upstream releases are checked on the server at most every 6 hours; failed checks retry after 5 minutes and are distinguished from “up to date.” The browser checks that cached status every 5 minutes. A newer release raises the reminder dot only when it is necessary for this adapter: the server downloads `src/shared/sessionDetail.js` at the new tag and compares the declarations reached from `parseCodexTranscript` and `parseClaudeTranscript` with the hashes in `usedCode` of `vendor/provenance.json`. Comments do not count. If the file is gone, that counts as a change. All other releases, and failed checks, appear only in the monitor footer and can still be adopted with the update button. An update notice links to upstream releases; code updates require rebuilding and validating this adapter, since upstream's desktop app cannot be pulled directly into mintcli.

To regenerate the pinned parser, check out the desired upstream tag in a clean clone, then run from the mintcli root. The script also writes the version, commit, `usedCode` hashes and bundled `inputs` to `vendor/provenance.json`:

```sh
npx tsx --tsconfig server/tsconfig.json scripts/token-monitor-parser.ts /path/to/token-monitor
```

Retain the upstream license, and run the monitor/compatible-chat tests plus the client/type/build checks before deploying. Install the manifest and entry in the runtime user's `~/.mintcli/plugins/token-monitor/` directory; the packaged server also needs `plugins/token-monitor/vendor/` at the app root.

Adapter 1.6.0 pins upstream 0.87.0. The regenerated session-detail bundle is byte-identical to 0.86.0; supported indexed providers remain Codex, Claude and native AGY. While the history inspector is open, its complete session list refreshes serially every 15 seconds and cancels on close. Output-item events retain response/model-to-message links before oversized completion payloads. Existing AGY legacy reconstruction remains in the native bridge: full transcript usage and execution-linked model metadata enrich exact historical messages; live new conversations persist routeInfo and usage for future reads. Missing historical Codex response fields stay unavailable rather than borrowing requested model names.

Upstream 0.84.0 scope review: Manus/Muse account credits need their separate credential and limits runtime; Edge Dock changes require Electron. Plugin live-rate/coverage resources and the empty-completion rate fix rely on the upstream native tokscale scanner and matched timing counters, which this session inspector does not run. These features are not claimed by this adapter, and response timestamps are not used to invent output rates. Session parsing, full-history enumeration and response-model capture retain the existing adapter behavior.

Upstream 0.84.1 scope review: Edge Dock/Notch transitions and tool labels, Windows installation updates, Cursor browser login guidance, and Copilot layout changes belong to the Electron application. The Kiro fix pins its quota probe to engine v2 to avoid sending `/usage` as a billed v3 model prompt; this adapter has no Kiro CLI quota probe. None of these paths is imported by the session-detail bundle. Existing full-history scans, archived sessions, native AGY reconstruction, and Responses model capture remain intact.

Upstream 0.85.0 scope review: the history browser now filters by tool/provider, combining that selection with title/model search across all indexed sessions and archives. Clearing the filter restores all tools without switching the active chat. Device names/icons and Notch cache-hit displays require the upstream synced-device/Electron runtime. Senpi/Copilot scan expansion and Claude Desktop title fallbacks belong to the upstream scanner/catalog; this adapter uses the application session index and does not claim those extra providers or desktop-title imports. The regenerated parser retains its upstream path updates; response-model evidence and historical usage rules are unchanged.

Upstream 0.86.0 scope review: account quota history (local observations and 14-day cards), the Claude CLI quota fallback switch, service-status proxy/DeepSeek incident fixes, balance cards and retained Windows/dashboard windows depend on the upstream Electron limits/settings/status runtime. This adapter imports the session-detail parser and uses mintcli account quota services; it does not import those separate Electron resources or claim quota history support. Tool filtering, full-history usage, archived sessions and response-reported models remain unchanged. Updates must start from the latest mintcli base to preserve newer account login, isolated CLI runtime and session recovery work.

Upstream 0.87.0 scope review: OpenDesign quotas, extra status pages, Hub delta uploads and Windows quota history cards use the separate Electron/Hub/account runtimes. The Codex Dots local-usage fix avoids resuming idle threads; this adapter passively reads indexed transcripts and captures active Responses, without that thread-resume scanner. No corresponding runtime is imported by the parser.

The release status row now includes **更新**. With a verified newer release it starts a dedicated Codex conversation, reading [UPDATE_RULES.md](UPDATE_RULES.md) and the latest live source. Repeated active clicks reuse the tracked task; an active deployment keeps the update slot reserved while it reports progress. The conversation runs through the existing chat gateway and remains visible in history; the browser can reopen its task link. A durable server record distinguishes running, failed/interrupted, task-ended (verification/deployment must be inspected), and installed (the running adapter reports the target version). A finished agent turn alone never means deployment succeeded. Codex must be installed and authenticated; failures stay visible in the task. Browser tests mock dispatch to avoid starting a second updater against the same worktree.

Each assistant prose reply now carries an independently collapsible model annotation. It uses that reply’s request/recorded model and response-reported model, never the current picker or the latest response from another turn. The active chat shares one serial metadata poll independently of the inspector’s selected history conversation. The authenticated `/sessions/:id/models` endpoint projects all available reply model records without text, tools or reasoning, so older annotations are not constrained by the 30-body inspector limit. Native IDs and Claude block aliases take priority; only unique exact timestamps join legacy rows with missing IDs. Missing true model evidence remains explicit. Copy, speaking, transcript export and reply bodies keep their existing behavior.


Adapter 1.7.0 pins the verified v0.88.0 tag (commit `4fcba817`) and regenerates the parser from that tag. The entry itself is unchanged; its 27 bundled inputs include changes to Windows known-folder/config resolution, the client catalog and Mistral/Vibe mapping, so this bundle is not byte-identical to 0.87.0. Linux session parsing continues to use the existing passive indexed Codex/Claude transcripts and authenticated native AGY bridge. Full-history usage, deduplication, cumulative snapshots, exact reply-model evidence, archives, filters and update-task controls retain their existing behavior.

Upstream 0.88.0 scope review: Mistral Vibe, Prime Agent/RLM, Jcode and native Copilot session-state additions require the separate tokscale scanner and source catalog; they do not add indexed providers to this web inspector. Scanner fixes for Buddy settlement/model timing, Codex per-response timing and Magpie attribution, OpenCode ownership, FreeBuff, Devin cache completeness and AGY tempmedia discovery are outside the imported parser. The live collector's offline pricing/background catalog refresh is also outside this adapter, which does not calculate scanner rates or costs. Mistral/MiniMax quotas, optional native plugin quota modules and manual credentials, OpenAI API credit balance, quota-history handoffs, stale Cursor desktop-account hiding, MiMo presentation, Edge Dock sizing/account pinning, tray presets, searchable desktop dropdowns, macOS socket QoS handling and release/catalog automation depend on the upstream Electron/Hub/account runtimes. They are reviewed but not claimed as implemented web features. Existing mintcli CLI/API node routing, login/session recovery and immediate follow-up behavior are preserved from the latest live base.


Adapter 1.8.0 pins verified v0.89.0 (commit `e2a4f991`) and regenerates the session-detail parser from that tag. All 27 transitive bundle inputs were compared with v0.88.0; only `clientCatalog.js` changed, promoting Gemini CLI in the upstream catalog. The bundle changes accordingly, but this web adapter still enumerates mintcli indexed Codex/Claude sessions and the authenticated native AGY bridge; it does not claim Gemini CLI session indexing.

Upstream 0.89.0 scope review: latest-model labels and archive retention use the Electron collector/session-metadata runtime. Its Codex latest model may come from `turn_context` or thread configuration, which is requested-model evidence only in this adapter. Existing full-history recorded/requested models and response-reported model annotations stay distinct, and historical absence stays explicit. The tokscale pin adds system-timezone buckets and handling for deleted AGY trajectories/error IDs; that separate scanner is not imported or executed here. Existing native AGY reconstruction, cumulative snapshots, stable IDs, exact joins and new-turn persistence remain in the mintcli bridge and are regression-tested. System-timezone daily archives, incremental collector memory optimizations and worker GC concern the separate scanner/Hub accounting runtime; this inspector does not compute those daily buckets. Shared native plugin quotas, Grok CLI discovery/token-rotation quota history, cross-mode quota-history identity, dropdown defaults, README links/install-version UI, Edge Dock/Notch/card glass and first-show appearance, widget icons and site updates belong to upstream desktop/account surfaces. They are reviewed, not advertised as implemented web features. Current mintcli quota reset/countdown UI and all earlier response capture, filtering, archive, polling/cancellation, login and session recovery fixes are preserved from the latest live base.


Adapter 1.9.0 pins verified v0.90.0 (commit `e13f9fab`) and regenerates the parser. All 27 transitive inputs and the generated bundle are byte-identical to v0.89.0; the MIT license is retained. Existing full-file model/usage scans, archives, exact Responses output-item joins, Content-Type sniffing, reply evidence boundaries, deduplication, cumulative snapshots, native AGY reconstruction/persistence, stable IDs, filters, model search, collapsible annotations and shared cancellable polling are preserved. Requested models never replace missing reported evidence.

Upstream 0.90.0 scope review: Cursor usage-event background collection, source-cache migration and refreshed limits history, compact lifetime daily totals with explicit completeness and mixed-device Hub aggregation, sync payload budgeting, Hark cookie/desktop quota discovery, Qoder separate personal/team allowance windows, Claude retired-source guidance, Thinking Machines presentation, Windows opt-in running-WSL scanning/cache maintenance and Linux Wayland/Ozone launch selection belong to the separate scanner, account, Hub or Electron runtime. Edge Dock, chart missing-day gaps, live token-rate presentation, localized UI and macOS widgets also require those runtimes. This passive web session inspector does not import these paths or claim their features. No application dependencies or configured provider mappings are replaced. The parser has no applicable upstream behavioral change in this release; version/provenance record the completed scope review and parser verification, not new web functionality.


Adapter 1.10.0 verifies upstream v0.91.0 (`42bcf0cc`) across the complete 88-file diff. All 27 transitive parser inputs and the regenerated bundle remain byte-identical to v0.90.0; MIT license is retained. Applicable session-search behavior now supports whitespace-separated, case-insensitive terms across titles, tool labels, models and stable session IDs, including archives, while preserving the full-history index and provider filter. Existing reply evidence boundaries, exact joins, deduplication, native AGY cumulative snapshots, recovery, annotations and cancellable polling remain unchanged. Missing reported models remain explicit.

Desktop Edge Dock cache-hit cards and macOS transparency, multi-currency subscription/account displays, Cursor quota account lifecycle and weekly/monthly labels, 2 MiB Hub/iCloud uploads with legacy fallback, Worker storage limits, platform-specific wording and overflow layout belong to separate Electron/scanner/account/Hub runtimes and are not implemented web features. No app dependencies, provider mappings or quota paths are replaced.

Adapter 1.11.0 bundles the v0.93.1 session parser. Two of its 27 inputs changed (OMP subagent discovery and the client catalog). Desktop widgets, scanner-based worktree grouping, and Hub quota integrations belong to their respective upstream runtimes. Release checks recover from a proxy timeout when the official GitHub API is directly reachable.

Adapter 1.12.0 pins official v0.94.0 (commit `5888563c`). The regenerated parser and all 27 transitive inputs are byte-identical to 0.93.1. For already indexed Codex sessions, the history browser fills missing or placeholder titles from the owning rollout home's `session_index.jsonl`. This works for custom homes and archived rollouts. The lookup uses the exact provider thread ID, preserves saved titles and does not scan or import extra sessions.

Upstream v0.94.0 also changes Electron quota/account management, desktop settings, activity widgets, trend charts, machine-local archive counts and the collector/Hub sync stack. Those surfaces are outside this adapter. The web history continues to use the mintcli index, with existing provider/model filters, full transcript accounting and reply-model evidence.

Adapter 1.13.0 pins official v0.95.0 (commit `4a36ad4f`). The generated parser changes because the client catalog adds Junie and OpenCodeReview. The other 26 bundle inputs are unchanged. mintcli history still uses its own session index and native AGY bridge. The history browser now prepares each row's searchable text once per session snapshot and reuses the filtered list across inspector renders when the search and tool selection stay the same.

Upstream adds Grok, WorkBuddy and CatPaw context meters using their local session metadata. Those readers, Junie and OpenCodeReview scanning, synced-device aggregation, and Electron appearance, settings and Edge Dock changes belong to the upstream desktop stack. The web adapter continues to display indexed history, provider-specific usage and exact reply-model evidence from its supported sources.

### 0.95.1 `b5483a45` / mintcli adapter 1.14.0

The web history poll retains its existing index and search results when the ordered rows, displayed usage and model evidence are unchanged. The next complete result still updates the list when a conversation, archive flag, token total or model changes.

The parser was rebuilt from the official tag. All 27 transitive inputs, the generated bundle and the MIT license are byte-identical to 0.95.0. The upstream Electron IPC stats delta, heap collection, collector watches, Tokscale scans, WSL discovery, quota cards and Hub configuration stay in their desktop and sync runtimes.

### 0.96.1 `643f6a7b` / mintcli adapter 1.15.0

The Codex session watcher skips immutable `.jsonl.zst` rollouts while continuing to listen for plain `.jsonl` updates. Indexed archive access follows the existing mintcli history paths.

The parser was rebuilt from the official tag. Of its 27 inputs, only `customScanPaths.js` changed, allowing extra MiniMax Code scan roots upstream. The MIT license is byte-identical. mintcli enumerates its own session index and uses its own authenticated CLI bridge. MiniMax Code scanner roots, Tokscale, Antigravity Desktop RPC, grouped quota fallback and sync, Notion allowances, Hub changes, Electron surfaces and calendar-based desktop charts belong to the upstream runtime. The chat quota bar uses the native CLI bridge and its own account and window mappings.

### 0.97.0 `9d745c10` / mintcli adapter 1.16.1

The web history list defaults to recent activity and can sort all matching sessions by total tokens, including archives. Equal totals keep recent activity order. Recorded zero appears before missing usage, which stays marked as unreported. Tool and model filters, the selected conversation and live history refresh continue to work in either order.

The parser was rebuilt from the official tag. Its 27 transitive inputs, the generated bundle and the MIT license are byte-identical to 0.96.1. Pi title clearing, Kimi timing tests and Tokscale vendor changes apply to upstream scanner data. The optional local Antigravity Desktop RPC probe and anonymous quota cleanup apply to upstream quota runtime. mintcli continues to read indexed history and use the authenticated native CLI bridge. Settings resets, quota cards, Edge Dock and iCloud tests apply to upstream desktop surfaces.

The update button now follows the deployment worker's heartbeat. It stays reserved during a verified job's idle wait and deployment, and becomes retryable after preflight failure, rollback, an expired heartbeat or a completed conversation without a deployment handoff. See [Update task and deployment status](UPDATE_RULES.md#update-task-and-deployment-status).

### 0.97.0 `9d745c10` / mintcli adapter 1.17.0

Integrates per-request generation timing (`tok/s`) and cross-session per-model token attribution adapted from MIT-licensed [Javis603/token-monitor](https://github.com/Javis603/token-monitor) (`tokenRatePresentation`, `sessionRows`, `usageAttributionRows`) and [junhoyeo/tokscale](https://github.com/junhoyeo/tokscale) / [Javis603/tokscale](https://github.com/Javis603/tokscale) (`codex_timing`, `claudecode` monotonic split-block timing; license retained in `vendor/LICENSE.tokscale`).

Codex generation speed excludes post-response local tool waits via `token_usage_record` and same-flush boundaries; Claude timing spans from each turn/tool-result start across split response blocks; Antigravity reads native per-turn `⏱️` durations while preserving non-additive cumulative session totals. The dialog adds an **全部模型 Token 用量与速度** overview with tool/scope/sort controls, session and per-turn `tok/s` readouts, history speed sorting, and per-reply speed annotations.

### 0.98.0 `3ea0ec25` / mintcli adapter 1.18.0

- Rebuilt the MIT-licensed session-detail parser from the official tag. Its inclusive local-day range support belongs to the upstream desktop period picker. The web monitor continues to present full indexed session history and keeps provider-native cumulative snapshots intact.
- Adapted the upstream project-label fallback to web history. Untitled sessions can be found by their indexed project directory name. Explicit titles and titles recovered from the owning Codex home retain priority, and sessions without a project name retain their existing fallback.
- Upstream fixed-range collection, deleted-session daily buckets, device sync and Hub/Worker upload endpoints, T3 Code ACP source discovery, packaged tokscale and Chokidar updates, desktop dashboard/widget changes, and WSL discovery are outside this web adapter. Existing native Antigravity history and indexed Codex archives continue through mintcli's own providers.

### 0.98.0 `3ea0ec25` / mintcli adapter 1.19.0

- Adapted Antigravity multi-turn accounting to distinguish modern per-turn `Claude → agy` (`transport: claude_agy`) and `ACP` (`transport: acp`) runs from legacy cumulative CLI snapshots, reconciling full multi-turn session totals and per-model attribution while keeping legacy native snapshots non-additive.
- Added safe execution channel and plugin provenance (`Claude → agy`, `ACP`, `Armor`, `TRANS-AM`, `agy-fast`, `思考跟随`) to per-reply model evidence and the inspector, recovered untitled Antigravity `"Conversation"` rows via indexed project basenames, and mounted `监控窗口` in `AntigravityWorkspace`.
- Added an isolated **思考翻译模型监控** overview tracking translation calls, token totals, `tok/s` throughput, cache hits, and automatic 429 quota-failover cooldowns without polluting chat session token totals.

### 0.99.0 `49831523` / mintcli adapter 1.20.0

- Rebuilt the MIT-licensed session-detail parser from verified official tag `v0.99.0` (`49831523e3bbb3ec57ad6d30001306390592c59b`). All 27 transitive inputs, the bundled CJS output, and the MIT license are byte-identical to `v0.98.0`.
- Preserved all local mintcli adapter customizations from `1.17.0` and `1.19.0`: per-request generation speed (`tok/s`), cross-session per-model token attribution (`ModelUsageOverview`), Antigravity `Claude → agy` and `ACP` multi-turn accounting with non-additive legacy native snapshots, execution channel and plugin provenance badges, untitled project/Conversation label recovery, `AntigravityWorkspace` monitor mount, and isolated **思考翻译模型监控** (`ThinkTranslateOverview`).
- Upstream `v0.99.0` additions — Antigravity ACP `conversation_summaries.db` pre-token activity projection and turn start/finish live status, T3 Code ACP live activity/titles/cross-provider grouping, Kiro thread grouping, Codex local Web Work usage tracking/settings, Hub/Worker fixed-range upload limit preservation and daily-session coverage checks, and Electron idle-heap/duplicate-window fixes — belong to the upstream desktop, collector, and Hub/Worker runtimes and are not claimed as web adapter features.

### 0.100.1 `f05f1cfd` / mintcli adapter 1.21.0

- The session inspector now offers compact token counts for the session totals, per-model breakdown and per-response usage table. Exact counts are the default and can be restored with the same control. History sorting, stored totals and raw usage fields still use exact values.
- The MIT-licensed parser was rebuilt from the official tag. Three of its 27 transitive inputs changed. The Reasonix reader uses branch-specific identities, can select an opaque file reference, and evaluates token availability over the selected exchanges. The web history index continues to use mintcli's supported providers.
- The standalone dashboard, 3D activity, live flow and velocity, tray, quota styling, AMP self-sync, Antigravity Desktop context and sign-in discovery, proxy changes, and Tokscale/Hub changes use the upstream desktop and scanner runtimes. The upstream Codex Work scanner can fall back to a configured thread model for attribution. mintcli retains its existing separation between requested models and response-reported evidence.

### 0.101.0 `78df916f` / mintcli adapter 1.22.0

- Filtering the history by tool shows its recorded Token subtotal and its share of all recorded Token usage. Both include archives and follow the complete history snapshot. Search narrows the list while the tool subtotal continues to describe the full index. Missing usage and recorded zero have distinct labels.
- The official tag rebuild produced the same MIT session-detail bundle. All 27 bundle inputs and the upstream license match v0.100.1 byte for byte. The web subtotal uses mintcli's existing session accounting and reports Token counts.
- Widget and dashboard loading states, reasoning-effort badges, Live Flow rendering, Edge Dock date ranges and cost totals, Windows Antigravity account probes, Tokscale Hermes and capability updates, and Hub sync changes belong to their respective upstream runtimes.

### 0.102.0 `15216847` / mintcli adapter 1.23.0

- The cross-session **全部模型 Token 用量与速度** panel now filters model names by case-insensitive substring. Search works with the selected tool, attribution and sort controls. The headline, counts, shares and speed still reflect the selected attribution scope and tool.
- Rebuilt the MIT session-detail parser from the official tag. All 27 transitive inputs, the generated CJS bundle and the upstream license match v0.101.0 byte for byte.
- The upstream Claude Desktop turn-state changes, day-bounded historical reconciliation and Mistral Vibe ingestion use the desktop collector. Desktop theme presets, account switching, New API limits, Copilot sign-in, Edge Dock, Live Flow and macOS widget changes use their own desktop and provider paths. The web adapter uses mintcli's live theme and provider controls.

### 0.102.1 `a149efa8` / mintcli adapter 1.24.0

- Rebuilt the MIT session-detail parser from the official tag. Two of its 27 inputs changed. Its Codex detail resolver searches the primary, configured and inherited homes in that order. Scoped homes keep their own lookup roots.
- mintcli already uses the exact transcript path stored in its session index for details and per-reply evidence, including custom Codex homes and archives. This update keeps that lookup and validates the new parser and existing indexed reads.
- The remaining changes concern upstream desktop collection and refresh, Goose reporting dates, Hub sharing consent, WorkBuddy and Bailian provider requests, and desktop presentation. The web adapter continues to use mintcli's own providers and full indexed history.

### 0.102.1 `a149efa8` / mintcli adapter 1.24.1

- Fixed legacy AGY cumulative snapshot (`kind: "snapshot"`) timing so resumed print-mode snapshots no longer sum cumulative output tokens into `timedOutputTokens` or pollute `tok/s` speed with multi-hour inter-turn wall-clock spans; Turn 1 and per-turn ACP / Claude → agy measurements remain intact.
- Fixed multi-model session attribution fallback so unlabeled turns in multi-model transcripts stay `__unattributed` instead of borrowing the first requested model.
- Added disk-stat (`size` + `mtimeMs`) cache validation for AGY conversation snapshots and `WeakMap` memoization for cached projected transcripts, eliminating redundant bridge fetches and JSONL re-parsing across 15s history polls.
- Recovered Codex HTTP response-capture `reportedModels` and reply evidence when a session's local `jsonl_path` is missing, and separated missing-transcript diagnostics from unsupported-provider messages.
- Aligned `ModelUsageOverview` session counts and average `tok/s` with the selected `仅真实返回模型` attribution scope, fixed Codex `cached_input_tokens` deduplication in thinking-translation telemetry, and synchronized the displayed adapter version (`v1.24.1`) with `manifest.json`.

### 0.103.0 `08dfa1b3` / mintcli adapter 1.25.0

- The reminder dot on **真实返回** and **监控窗口** no longer lights up for every upstream release. The server compares the pinned parser commit with the new tag through GitHub's compare API and reminds only when one of the bundled parser inputs changed, or when that cannot be ruled out. `vendor/provenance.json` now records those 27 inputs, and the regenerate command refreshes them from the esbuild metafile.
- Rebuilt the MIT session-detail parser from the official tag. All 27 transitive inputs, the generated CJS bundle and the upstream license match v0.102.1 byte for byte.
- Upstream 0.103.0 changes Antigravity quota collection in the desktop app (headless CLI quota, CLI-only default, signed-out limit deduplication). The web adapter does not import those paths; mintcli keeps its own AGY quota and tier detection.

### 0.103.0 `08dfa1b3` / mintcli adapter 1.26.0

- Adds API-equivalent cost estimates for Claude Code, Codex and Antigravity. Each per-model token bucket is priced separately for uncached input, output (reasoning is part of output and is not billed twice), cache reads and cache writes. Claude `cache_creation.ephemeral_1h_input_tokens` is tracked as `cacheWrite1h`, a subset of `cacheWrite`, and billed at the 1-hour write rate. Costs appear in the cross-model overview (with a 等价费用最高 sort), the history list (per session, per-tool subtotal and a cost sort), the session inspector (category split and per-model costs) and the composer usage pill and card for the live session.
- Prices are first-party list prices (Anthropic, OpenAI and Google Gemini API) from the MIT-licensed [BerriAI/litellm](https://github.com/BerriAI/litellm) `model_prices_and_context_window.json`, the catalog ccusage and tokscale also use. `vendor/pricing-snapshot.json` is a filtered offline snapshot (litellm `main` at `d8c2482e`, 2026-12-03); `vendor/LICENSE.litellm` keeps its license. The server refreshes the catalog at most once a day into `~/.mintcli/token-monitor/pricing-catalog.json` (retry after 30 minutes on failure; `MINTCLI_PRICING_OFFLINE=1` disables it). The page states whether prices came from the live catalog, the local cache or the bundled snapshot.
- Model labels resolve exactly first, then by removing effort/channel suffixes (`-low`, `-high`, `-trial`, `-n`...), e.g. `gemini-4-neon-high` → `gemini/gemini-4-neon`, `claude-opus-5-5-medium` → `claude-opus-5-5`. A different numeric version or an unknown tail is never guessed: such models and unattributed usage are shown as 未计价 and excluded from totals.
- These are estimates, not bills. Subscription accounts (Claude, ChatGPT/Codex, Google/AGY) are not charged per token. The official cost endpoints (Anthropic Admin Cost Report, OpenAI Organization Costs) need an organization admin key and only report API-key billing, so they cannot cover subscription usage; they are not called. Long-context surcharges, batch/priority tiers and Claude fast mode multipliers are not applied because the transcripts only give per-model aggregates for them.

### 0.106.0 `21ef1f47` / mintcli adapter 1.27.0

- Rebuilt the MIT session-detail parser from the official tag (covers v0.104.0, v0.105.0 and v0.106.0). Only one bundle input changed: the OpenCode reader opens its database through the shared `sqliteReadOnly.openDb` (adds `query_only` and `temp_store = MEMORY`), so `src/shared/sqliteReadOnly.js` is now the 28th entry in `inputs`. mintcli calls only the Codex and Claude transcript parsers, whose inputs did not change; their output over 121 real Codex and 25 real Claude transcripts is identical to 0.103.0. The upstream license is byte-identical.
- Adopted from upstream's Tokscale 4.24 update (#1794): older Antigravity route and placeholder IDs are priced as their upstream Gemini 4 names, e.g. `gemini-pro-orchestrator` → `gemini-4-carbon` and `gemini-flash-worker-agy` → `gemini-4-hydrogen`. This only affects price lookup; history, reply evidence and model rows keep the reported label. The alias applies only when the label has no catalog price of its own, also after removing effort suffixes. Unlisted route IDs stay 未计价. The cost hover and pricing note mark alias-priced rows.
- Not applicable to the web adapter: Antigravity quota through `agy usage --json` (mintcli reads AGY quota through its own bridge), incremental Tokscale sync, quota history and proxy settings for quota probes, Devin/Volcengine/Alibaba/MiniMax/WorkBuddy provider changes, Edge Dock, Notch, widgets, desktop appearance, the website and CI.

### 0.109.0 `2d2062ff` / mintcli adapter 1.28.0

- Rebuilt the MIT session-detail parser from the official v0.109.0 tag (covers v0.107.0, v0.108.0 and v0.109.0; full commit `2d2062ffa11dd8c5b7609eac2f61283a55380fa2`).
- Adopted parser fix from upstream #1985 (`e2f460eb`): `parseCodexTranscript` now skips repeated Codex `token_count` usage records sharing the same timestamp, cumulative totals and per-turn counters while preserving subsequent turns with identical usage and retaining pending tool calls for the next valid turn.
- `vendor/provenance.json` `inputs` refreshed from the esbuild metafile (now 47 entries after upstream `sessionDetail.js` added local Antigravity session detail helpers). All exported parser functions match 0.106.0; parity verified across all live Codex (35) and Claude (2) transcripts. The upstream MIT LICENSE is byte-identical.
- Not applicable to the web adapter: Electron Edge Dock / macOS & Windows tray & widget updates, Hub/iCloud sync workers, desktop subscriptions/icon customization, Orca ACP / Qoder / Grok / OpenCode Go desktop limit collectors, Claude Cowork desktop titles, and desktop packaging/CI changes.

### 0.110.0 `3a328036` / mintcli adapter 1.29.0

- Rebuilt the MIT session-detail parser from the verified official `v0.110.0` tag (full commit `3a328036ffe32c01ca8d09579b058ad5d0acc9b6`). All 47 bundled inputs were refreshed from the esbuild metafile; 10 transitive inputs changed upstream (`clientSourceRegistration.js`, `clientSources.js`, `customScanPaths.js`, `providers/antigravity/acpPaths.js`, `providers/antigravity/sessionDetail.js`, `providers/claude/paths.js`, `providers/codex/localUsageStore.js`, `providers/codex/transcript.js`, `providers/hermes/profiles.js`, `sessionFiles.js`). All exported parser functions and live transcript outputs match `v0.109.0` across all 39 Codex and 1 Claude indexed transcripts; the upstream MIT `LICENSE` is byte-identical.
- Adapted bounded multi-frame Zstandard (`.jsonl.zst`) transcript reading for indexed Codex and Claude history scans, session snapshots, and archived Codex `session_index.jsonl` title lookups (matching upstream `providers/codex/transcript.js` bounds and `#2049`, with `O_NOFOLLOW`, 32 MiB compressed cap, 64 MiB decoded cap, and `ZSTD_d_windowLogMax: 26`). Plain `.jsonl` sessions keep streaming full-file scans and 4 MiB tail reads.
- Aligned Codex and Claude prompt cache-hit ratio reporting in the session inspector with upstream `v0.110.0` `sessionLive.js` (`sessionCacheHitPercent`), showing `输入中缓存读取占比` when prompt cache reads or writes are present while leaving zero-cache sessions unannotated. Added thousands digit grouping to per-million list-price hover text (`#2161`, complementing existing grouped `formatMonitorUsd` totals) and refreshed the bundled LiteLLM offline pricing snapshot (`c5c31c52`, 230 entries covering `gpt-6.3-astra` and `gemini/gemini-4-helium-eap`).
- Preserved all MintCLI customizations, including Gemini Teams / Enterprise `managed` quota support, per-request `tok/s`, cross-session per-model attribution, Antigravity `Claude → agy` and `ACP` multi-turn accounting with non-additive legacy snapshots, execution channel/plugin provenance, and isolated **思考翻译模型监控**.
- Not applicable to the web adapter (desktop / scanner / CLI / Hub runtimes only, not claimed as implemented web features): first-launch onboarding setup, Gemini browser-cookie limits, Hermes Agent Nous Portal limits, Dashboard plugin overview cards / top-level tabs / Model Intelligence plugin / Plugin UI kit, `token-monitor-cli` npm Agent & Hub terminal dashboard, smooth live-rate charts, Cloudflare Worker write reductions, Claude custom-scan-path / background-subagent desktop live turn-state scanner, Codex ChatGPT desktop Work-tab collection, Windows standalone Codex sign-in, GitHub Copilot proxy sign-in, MiMo Console cookie migration, Cursor Billing V2 collector, Muse/Antigravity Home limits presentation, email-masked limit account names, Edge Dock / Notch / Floating Bubble / Heatmap / Live Flow desktop UI, and Smart collection / Hub midnight rollover.

To regenerate the offline price snapshot, download the catalog and run from the mintcli root:

```sh
npx tsx --tsconfig server/tsconfig.json scripts/token-monitor-pricing-snapshot.ts /path/to/model_prices_and_context_window.json <40-char litellm commit>
```

### Adapter 1.30.0 · upstream 0.111.0

Regenerated the session-detail bundle from tag `v0.111.0` (`b260a6546c6abc75343c4a231e85f17b01216620`). Five bundled inputs changed, covering source registration, scan paths, Antigravity ACP and Orca directories, and OpenCode metadata caching. MintCLI continues to read indexed Codex and Claude history and native AGY sessions. The bundled path and cache helpers do not enable new indexed providers.

Monitor USD amounts now use cached decimal formatters for consistent rounding across chat, history and model totals. The existing sub-cent indicator, three decimals below one dollar and compact whole dollars from $1,000 are preserved. Pricing, per-turn model evidence, token rates, archive handling, AGY snapshots and separate translation monitoring are unchanged.

Desktop tray, quota presentation and updater changes, native Tokscale 4.26.1 scanning and watcher optimizations, and CLI/Hub pairing and synchronization changes remain outside the web adapter.

### Adapter 1.31.0 · upstream 0.112.0

Regenerated the session-detail bundle from tag `v0.112.0` (`eb161fe18153128b628bed10bc054a83ef9c862e`). Six bundled inputs changed: Raven and Augment source registration, the shared Antigravity session helper and a Codex cloud field. Indexed Codex, Claude and native AGY sessions parse to the same results as before. The new sources need the separate upstream scanner and are not claimed here.

This adapter adds usage that no indexed session reports. `supplemental-usage.service.ts` scans it after each checkpoint; unchanged files are skipped by size and modification time, and only hashed ids, model names and token counts are stored in `monitor_supplement_usage`:

- **AGY native conversations.** Every model response keeps its own usage in the conversation database. A conversation linked to a booked session adds only what exceeds that session. Conversations without a link add, as one group, only what exceeds the booked AGY sessions that have no native records. The result is a lower bound.
- **Codex and Claude subagents**, and transcripts that are no longer in the session list, such as threads left behind when a conversation moved to another engine. A forked Claude agent repeats messages of its parent; those are skipped. A transcript already booked under its own id is never added again.
- **Thinking translation**, from its existing log, and **titles, commit messages and side chats** sent through the text generation API, from this version on.

The usage dialog and the monitor show these sources separately from the sessions, together with a total. The per-model list still covers the listed sessions only.

Prices now include the surcharge tiers LiteLLM lists: long prompts are billed per request, and Fast or Priority only when the response itself reports that tier. Booked usage is repriced once. DeepSeek models, AGY display names and two more AGY route ids are priced. Models the catalog does not list, and calls whose tool does not report a model, stay unpriced.

Not covered: Codex image generation, helper requests Claude Code leaves out of its transcripts, and the Fast surcharge of Codex turns from before this version, whose tier was never recorded.

### Adapter 1.32.0 · upstream 0.114.0

Regenerated the session-detail bundle from tag `v0.114.0` (`cac270ee22f9eb05eaf0a7a5612773624da51dd7`). Five bundled files changed: CodeBuddy subagent lookup and turn records, compressed Codex transcript reading, OpenCode session metadata and a comment. The two parsers this adapter calls are unchanged, and indexed Codex and Claude transcripts parse to the same results as before.

The reminder dot now follows the parser code this adapter runs instead of every bundled file, and a failed release check no longer lights it. Of the 24 releases from 0.94.0 to 0.114.0, only 0.109.0 would have raised it.

The yearly recap, Cursor browser sign-in, Muse, Volcengine and WorkBuddy quotas, file watchers, Hub sync and window fixes need the upstream desktop app and are not claimed here.

### Adapter 1.33.0 · upstream 0.115.0

Regenerated the session-detail bundle from tag `v0.115.0` (`1544f4b311ba9b39c7d5f9ad854a8037cfa73289`). Six bundled files changed. One change is in code this adapter runs: when Claude Code reports the usage of one reply in several lines, the largest count of each field is kept instead of the first line (upstream #2269).

The adapter reads the same lines in two more places, which now follow the same rule: per-turn details with model, 1-hour cache and speed data, and the scan of subagents and unlisted transcripts. The transcripts indexed on this installation repeat identical counts on every line, so booked usage does not change.

Upstream also stops counting the shared history of a forked Antigravity conversation twice in its archive. The adapter keeps no such archive, and no response on this installation is stored in more than one conversation, so nothing was adapted.

The community leaderboard, WorkBuddy subagents, Codex Work collection, watcher, heatmap and Hub fixes need the upstream desktop app and are not claimed here.
