# CF 穿透 · CloakBrowser / Patchright (`cloakbrowser`)

MintCLI plugin for browser-based page fetching with **two switchable engines**, a workspace tab UI, and a `cf-fetch` CLI wrapper:

- **CloakBrowser**: stealth Chromium build (requires a free or paid `cb_` license key; free plan allows 1 concurrent session and queues via `/run/cloakbrowser.lock`).
- **Patchright (keyless)**: open-source patched Playwright Chromium (`patchright`), requires **no license key** and no third-party validation server, and supports concurrent runs.

## Contents

- `manifest.json` — MintCLI plugin manifest (`v1.2.0`, `slot: "tab"`, `server: "server.mjs"`)
- `index.js` — Plugin tab UI (engine switcher, URL fetch, optional CloakBrowser license key management, CLI docs)
- `server.mjs` — Loopback RPC server (`127.0.0.1`, ephemeral port)
- `cf-fetch.py` — Standalone Python fetcher supporting `--engine cloakbrowser|patchright`
- `cf-fetch` — Shell wrapper reading the plugin's enabled switch, selected engine, and optional CloakBrowser key

## Installation

1. Copy this directory into your MintCLI plugins folder (e.g. `~/.mintcli/plugins/cloakbrowser/`).
2. Create a Python virtualenv and install whichever engine(s) you want:
   ```bash
   # Open-source keyless engine (no key required):
   pip install patchright && patchright install chromium

   # Optional CloakBrowser engine (requires free/paid cb_ key):
   pip install cloakbrowser
   ```
3. Install `cf-fetch` into `/usr/local/bin/cf-fetch` (or set `CLOAKBROWSER_PYTHON`, `CLOAKBROWSER_FETCH_PY`, `MINTCLI_DATA_DIR` as needed).
4. Enable **CF 穿透 · CloakBrowser** in MintCLI under **Settings → Plugins**, open the plugin tab, and pick **Patchright（免密钥）** or **CloakBrowser**.

## CLI Usage

```bash
cf-fetch https://example.com                               # uses engine selected in plugin UI
cf-fetch https://example.com --engine patchright           # force keyless Patchright
cf-fetch https://example.com --engine cloakbrowser         # force CloakBrowser
cf-fetch URL --html page.html --screenshot s.png --text
```
