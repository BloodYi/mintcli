# 我的 Chrome (`my-chrome`)

MintCLI plugin that lets agents on the server drive your own local Chrome browser (using your existing login sessions) through a lightweight self-hosted Chrome extension over WebSocket.

## Contents

- `manifest.json` — MintCLI plugin manifest (`slot: "tab"`, `server: "server.mjs"`)
- `index.js` — Plugin tab UI (connection status, extension zip download, pairing code rotation, recent activity)
- `server.mjs` — Loopback control server + WebSocket bridge server (`MYCHROME_BRIDGE_PORT`, default `18470`)
- `cli.mjs` — `mychrome` CLI client for agents (`tabs`, `select`, `open`, `snapshot`, `click`, `type`, `screenshot`, `eval`, `cdp`, etc.)
- `lib/` — Bridge, snapshot, key mapping, zip packager, and tool handlers
- `extension/` — Unpacked Chrome extension source (auto-bundled with pairing code when downloaded from the plugin tab)

## Installation

1. Copy this directory into your MintCLI plugins folder (e.g. `~/.mintcli/plugins/my-chrome/`).
2. Install dependencies inside the plugin directory:
   ```bash
   npm install --omit=dev
   ```
3. (Optional) Create a `/usr/local/bin/mychrome` wrapper that executes `node /path/to/plugins/my-chrome/cli.mjs "$@"`.
4. Reverse-proxy your public `wss://<your-domain>/bridge` endpoint to `http://127.0.0.1:18470` and set `publicUrl` in `~/.mintcli/plugin-data/my-chrome/config.json`.
5. Enable **我的 Chrome** in MintCLI under **Settings → Plugins**, open the plugin tab, and download + load the extension in `chrome://extensions`.
