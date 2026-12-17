# MintCLI Plugins

本目录收录 MintCLI 内置及配套插件的完整源码、扩展、服务端、MCP 桥接与 CLI 工具。

## 插件清单

| 插件目录 | 名称 | 核心功能 | 协议 / 调用方式 |
| --- | --- | --- | --- |
| [`local-pc`](local-pc/README.md) | **我的电脑 · Local PC** | 无论在何处打开 MintCLI 网页，让 Claude / Codex / Antigravity / Cursor / OpenCode 等任意模型安全查看和操控当前电脑：支持浏览器零安装挂载文件夹、本机全能伴侣（多根目录 + `pc_exec`）以及可选 Chrome 保活扩展。 | `/plugin-ws/local-pc`、stdio MCP (`mintcli-local-pc`)、`localpc` CLI |
| [`my-chrome`](my-chrome/README.md) | **我的 Chrome** | 让服务器上的 Agent 通过轻量自托管 Chrome 扩展与 CDP 透传直接操控你本机带登录态的 Chrome（看标签页、页面结构快照、点击、输入、截图、等待、弹窗处理、受限网站黑名单与急停）。 | 自托管 WSS Bridge (`18470`)、`mychrome` CLI |
| [`cloakbrowser`](cloakbrowser/README.md) | **CF 穿透 · CloakBrowser / Patchright** | 隐身浏览器页面抓取，支持在 **CloakBrowser**（`cb_` 密钥，单并发排队）与 **Patchright**（开源免密钥、支持并发）之间一键切换，获取截图、纯文本和完整 HTML。 | 插件页 RPC、`cf-fetch` CLI |
| [`token-monitor`](token-monitor/README.md) | **Token Monitor · 真实返回与用量** | 全模型累计 Token 用量与 API 等价费用（LiteLLM 标价）、模型输出速度（`tok/s`）、历史会话归档、真实返回模型核验及思考翻译监控与自动容灾。 | 内置服务端接口 + 工作台监控窗口 |
| [`github`](github/README.md) | **GitHub**（内置） | 随 MintCLI 默认加载的 GitHub 插件页，集成仓库/PR 视图与巡检。 | 内置加载（`plugins/github`） |
| [`chatgpt-dots-mintcli`](chatgpt-dots-mintcli/) | **ChatGPT Dots / Codex MCP** | 用于将外部 ChatGPT Dots / Codex 客户端通过 Streamable HTTP + OAuth 2.1 接入 MintCLI 的插件清单模板（使用前将 `your-mintcli-host.example` 替换为你的域名）。 | Streamable HTTP MCP (`/mcp`) |

## 快速安装到运行目录

`github` 插件由 MintCLI 直接内置加载；其余工作台插件（`local-pc`、`my-chrome`、`cloakbrowser`、`token-monitor`）复制到运行用户的 `~/.mintcli/plugins/` 目录后，在 **设置 → 插件** 启用即可：

```bash
mkdir -p ~/.mintcli/plugins
cp -r plugins/local-pc plugins/my-chrome plugins/cloakbrowser plugins/token-monitor ~/.mintcli/plugins/
```

各插件的可选依赖（例如 `my-chrome` 的 `npm install --omit=dev`、`local-pc` 的 `node register-mcp.mjs`、`cloakbrowser` 的 Python 引擎）请参考对应插件目录内的 `README.md`。
