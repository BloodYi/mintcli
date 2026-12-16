# CF 穿透 · CloakBrowser (`cloakbrowser`)

MintCLI plugin wrapping [CloakBrowser](https://github.com/CloakHQ/CloakBrowser) (stealth Chromium) for fetching pages behind Cloudflare challenges, with a workspace tab UI and a `cf-fetch` CLI wrapper.

## Contents

- `manifest.json` — MintCLI plugin manifest (`slot: "tab"`, `server: "server.mjs"`)
- `index.js` — Plugin tab UI (URL fetch, license key management, options)
- `server.mjs` — Loopback RPC server (`127.0.0.1`, ephemeral port)
- `cf-fetch.py` — Standalone CloakBrowser Python fetcher
- `cf-fetch` — Shell wrapper reading the plugin's enabled switch and license key

## Installation

1. Copy this directory into your MintCLI plugins folder (e.g. `~/.mintcli/plugins/cloakbrowser/`).
2. Create a Python virtualenv with `cloakbrowser` installed and point `cf-fetch` / `server.mjs` to it.
3. Install `cf-fetch` into `/usr/local/bin/cf-fetch` (or another directory on `PATH`).
4. Enable **CF 穿透 · CloakBrowser** in MintCLI under **Settings → Plugins** and configure your license key in the plugin tab.
