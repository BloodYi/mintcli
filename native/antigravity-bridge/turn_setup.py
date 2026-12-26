"""What the chat page and the OpenAI-style address both work out before a turn starts."""
from __future__ import annotations

import asyncio
import logging
from typing import Any

from armor_engine import get_armor_system_directive
from transam_engine import get_transam_system_directive
from agy_fast_engine import get_agy_fast_mcp_config, get_agy_fast_status, get_agy_fast_system_directive
import account_store
import agy_models
import bridge_settings as settings
import chat_prompts
import chat_request
import conversation_store

logger = logging.getLogger("antigravity-chat")


def resolve_agy_fast_turn() -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    cfg = get_agy_fast_mcp_config()
    if not cfg.get("installed"):
        return cfg, None
    st = get_agy_fast_status()
    meta = {
        "enabled": True,
        "version": st.get("installed_version"),
        "server_name": cfg.get("server_name"),
        "tools": cfg.get("tools", []),
    }
    return cfg, meta


def compose_system_append(
    base_system: str | None,
    *,
    use_armor: bool = False,
    use_transam: bool = False,
    use_agy_fast: bool = False,
    agy_fast_mode: str = "acp",
    target_cwd: str | None = None,
    include_agy_fast_snapshot: bool = True,
    agy_fast_session_key: str | None = None,
    agent_tools: bool = False,
    model: str | None = None,
    model_label: str | None = None,
    is_continue: bool = False,
) -> str | None:
    parts: list[str] = []
    if base_system and base_system.strip():
        parts.append(base_system.strip())
    if use_armor:
        parts.append(get_armor_system_directive(agent_tools=agent_tools, transam=use_transam))
    if use_transam:
        parts.append(get_transam_system_directive(model, model_label, is_continue=is_continue))
    if use_agy_fast:
        fast_dir = get_agy_fast_system_directive(
            mode=agy_fast_mode,
            target_cwd=target_cwd,
            include_snapshot=include_agy_fast_snapshot,
            session_key=agy_fast_session_key,
        )
        if fast_dir:
            parts.append(fast_dir)
    return "\n\n".join(parts) if parts else None


async def compose_system_append_async(
    base_system: str | None,
    **kwargs: Any,
) -> str | None:
    if kwargs.get("use_agy_fast"):
        return await asyncio.to_thread(compose_system_append, base_system, **kwargs)
    return compose_system_append(base_system, **kwargs)


async def resolve_prompt_and_session(req: chat_request.ChatRequest) -> tuple[str, str | None, bool, str]:
    user_id = conversation_store.sanitize_token(req.user_id, "default") or "default"
    cid = conversation_store.sanitize_token(req.conversation_id)

    if not settings.AGY_PERSIST_CONVERSATIONS:
        cid = None

    if settings.AGY_PERSIST_CONVERSATIONS and not cid and req.continue_conversation:
        cid = await conversation_store.get_conversation_id_async(user_id)

    if cid or req.continue_conversation:
        base_prompt = chat_prompts.format_message_content(req.messages[-1]) if req.messages else ""
        continue_last = not cid and bool(req.continue_conversation)
        if req.thinking and base_prompt:
            prompt = f"{chat_prompts.THINKING_PROMPT_PREFIX}\n\n{base_prompt}"
        else:
            prompt = base_prompt
    else:
        if req.api_connection:
            prompt = chat_prompts.render_prompt(req.messages, req.system, thinking=req.thinking)
        else:
            prompt = chat_prompts.render_claude_agy_prompt([], req.messages)
            if req.thinking and prompt:
                prompt = f"{chat_prompts.THINKING_PROMPT_PREFIX}\n\n{prompt}"
        continue_last = False

    return prompt, cid, continue_last, user_id


def resolve_conversation_route(cid: str | None, saved: list[dict]) -> tuple[bool, str | None]:
    if cid and conversation_store.conversation_needs_replay(cid):
        return True, None
    previous_route = next(
        (
            row["routeInfo"]
            for row in reversed(saved)
            if row.get("role") == "assistant"
            and row.get("status") not in ("error", "stopped")
            and isinstance(row.get("routeInfo"), dict)
        ),
        {},
    )
    replay_native = bool(cid and previous_route.get("transport") == "claude_agy")
    native_id = conversation_store.sanitize_token(previous_route.get("native_conversation_id")) or cid
    if cid and cid.startswith("mintcli-claude-") and native_id == cid:
        replay_native = True
    return replay_native, native_id


async def default_claude_agy_model() -> str:
    if agy_models.models_cache and agy_models.models_cache[1]:
        picked = agy_models.pick_default_claude_agy_model(agy_models.models_cache[1])
        if picked:
            return picked
    try:
        discovered = await account_store.available_models()
        items = discovered.get("models") if isinstance(discovered, dict) else None
        if isinstance(items, list) and items:
            picked = agy_models.pick_default_claude_agy_model(items)
            if picked:
                return picked
    except Exception:
        logger.debug("Falling back to static model map for Claude → agy default model", exc_info=True)
    return "gemini-4-hydrogen-medium"
