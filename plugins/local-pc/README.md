# 我的电脑 · Local PC (`mintcli-local-pc`)

让 `mintcli` 中的**任意模型与 Agent**（Claude、Codex、Antigravity、Cursor、OpenCode）无论你在哪台电脑打开网页，都能安全查看并操作**当前正在使用网页的这台电脑**。

## 架构概览

1. **网页锚点路由（Zero-Port / Rides on `mintcli` WSS + JWT）**
   - 浏览器通过 `mintcli` 内置的 `/plugin-ws/local-pc` 与 `/api/plugins/local-pc/rpc/*` 接入插件服务端。
   - 无需单独开公网端口，无需单独配置 Cloudflare Tunnel，也不用将长期登录凭据存到每台电脑。
   - 服务端默认采用「自动跟随当前活跃网页」策略：在哪台电脑打开并使用 `mintcli`，工具调用就自动路由到那台电脑。
   - 固定某台电脑后，它离线时操作会直接报错（`pinned_offline`），绝不会转到其他电脑；固定状态在服务重启后保留。

2. **两种本地连接模式（自由选择）**
   - **模式 1：浏览器零安装挂载文件夹**（Chrome / Edge `showDirectoryPicker`）
     - 点一下「挂载本机文件夹」，即可在只读或读写模式下让模型列出、搜索、读取、写入该目录；切换回「聊天」标签页连接保持不断开，关闭网页自动断开。
   - **模式 2：本机全能伴侣 (`companion/pc-agent.mjs`)**
     - 零外部依赖的纯 Node.js 回环守护程序（仅监听 `127.0.0.1:18471`），配合网页或可选的 Chrome 扩展 (`extension/`)，支持多根目录、高速文件检索以及受 `--allow-write` / `--allow-exec` 开关控制的命令行执行。
     - 安全边界：严格限定在授权根目录内，阻止路径穿越、悬空符号链接写入逃逸以及默认屏蔽 `.ssh` / `.gnupg` / `.aws` 等敏感目录。

3. **全模型 / 全 Agent 统一暴露**
   - **MCP Server (`mcp-server.mjs`)**：零外部依赖的 stdio MCP 服务端，提供 `pc_status`、`pc_select_device`、`pc_list`、`pc_search`、`pc_read`、`pc_stat`、`pc_write`、`pc_exec`、`pc_pull`（电脑 → 服务器，任意文件）、`pc_push`（服务器 → 电脑），通过 `register-mcp.mjs` 一键注册到 Claude、Codex、Cursor、OpenCode、Antigravity。
   - **CLI (`cli.mjs` / `localpc`)**：支持任意具备终端能力的 Agent 直接调用 `localpc status` / `localpc list` / `localpc read` / `localpc search` / `localpc write` / `localpc exec` / `localpc pull` / `localpc push`。

## 安装与启用

1. 将本目录复制到 MintCLI 插件目录（例如 `~/.mintcli/plugins/local-pc/`）：
   ```bash
   cp -r plugins/local-pc ~/.mintcli/plugins/local-pc
   ```
2. 注册 MCP 到所有已安装引擎（Claude / Codex / Cursor / OpenCode / Antigravity）：
   ```bash
   node ~/.mintcli/plugins/local-pc/register-mcp.mjs
   # 如需移除注册：
   node ~/.mintcli/plugins/local-pc/register-mcp.mjs --remove
   ```
3. （可选）创建 `/usr/local/bin/localpc` 命令行快捷方式：
   ```bash
   cat <<'EOF' > /usr/local/bin/localpc
   #!/bin/sh
   exec node ~/.mintcli/plugins/local-pc/cli.mjs "$@"
   EOF
   chmod +x /usr/local/bin/localpc
   ```
4. 在 MintCLI 的 **设置 → 插件** 中启用 **我的电脑 · Local PC**，打开插件标签页即可挂载目录，或点「下载电脑端安装包」。安装包含伴侣、两个 Chrome 扩展和 Windows 安装脚本：`install-full.bat` / `install-readonly.bat` 装到 `%USERPROFILE%\mintcli-pc`，后台运行并登录自启（HKCU Run 键 `MintcliLocalPC`），`uninstall.bat` 取消。Local PC 扩展的权限在打包时限定为下载它的那个网址。

## 运行测试

从仓库根目录运行：

```bash
node --test plugins/local-pc/tests/
```

`index.js` 和 `companion/pc-agent.mjs` 必须各自是单个文件，两者之间 `<shared-text>` 标记内的代码要保持一致（有测试检查）。
