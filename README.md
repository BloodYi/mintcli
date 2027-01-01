# MintCLI

**简体中文 · [English](README.en.md)**　｜　[快速开始](#快速开始) · [账号与模型](#账号与模型) · [部署与维护](#部署与维护) · [技术文档](#技术文档)

**在自己的电脑或服务器上运行 AI 编程助手，用浏览器管理项目、对话和代码。**

MintCLI is a self-hosted coding workspace for Codex, Claude Code, Cursor, OpenCode, Antigravity and compatible APIs. [Read the English guide →](README.en.md)

你可以在电脑上让助手修改代码，在手机上查看进度，回到工作区直接检查 Git 差异、运行测试并提交。需要换模型时，可以先预览要交接的上下文，再让另一个引擎接手。项目文件和命令执行环境都在运行 MintCLI 的主机上。

> MintCLI 是独立维护的修改版，原项目为 CloudCLI UI (https://github.com/siteboon/claudecodeui)。本项目与原作者无隶属关系，未经其背书。详见[来源与许可](#来源与许可)。

## 工作区能做什么

| 场景 | 功能 |
| --- | --- |
| 管理多个项目 | 按项目浏览会话，搜索标题和消息正文，固定或归档对话，按任务状态筛选。 |
| 与助手协作 | 流式查看回复、工具调用和运行状态。支持附件、会话分支、上下文交接和断线恢复。 |
| 审查代码 | 浏览文件、编辑代码、预览 Markdown，在终端运行命令，用 Git 面板检查差异、管理分支和工作树。 |
| 比较两种方案 | 从同一 Git 提交创建两个工作树，分别指定引擎、模型和角色，并排检查两组结果。 |
| 安排长任务 | 在任务中心查看运行、排队、定时和失败记录。忙碌时可等待空闲、延后、跳过或中断当前任务。 |
| 跟踪用量 | 查看可用的账号额度、Token 趋势、模型用量和项目成本估算，设置预算提醒。可按账号开启 5 小时额度窗口的自动启动（默认关闭）。 |
| 管理技能 | 在技能中心按引擎和项目浏览已安装的 Skills，搜索、查看来源，并可将英文名称和说明翻译成中文。 |
| 分享进度 | 创建有时限、可撤销的访客链接。访客可实时只读查看对话。开启提议后，消息仍须经你批准才会发送。 |
| 扩展和个性化 | 按引擎能力配置 MCP、Skills 和插件。支持 15 种界面语言、浅色与深色主题、动态背景、消息气泡和字体调整。 |

**示例：比较两个修复方案。** 先把可复现的问题提交到 Git，再从工作区顶部的任务中心启动并排对比。让一个助手做最小修复，另一个重构相关模块。分别运行相同测试，再比较差异。两个工作树只隔离 Git 文件修改，仍共享主机进程和网络环境，两边都可能产生费用。

## 快速开始

准备 Node.js 22 或更高版本、npm 和 Git。以下命令适用于 Bash，默认示例仅允许本机访问。

```bash
git clone https://github.com/BloodYi/mintcli.git
cd mintcli
npm install
npm run build
HOST=127.0.0.1 npm run server
```

1. 打开 [http://127.0.0.1:3001](http://127.0.0.1:3001)，完成初始账号和 Git 身份设置。
2. 在聊天工作区打开 **管理账号 → 添加账号 / API**，完成所选引擎的授权，或填写兼容 API 的连接信息。
3. 选择主机上的项目目录，新建会话，选择账号和模型。可以先让助手说明项目结构和测试命令，再决定要做哪些修改。

使用原生引擎时，需要在主机上安装相应 CLI，并确保服务进程能找到它。模型服务、账号和额度由你选择的提供方提供。图片、文件和视频的通用上传上限为 200 MiB，具体后端可能有更低限制。

## 账号与模型

| 接入方式 | 授权与使用 |
| --- | --- |
| Codex | 支持 ChatGPT 浏览器授权和设备码登录。回调无法直达服务器时，可粘贴返回码或完整的本机回调地址。支持的模型可调节推理强度和快速模式。 |
| Claude Code | 通过官方页面获取授权码。不同账号使用独立授权目录，可共享会话历史。 |
| Cursor | 使用 `cursor-agent login` 完成浏览器确认，沿用 CLI 当前身份。 |
| OpenCode | 支持 ChatGPT 设备授权，也可在内嵌终端用 `opencode auth login` 登录其他提供方。 |
| Antigravity | 通过独立运行的[本机桥接服务](native/antigravity-bridge/README.md)接入，支持 Google 授权、账号选择、对话、附件和流式回复。 |
| 兼容 API | 保存支持 Responses 或 Chat Completions 的端点，按连接加载模型列表或配置自定义模型。 |

**额度与费用。** 提供方没有公开剩余额度时，界面会标为不可用。项目费用按可获得的 API 价格估算，不能替代订阅账单。预算提醒不会自动停止任务。

**隐私与权限。** 自托管让你控制工作区所在的主机。发送给外部模型的提示词、代码和附件仍会按所选引擎的配置传输。终端和编程助手可访问服务账号有权操作的文件。建议使用专用低权限账号，远程访问时配置 HTTPS 和访问控制，分享会话前检查敏感内容。

## 部署与维护

基础配置见 [`.env.example`](.env.example)。服务默认监听 `0.0.0.0:3001`，上面的启动命令将监听地址限定在本机。远程部署时，反向代理需要支持 WebSocket。

| 变量 | 用途 |
| --- | --- |
| `HOST`、`SERVER_PORT` | 服务监听地址和端口。 |
| `DATABASE_PATH` | 指定实例使用的 SQLite 数据库。 |
| `CODEX_CONNECTIONS_ROOT` | Codex 账号和 API 连接目录，默认位于服务用户主目录下的 `connections`。 |
| `CLAUDE_ACCOUNTS_ROOT`、`CLAUDE_CLI_PATH` | Claude 独立账号目录和可执行文件路径，默认账号目录为 `~/unified/claude`。 |
| `ANTIGRAVITY_WEB_URL`、`ANTIGRAVITY_ENV_FILE` | 本机桥接地址及认证环境文件。默认地址为 `http://127.0.0.1:3121`，仅接受回环 HTTP 地址。 |
| `AGY_DEFAULT_PROJECT` | 导入 Antigravity 对话时的默认项目目录。 |
| `MINTCLI_BUILD_COMMIT` | 缺少 Git 元数据时，在构建前提供完整的 40 位源码提交号。 |

### 版本检查与更新

登录后，浏览器会向 GitHub 公开 API 查询 [MintCLI 主分支](https://github.com/BloodYi/mintcli/commits/main/)。侧栏设置下方的版本入口可手动重查。查询不携带登录凭据或来源页，比较版本时会发送当前构建的提交号。网络异常、限流或缺少构建信息时，版本状态可能无法确认。网页检查不会自动安装代码或重启服务，原项目的应用更新通道已禁用。

引擎 CLI 独立更新。在 Linux 或 macOS 上需要托管安装时，可执行以下命令，并为服务保留相同环境变量。

```bash
export MINTCLI_MANAGED_CLIS=1
export MINTCLI_CLI_ROOT="$HOME/.mintcli/cli"
export PATH="$MINTCLI_CLI_ROOT/bin:$PATH"
npm run cli:install
```

在 **设置 → 智能体 → 选择引擎 → 账户** 中检查或更新。托管安装会先验证新版本，再切换符号链接，保留旧版本以便恢复。引擎忙碌时会拒绝更新。Antigravity 应使用专用桥接实例和独立数据目录。

### 备份与开发

数据库备份覆盖 SQLite 中的内容。项目文件、原生 CLI 会话、授权目录、附件、插件和浏览器本地设置需要另行保存。同一数据库只应运行一个任务调度器。备份、恢复和任务核对步骤见[任务中心与数据恢复](docs/workspace-center.zh-CN.md)。

```bash
npm run dev
```

提交改动前可运行以下检查。内存有限时，可用 `NODE_OPTIONS=--max-old-space-size=3072 npm run build` 构建，并确保主机有足够的可用内存或交换空间。

```bash
npm run typecheck
NODE_ENV=test npm run test:client -- --maxWorkers=1 --minWorkers=1
npm test
npm run build
npm run lint
```

## 技术文档

- [插件中心与配套插件源码](plugins/README.md) · Local PC（我的电脑）、我的 Chrome、CF 穿透（CloakBrowser / Patchright）、Token Monitor、GitHub 与 ChatGPT Dots MCP
- [聊天运行机制](docs/architecture/README.md) · WebSocket、流式消息、会话交接、历史加载与滚动
- [任务中心与数据恢复](docs/workspace-center.zh-CN.md) · 调度、成本统计、Git 检查点与备份
- [Nginx 子路径配置](docs/nginx-subpath-template.conf) · [systemd 内存配置](docs/systemd/README.md) · [Antigravity 桥接](native/antigravity-bridge/README.md)
- [提交问题或建议](https://github.com/BloodYi/mintcli/issues) · [查看提交记录](https://github.com/BloodYi/mintcli/commits/main/)

## 来源与许可

> CloudCLI UI (https://github.com/siteboon/claudecodeui)

原作由 Siteboon AI B.V. 及贡献者开发。MintCLI 自 2026 年起独立修改和维护，非原项目官方发行版。项目采用 [GNU AGPL v3.0 或更高版本](LICENSE)，包括许可文件末尾第 7 条附加条款。请保留版权声明与 [NOTICE](NOTICE)。根据第 13 条，通过网络向用户提供修改版时，须向这些用户提供获取对应源代码的途径。
