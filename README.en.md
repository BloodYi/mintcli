# MintCLI

**[简体中文](README.md) · English**　｜　[Quick start](#run-from-source) · [Accounts](#add-an-account-through-official-authorization) · [Configuration](#configuration) · [Documentation](#documentation)

**Run coding agents on your own computer or server. Manage projects, conversations and code from a browser.**

Start a change on your desktop, check the agent’s progress on your phone, then review the Git diff and run tests in the same workspace. To switch providers, preview the context you want to pass along before handing the conversation to another agent. Project files and commands stay on the host running MintCLI.

> MintCLI is an independently maintained modification of CloudCLI UI (https://github.com/siteboon/claudecodeui). It is not affiliated with or endorsed by the original authors. See [Source and license](#source-and-license).

## What you can do

| Workflow | Features |
| --- | --- |
| Organize projects | Browse conversations by project, search titles and messages, pin or archive sessions, and filter by task status. |
| Work with agents | Follow streaming replies and tool calls, attach files, branch conversations, preview handoffs and reconnect after an interruption. |
| Review changes | Browse files, edit code, preview Markdown, run terminal commands and inspect diffs, branches and worktrees in the Git panel. |
| Compare approaches | Start two worktrees from the same commit, assign each an agent, model and optional role, then review the results side by side. |
| Schedule work | Track running, queued, scheduled and failed tasks. When a session is busy, choose whether to wait, delay, skip or interrupt. |
| Review usage | Inspect available provider quotas, token trends, model usage and estimated project costs. Set budget reminders. Optionally start an account's 5-hour quota window automatically (off by default). |
| Manage skills | Browse installed skills by provider and project, search them, check where they come from and translate names and descriptions into Chinese. |
| Share progress | Create expiring, revocable links for live, read-only viewing. If you enable guest suggestions, each message needs your approval before it reaches the agent. |
| Customize the interface | Configure MCP servers and skills where supported, add plugins, and choose from 15 interface languages, light and dark themes, animated backgrounds, message bubbles and typography settings. |

**Example — compare two fixes.** Commit a reproducible case, open the workspace center from the checklist icon and start a comparison. Ask one agent for a minimal patch and the other for a refactor. Run the same tests in both worktrees before comparing their diffs. The worktrees isolate Git file changes but share the host’s processes and network. Both runs may incur charges.

## Providers and models

| Connection | How it works |
| --- | --- |
| Codex | ChatGPT browser or device authorization, account switching, reasoning effort and fast mode on supported models. |
| Claude Code | Separate authorization profiles with shared conversation history. |
| Cursor and OpenCode | Native CLI identities managed through the account dialog. |
| Antigravity | A [separate local bridge](native/antigravity-bridge/README.md) for accounts, conversations, attachments and streaming. |
| Compatible APIs | Saved Responses and Chat Completions endpoints, per-connection model catalogs and custom models. |

Provider capabilities and quota reporting vary. Project costs use available API prices and may differ from subscription charges or invoices. Budget reminders do not stop tasks. The general upload limit is 200 MiB for images, files and videos. Individual backends may impose lower limits.

## Workspace center

Open the checklist in the workspace header to review tasks, account quotas, project costs, comparisons, prompt templates, Git checkpoints and diagnostics. The [workspace and recovery guide](docs/workspace-center.zh-CN.md) covers scheduling policies, notifications, usage attribution and database recovery in Chinese.

## Run from source

Use Git, Node.js 22 or newer and npm. Install the native CLIs you plan to use on the host and make them available to the server process. You supply your own provider accounts or API access. This Bash example binds the server to the local machine.

```bash
git clone https://github.com/BloodYi/mintcli.git
cd mintcli
npm install
npm run build
HOST=127.0.0.1 npm run server
```

1. Open [http://127.0.0.1:3001](http://127.0.0.1:3001) and complete account and Git identity setup.
2. Open **Manage Accounts → Add account / API** and authorize a provider or configure a compatible API endpoint.
3. Select a project directory on the host, start a conversation and choose an account and model. A useful first prompt is “Explain the repository structure and show me how to run its tests.”

**Privacy and access.** Self-hosting gives you control over the workspace host. Prompts, code and attachments can still be sent to external providers according to your configuration. The terminal and agents can access files available to the service account. Use a dedicated account with limited permissions, protect remote access with HTTPS and access controls, and check conversations for sensitive material before sharing.

On machines with limited RAM, the frontend build can need a larger Node heap and sufficient available memory or swap:

```bash
NODE_OPTIONS=--max-old-space-size=3072 npm run build
```

For development:

```bash
npm run dev
```

## Check the MintCLI web version

Upstream application updates are disabled. MintCLI checks its own GitHub branch separately.

After sign-in, the browser checks the client build against [BloodYi/mintcli main](https://github.com/BloodYi/mintcli/commits/main/) in the background. Open the version row below **Settings** in the sidebar or mobile drawer, or the info icon in the collapsed sidebar. Select **Check for updates** to retry. The check never installs code or restarts services.

The build records the Git commit. For source archives without Git metadata, set `MINTCLI_BUILD_COMMIT` to the full 40-character source revision before running `npm run build`. The client queries the public GitHub API without login credentials or a referrer. If the branch differs, GitHub receives the build commit ID for comparison. Missing build metadata, network failures and API rate limits leave the update status unconfirmed.

## Check and update provider CLIs

Open **Settings → Agents → select a provider → Account** (设置 → 智能体 → 选择引擎 → 账户). Each of the five providers has **Check for updates / 检查更新** and **Update now / 立即更新** controls. Checks query npm for Codex, Claude and OpenCode, the official Cursor installer, and the Antigravity release manifest. A manual check bypasses the version cache; failed lookups are shown as unavailable.

Enable private managed installations on Linux or macOS before using the updater:

```bash
export MINTCLI_MANAGED_CLIS=1
export MINTCLI_CLI_ROOT="$HOME/.mintcli/cli"
export PATH="$MINTCLI_CLI_ROOT/bin:$PATH"
npm run cli:install
npm run server
```

Keep these variables in the server service environment. Updates install into a new provider-specific directory, validate the executable, then atomically switch its symlink. Previous releases stay available for recovery. Global npm packages and other projects are untouched. The CLI used by Codex chat, status, forks and the model catalog follows the same managed installation. Busy providers refuse updates; repeat requests share the running job and the interface recovers its result after navigation. On systemd hosts, set `MINTCLI_CLI_SYSTEMD=1` to run installers in temporary scopes under `mintcli.slice`. The [shared memory configuration](docs/systemd/README.md) sizes the pool from the VPS memory at boot and on systemd reload.

For Antigravity, start the private bridge with its own executable, HOME, account copies, conversation data and loopback port as described in its README, and configure `ANTIGRAVITY_WEB_URL` / `ANTIGRAVITY_ENV_FILE`. Do not attach managed updates to a different project's shared native service.

Verified releases on 2026-11-04: Codex **0.166.0**, Claude Code **2.1.318**, OpenCode **1.19.5**, Cursor **2026.10.22-27dcf5f**, Antigravity **1.5.0**. The updater fetches the latest release each time; this list is a dated record.

## Add an account through official authorization

In **Manage Accounts → Add account / API** (管理账号 → 添加账号 / API), choose the CLI and click **Open official authorization / Add account** (打开官方授权 / 添加账号). The official page opens directly; the same link stays visible in the dialog if the browser blocks a popup. A preliminary manual save is no longer required.

- **Codex:** Complete ChatGPT browser authorization, then paste the returned code or the full localhost callback address into the dialog if the browser cannot reach the server's callback. The server validates the state and forwards it only to the CLI's fixed loopback callback. Device-code login is also available.
- **Claude:** Paste the code returned by the official Claude page into the dialog.
- **agy:** Complete Google OAuth and paste the returned authorization code. The CLI runs in a fresh private home; only after success is the new account imported without switching the selected account.
- **Cursor:** Confirm the official browser login; the CLI completes automatically.
- **OpenCode:** The quick flow uses its native ChatGPT device authorization. Other providers remain available through the embedded native login terminal.

Cursor and OpenCode retain their CLI-owned current identity rather than introducing a separate multi-profile account store. Existing account selection stays unchanged when a new isolated Codex, Claude or agy account is added. Cancelled or failed attempts never count an old credential as a new successful login. Access and refresh tokens remain on the server; only authorization links, one-time codes and status are returned to the browser.

## Cursor and OpenCode login

Open **Manage Accounts** in the chat workspace and choose Cursor or OpenCode. Official login runs in an embedded terminal inside that same dialog; the previous Settings and onboarding login controls are replaced by the common account manager. These integrations use the native CLI-owned identity rather than copying credentials into a Codex profile.

Install the relevant native CLI on your host and ensure `cursor-agent` and `opencode` are on the server PATH. Cursor uses `cursor-agent login`; OpenCode uses `opencode auth login`. Status can be refreshed after authorization. No login command starts simply because you browse the account manager.

When the native login does not expose a readable remaining-quota response, mintcli displays an explicit unavailable state and links to the provider's official usage console. It does not infer a balance from session token counts.

## Configuration

The default listener is `0.0.0.0:3001`. Set `HOST` and `SERVER_PORT` to change it. Remote deployments need a reverse proxy with WebSocket support when proxying the application. See [.env.example](.env.example) for the base server settings. The custom integrations also recognize these environment variables:

| Variable | Purpose |
| --- | --- |
| `DATABASE_PATH` | SQLite database for this instance. |
| `CODEX_CONNECTIONS_ROOT` | Directory for saved Codex accounts and API connection profiles. Defaults to `connections` under the server user's home directory. |
| `CLAUDE_ACCOUNTS_ROOT` | Directory for isolated Claude account profiles. Defaults to `unified/claude` under the server user's home directory. |
| `CLAUDE_CLI_PATH` | Optional path to the native Claude executable. |
| `ANTIGRAVITY_WEB_URL` | Origin of the separately running local Antigravity web backend. Defaults to `http://127.0.0.1:3121`. Only loopback HTTP origins are accepted. |
| `ANTIGRAVITY_ENV_FILE` | Path to the existing Antigravity environment file containing `BASIC_AUTH_USER` and `BASIC_AUTH_PASS`. Set this explicitly for your installation. |
| `AGY_DEFAULT_PROJECT` | Default workspace for imported Antigravity conversations. Set this to your own project directory. |

Antigravity support uses a separately running compatible backend. A source snapshot for a private bridge is included in [native/antigravity-bridge](native/antigravity-bridge/README.md); credentials and account data remain local. Antigravity MCP and skill configuration remain managed by its native backend.

Saved credentials, account profiles, databases, conversation files, local proxy configuration, and deployment backups are runtime data and are not part of this repository.

## Backups and recovery

Run one scheduler per database. The backup command copies SQLite data only. Back up project files, CLI sessions, authorization directories, attachments, plugins and browser settings separately. Store backups in a restricted directory. From a source build, replace `mintcli` with `node dist-server/server/modules/cli/cli.js`.

```bash
mintcli doctor
mintcli backup --file /secure/mintcli-snapshot.db
mintcli restore --file /secure/mintcli-snapshot.db --database-path /secure/mintcli-restored.db
mintcli doctor --database-path /secure/mintcli-restored.db
```

Restore writes a new file without switching the running instance. Verify the restored database, permissions and pending jobs before pointing the service at it. Some scheduled messages in an older backup may already have run.

## Validation

Run the type checks, tests, build and lint before deploying a change:

```bash
npm run typecheck
NODE_ENV=test npm run test:client -- --maxWorkers=1 --minWorkers=1
npm test
npm run build
npm run lint
```

## Documentation

- [Bundled and companion plugins](plugins/README.md) · Local PC (`local-pc`), My Chrome (`my-chrome`), CloakBrowser / Patchright (`cloakbrowser`), Token Monitor (`token-monitor`), built-in GitHub, and ChatGPT Dots MCP manifest
- [Chat runtime architecture](docs/architecture/README.md) · WebSocket transport, streaming, handoff, message history and scrolling
- [Workspace center and data recovery](docs/workspace-center.zh-CN.md) · Scheduling, usage, checkpoints and backups (Chinese)
- [Nginx subpath template](docs/nginx-subpath-template.conf) · [systemd memory settings](docs/systemd/README.md) · [Antigravity bridge](native/antigravity-bridge/README.md)
- [Report an issue](https://github.com/BloodYi/mintcli/issues) · [Commit history](https://github.com/BloodYi/mintcli/commits/main/)

## Source and license

> CloudCLI UI (https://github.com/siteboon/claudecodeui)

Originally developed by Siteboon AI B.V. and contributors. MintCLI contributors have independently maintained this modified version since 2026. It is not an official release of the original project.

MintCLI is released under the [GNU Affero General Public License v3.0 or later](LICENSE), including the additional terms under Section 7 at the end of the license. Preserve the copyright notices and [NOTICE](NOTICE). If you run a modified version for users over a network, Section 13 requires you to offer them access to its corresponding source.
