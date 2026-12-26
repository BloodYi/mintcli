"""Builds the prompt text for a turn: the system texts, the attachments and the earlier messages."""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from armor_engine import is_pure_history_refusal, soften_prompt, strip_block_echo, strip_foreign_armor
from transam_engine import sanitize_transam_history_content
import chat_request

DOWNLOAD_LINK_INSTRUCTION = (
    "当用户需要查看或获取图片、视频时，请直接使用 Markdown 语法 ![说明](文件相对或绝对路径) 嵌入到回复中，聊天界面会直接显示图片和播放视频；"
    "当用户需要获取或下载其他文件时，如果你生成或修改了文件，请在回答中提供文件下载链接，格式为 [📥 点击下载 文件名](/api/download?path=文件相对或绝对路径)，客户端即可直接下载到本地电脑。"
)

DIRECT_EXECUTION_INSTRUCTION = (
    "当用户要求开发、修改、运行、排查、部署项目或执行自动化任务时，请直接调用可用工具（读写文件、搜索代码、运行命令、管理后台任务）完成操作并验证结果，"
    "不要声称处于只读或无工具模式，也不要停下来让用户先回复“执行”或二次确认。"
)

DEFAULT_SYSTEM = (
    "You are a helpful, concise engineering assistant working with a user in a web UI. "
    "Provide clear answers in Markdown and act directly with your available tools when tasks require inspecting files, editing code, or running commands. "
    f"{DIRECT_EXECUTION_INSTRUCTION}"
    f"{DOWNLOAD_LINK_INSTRUCTION}"
)

THINKING_PROMPT_PREFIX = (
    "[回答时可先简要说明解题思路或理由，再给出最终答案。]"
)


def format_message_content(m: chat_request.Message) -> str:
    content = (m.content or "").strip()
    if m.attachments:
        att_lines = []
        for att in m.attachments:
            if not isinstance(att, dict):
                continue
            name = att.get("filename") or att.get("name") or "file"
            path = att.get("path") or att.get("url") or ""
            mime = str(att.get("mimeType") or "")
            is_img = bool(att.get("is_image") or mime.startswith("image/"))
            if is_img:
                att_lines.append(f"[附带图片: {name} (本地路径: {path})。请使用相应工具查看此图片内容并作答。]")
            else:
                att_lines.append(f"[附带文件: {name} (本地路径: {path})。请使用相应工具查看此文件内容并作答。]")
        if att_lines:
            prefix = "\n".join(att_lines)
            content = f"{prefix}\n\n{content}" if content else prefix
    return content


def render_prompt(messages: list[chat_request.Message], system: str | None, thinking: bool | None = None) -> str:
    """Flatten a chat history into a single prompt for agy print mode."""
    sys_txt = (system or DEFAULT_SYSTEM).strip()
    if thinking:
        sys_txt = f"{sys_txt}\n\n{THINKING_PROMPT_PREFIX}"
    lines = [sys_txt, "", "--- Conversation so far ---"]
    for m in messages:
        role = {"user": "User", "assistant": "Assistant", "system": "System"}.get(
            m.role, m.role.capitalize()
        )
        lines.append(f"{role}: {format_message_content(m)}")
    lines.append("--- End conversation ---")
    lines.append("")
    lines.append("Reply as the Assistant to the last User message. "
                 "Output only your reply, with no role prefix.")
    return "\n".join(lines)


_HISTORY_TRUNCATE_MARKER = "\n... [内容过长已截断] ...\n"
_HISTORY_MAX_BYTES = 48 * 1024
_CLAUDE_AGY_HISTORY_MAX_BYTES = 96 * 1024
_HISTORY_MIN_EXCERPT_BYTES = 512
_FENCE_LINE_RE = re.compile(r"^[ ]{0,3}(`{3,}|~{3,})")


def _scan_unclosed_fence(chunk: str) -> str | None:
    open_fence: str | None = None
    for line in chunk.splitlines():
        m = _FENCE_LINE_RE.match(line)
        if not m:
            continue
        token = m.group(1)
        if open_fence is None:
            open_fence = token
        elif token[0] == open_fence[0] and len(token) >= len(open_fence) and not line[m.end() :].strip():
            open_fence = None
    return open_fence[:3] if open_fence else None


def _truncate_utf8_head_tail(text: str, max_bytes: int) -> str:
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text
    marker_bytes = _HISTORY_TRUNCATE_MARKER.encode("utf-8")
    fence_slack = 10
    if max_bytes <= len(marker_bytes) + fence_slack + 16:
        return encoded[:max(0, max_bytes)].decode("utf-8", errors="ignore")
    budget = max_bytes - len(marker_bytes) - fence_slack
    head_budget = budget // 2
    tail_budget = budget - head_budget
    head = encoded[:head_budget].decode("utf-8", errors="ignore").rstrip()
    tail = encoded[-tail_budget:].decode("utf-8", errors="ignore").lstrip()
    head_fence = _scan_unclosed_fence(head)
    tail_fence = _scan_unclosed_fence(tail)
    close_head = f"\n{head_fence}" if head_fence else ""
    open_tail = f"{tail_fence}\n" if tail_fence else ""
    return f"{head}{close_head}{_HISTORY_TRUNCATE_MARKER}{open_tail}{tail}"


def _summarize_assistant_tool_steps(row: dict) -> str:
    """Build a compact single-line summary of prior tool calls so stateless Claude->agy turns retain file/command context."""
    steps = row.get("steps")
    if not isinstance(steps, list) or not steps:
        return ""
    items: list[str] = []
    for step in steps:
        if not isinstance(step, dict) or step.get("type") != "tool_use":
            continue
        label = str(step.get("toolLabel") or step.get("toolName") or "").strip()
        inp = step.get("toolInput")
        if isinstance(inp, dict):
            raw_name = str(step.get("toolName") or label)
            short_fast = re.sub(r"^(?:mcp_ide-tools_)?(?:mcp__agy-fast_[^_]+__|mcp_agy-fast_[^_]+_|agy-fast:)", "", raw_name)
            if short_fast in ("apply_edits", "batch_search", "quick_outline", "read_slices", "run_checks"):
                edits = inp.get("edits")
                if isinstance(edits, list) and edits:
                    paths = [Path(str(e.get("path"))).name for e in edits[:3] if isinstance(e, dict) and e.get("path")]
                    suffix = f" +{len(edits) - 3}" if len(edits) > 3 else ""
                    label = f"{short_fast}({', '.join(paths)}{suffix})" if paths else f"{short_fast}({len(edits)} files)"
                elif isinstance(inp.get("paths"), list) and inp["paths"]:
                    paths = [Path(str(p)).name for p in inp["paths"][:3] if p]
                    suffix = f" +{len(inp['paths']) - 3}" if len(inp["paths"]) > 3 else ""
                    label = f"{short_fast}({', '.join(paths)}{suffix})"
                elif isinstance(inp.get("toolSummary"), str) and inp["toolSummary"].strip():
                    label = f"{short_fast}: {inp['toolSummary'].strip()[:48]}"
        if not label:
            continue
        label = re.sub(r"\s+", " ", label)[:72]
        if step.get("status") in ("error", "failed"):
            label += " [err]"
        if not items or items[-1] != label:
            items.append(label)
    if not items:
        return ""
    omitted = max(0, len(items) - 10)
    shown = items[-10:]
    prefix = f"+{omitted} earlier, " if omitted else ""
    summary = f"[Prior tool actions: {prefix}{'; '.join(shown)}]"
    return summary[:520]


def soften_messages_for_outbound(messages: list[chat_request.Message]) -> tuple[list[chat_request.Message], list[str]]:
    """Soften user message text and strip conflicting foreign persona blocks without mutating saved chat snapshots."""
    out: list[chat_request.Message] = []
    all_hits: list[str] = []
    for m in messages:
        if m.role == "user" and m.content:
            cleaned, foreign_removed = strip_foreign_armor(m.content)
            softened, hits = soften_prompt(cleaned)
            if foreign_removed > 0:
                hits = [*hits, "foreign-armor-stripped"]
            if hits or softened != m.content:
                all_hits.extend(hits)
                out.append(m.model_copy(update={"content": softened}))
                continue
        out.append(m)
    return out, all_hits


def _recent_saved_messages(
    history: list[dict],
    max_bytes: int = _HISTORY_MAX_BYTES,
    *,
    soften_user: bool = False,
    sanitize_transam: bool = False,
    include_tool_summary: bool = False,
) -> list[chat_request.Message]:
    # Leave room for Claude's system instructions and tool definitions.
    recent: list[chat_request.Message] = []
    remaining = max_bytes
    seen_latest_assistant = False
    for row in reversed(history):
        if row.get("role") not in ("user", "assistant") or row.get("status") in ("error", "stopped"):
            continue
        raw_content = row.get("content") if isinstance(row.get("content"), str) else ""
        if sanitize_transam and raw_content and row.get("role") == "assistant":
            raw_content = sanitize_transam_history_content(
                raw_content,
                is_latest_assistant=not seen_latest_assistant,
            )
            seen_latest_assistant = True
        if soften_user and raw_content:
            raw_content, _ = strip_block_echo(raw_content)
            raw_content, _ = strip_foreign_armor(raw_content)
            if row.get("role") == "assistant" and is_pure_history_refusal(raw_content):
                # Prevent prior unarmored refusals or filter blocks from poisoning subsequent turns.
                continue
            if row.get("role") == "user":
                raw_content, _ = soften_prompt(raw_content)
        if include_tool_summary and row.get("role") == "assistant":
            tool_summary = _summarize_assistant_tool_steps(row)
            if tool_summary:
                raw_content = f"{tool_summary}\n{raw_content}" if raw_content.strip() else tool_summary
        attachments = row.get("attachments") if isinstance(row.get("attachments"), list) else None
        formatted = format_message_content(chat_request.Message(role=row["role"], content=raw_content, attachments=attachments))
        if not formatted.strip():
            continue
        encoded = formatted.encode("utf-8")
        if len(encoded) > remaining:
            if remaining >= _HISTORY_MIN_EXCERPT_BYTES:
                recent.append(chat_request.Message(role=row["role"], content=_truncate_utf8_head_tail(formatted, remaining)))
            break
        remaining -= len(encoded)
        recent.append(chat_request.Message(role=row["role"], content=formatted))
    recent.reverse()
    return recent


def render_claude_agy_prompt(history_messages: list[chat_request.Message], current_messages: list[chat_request.Message]) -> str:
    """Format user prompt for Claude Code without injecting native agy's no-tool system prompt."""
    if not history_messages and len(current_messages) == 1 and current_messages[0].role == "user":
        return format_message_content(current_messages[0])
    lines: list[str] = []
    if history_messages:
        lines.append("--- Prior conversation ---")
        for m in history_messages:
            role = {"user": "User", "assistant": "Assistant", "system": "System"}.get(
                m.role, m.role.capitalize()
            )
            lines.append(f"{role}: {format_message_content(m)}")
        lines.append("--- End prior conversation ---")
        lines.append("")
    if len(current_messages) == 1 and current_messages[0].role == "user":
        lines.append(format_message_content(current_messages[0]))
    else:
        for m in current_messages:
            role = {"user": "User", "assistant": "Assistant", "system": "System"}.get(
                m.role, m.role.capitalize()
            )
            lines.append(f"{role}: {format_message_content(m)}")
    return "\n".join(lines)


# Appended via official `agy acp` `_meta.antigravity.systemPrompt.append` when
# Claude -> agy mode is active with an Orchestrator model. Enhances engineering
# workflow without spoofing identity or disabling agy's native toolset /
# Gemini 4 Hydrogen handoff.
CLAUDE_CODE_ORCHESTRATOR_PROMPT = (
    "Engineering workflow guidance (Claude Code style):\n"
    "- Read and inspect relevant files before editing; never guess file contents, paths, or symbols.\n"
    "- Prefer dedicated file, search, and edit tools over raw shell commands when available, and run independent read-only inspections in parallel.\n"
    "- When you have enough information to act, act directly without redundant preamble or narrating unused alternatives.\n"
    "- Keep changes focused on the user's goal, verify edits with relevant typecheck/tests/build commands, and report outcomes faithfully (exact test results, any failures, or any skipped steps) without hedging.\n"
    "- Before destructive, hard-to-reverse, or outward-facing actions (such as deleting files, pushing, or publishing), inspect the target and confirm unless explicitly instructed.\n"
    "- Keep responses concise, structured in GitHub-flavored Markdown, and reference files with clickable paths."
)


def claude_agy_system_append(system: str | None) -> str:
    parts: list[str] = []
    if system and system.strip():
        parts.append(system.strip())
    if not any(DIRECT_EXECUTION_INSTRUCTION in part for part in parts):
        parts.append(DIRECT_EXECUTION_INSTRUCTION)
    if not any(DOWNLOAD_LINK_INSTRUCTION in part for part in parts):
        parts.append(DOWNLOAD_LINK_INSTRUCTION)
    return "\n\n".join(parts)


def claude_agy_orchestrator_system_append(
    system: str | None,
    output_style: dict[str, Any] | None = None,
) -> str:
    parts: list[str] = []
    if not output_style or output_style.get("keep_coding_instructions", False):
        parts.append(CLAUDE_CODE_ORCHESTRATOR_PROMPT)
    if output_style and output_style.get("body"):
        parts.append(str(output_style["body"]).strip())
    base = claude_agy_system_append(system)
    if base:
        parts.append(base)
    return "\n\n".join(parts)


def prompt_with_saved_history(
    req: chat_request.ChatRequest,
    history: list[dict],
    *,
    claude_agy: bool = False,
    agent_acp: bool = False,
    soften_history: bool = False,
    sanitize_transam: bool = False,
) -> str:
    use_agent_prompt = claude_agy or agent_acp
    recent = _recent_saved_messages(
        history,
        max_bytes=_CLAUDE_AGY_HISTORY_MAX_BYTES if claude_agy else _HISTORY_MAX_BYTES,
        soften_user=soften_history,
        sanitize_transam=sanitize_transam,
        include_tool_summary=use_agent_prompt,
    )
    if use_agent_prompt:
        rendered = render_claude_agy_prompt(recent, req.messages)
        if agent_acp and req.thinking and rendered:
            return f"{THINKING_PROMPT_PREFIX}\n\n{rendered}"
        return rendered
    return render_prompt([*recent, *req.messages], req.system, thinking=req.thinking)
