"""OpenAI-style addresses, so that other tools can use the bridge as well."""
from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from typing import Any

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse, Response, StreamingResponse

from transam_engine import build_transam_turn_prompt
from agy_fast_engine import bind_agy_fast_session_snapshot, has_agy_fast_session_snapshot
import account_store
import agy_stream
import bridge_settings as settings
import chat_prompts
import chat_request
import file_access
import route_evidence
import turn_rules
import turn_setup

logger = logging.getLogger("antigravity-chat")

router = APIRouter()


def _openai_stream_response(req: chat_request.ChatRequest, source):
    """Adapt native events without buffering a whole answer or orphaning a CLI."""
    completion_id, created = f"agy-{uuid.uuid4().hex[:12]}", int(time.time())
    include_usage = bool((req.stream_options or {}).get("include_usage"))

    def frame(delta, finish_reason=None, **extra):
        value = {"id": completion_id, "object": "chat.completion.chunk", "created": created,
                 "model": req.model or "agy", "choices": [
                     {"index": 0, "delta": delta, "finish_reason": finish_reason}]}
        if include_usage:
            value["usage"] = None
        value.update(extra)
        return f"data: {json.dumps(value, ensure_ascii=False)}\n\n"

    async def events():
        pending = None
        has_text, usage = False, None
        metadata = route_evidence.new_route_info(requested_model=req.model)
        try:
            yield frame({"role": "assistant", "content": ""})
            while True:
                if pending is None:
                    pending = asyncio.create_task(anext(source))
                try:
                    event = await asyncio.wait_for(asyncio.shield(pending), settings.SSE_HEARTBEAT_SECONDS)
                except asyncio.TimeoutError:
                    yield ": keep-alive\n\n"
                    continue
                except StopAsyncIteration:
                    pending = None
                    break
                pending = None
                kind = event.get("event")
                if isinstance(event.get("route_info"), dict):
                    metadata = event["route_info"]
                    if isinstance(metadata, dict):
                        pass
                if kind == "error":
                    yield f'data: {json.dumps({"error": {"message": str(event.get("error") or "agy generation failed"), "type": "upstream_error", "code": "AGY_ERROR"}}, ensure_ascii=False)}\n\n'
                    return  # An error must not be followed by a successful stop chunk.
                content = ""
                if kind == "delta":
                    content = str(event.get("delta") or event.get("text") or "")
                elif kind == "result":
                    if not has_text and event.get("response"):
                        content = str(event["response"])
                    if isinstance(event.get("usage"), dict):
                        usage = event["usage"]
                if content:
                    has_text = True
                    yield frame({"content": content})
            yield frame({}, "stop", requested_model=req.model, response_metadata=metadata)
            if include_usage and usage is not None:
                prompt_tokens = usage.get("input_tokens", usage.get("prompt_tokens", 0))
                completion_tokens = usage.get("output_tokens", usage.get("completion_tokens", 0))
                yield frame({}, choices=[], usage={"prompt_tokens": prompt_tokens,
                    "completion_tokens": completion_tokens,
                    "total_tokens": usage.get("total_tokens", prompt_tokens + completion_tokens)})
            yield "data: [DONE]\n\n"
        except Exception as error:
            logger.warning("Compatibility stream failed (%s)", type(error).__name__)
            yield f'data: {json.dumps({"error": {"message": str(error), "type": "upstream_error", "code": "AGY_ERROR"}}, ensure_ascii=False)}\n\n'
        finally:
            if pending is not None:
                pending.cancel()
                try:
                    await pending
                except (asyncio.CancelledError, Exception):
                    pass
            await source.aclose()

    return StreamingResponse(events(), media_type="text/event-stream",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})


@router.post("/v1/chat/completions")
async def openai_chat(req: chat_request.ChatRequest) -> Response:
    if not req.messages:
        raise HTTPException(status_code=422, detail="messages must be non-empty")
    
    outbound_req = req
    armor_hits: list[str] = []
    if req.use_armor:
        softened_messages, armor_hits = chat_prompts.soften_messages_for_outbound(req.messages)
        if armor_hits:
            outbound_req = req.model_copy(update={"messages": softened_messages})

    prompt, cid, continue_last, user_id = await turn_setup.resolve_prompt_and_session(outbound_req)
    effective_cwd = file_access.within_allowed(req.cwd) or str(settings.SCRATCH)
    armor_compat_lease = turn_rules.sync_armor_rules_concurrency_safe(
        bool(req.use_armor and req.api_connection),
        target_cwd=effective_cwd,
        agy_home=settings.HOME,
    )
    transam_compat_lease = turn_rules.sync_transam_rules_concurrency_safe(
        bool(req.use_transam and req.api_connection),
        target_cwd=effective_cwd,
        agy_home=settings.HOME,
        model=req.model,
        model_label=req.model_label,
    )
    if req.use_transam:
        prompt, _ = build_transam_turn_prompt(
            prompt,
            model=req.model,
            model_label=req.model_label,
        )

    agy_fast_cfg: dict[str, Any] | None = None
    agy_fast_meta: dict[str, Any] | None = None
    if req.use_agy_fast and not req.api_connection:
        agy_fast_cfg, agy_fast_meta = await asyncio.to_thread(turn_setup.resolve_agy_fast_turn)
    compat_fast_key = cid or f"compat-{uuid.uuid4().hex}"
    compat_system_append = await turn_setup.compose_system_append_async(
        chat_prompts.claude_agy_system_append(req.system) if not req.api_connection else req.system,
        use_armor=req.use_armor,
        use_transam=req.use_transam,
        use_agy_fast=bool(agy_fast_meta),
        agy_fast_mode="acp",
        target_cwd=effective_cwd,
        include_agy_fast_snapshot=not continue_last or has_agy_fast_session_snapshot(cid, effective_cwd),
        agy_fast_session_key=compat_fast_key,
        agent_tools=not req.api_connection,
        model=req.model,
        model_label=req.model_label,
    )

    async def _guarded_compat_source():
        try:
            async for ev in agy_stream.stream_agy(
                prompt=prompt,
                model=req.model,
                cwd=req.cwd,
                conversation_id=cid,
                continue_last=continue_last,
                user_id=user_id,
                api_connection=req.api_connection,
                system_append=compat_system_append,
                use_armor=req.use_armor,
                mcp_servers=chat_request.merge_extra_mcp_servers(agy_fast_cfg, agy_fast_meta, req.extra_mcp_servers)[0],
                agy_fast_info=agy_fast_meta,
            ):
                if ev.get("event") == "init" and ev.get("conversation_id") and agy_fast_meta:
                    bind_agy_fast_session_snapshot(ev["conversation_id"], effective_cwd, compat_fast_key)
                yield ev
        finally:
            turn_rules.release_transam_turn_home(transam_compat_lease)
            turn_rules.release_armor_turn_home(armor_compat_lease)

    source = _guarded_compat_source()
    if getattr(req, "stream", False):
        return _openai_stream_response(req, source)
    parts: list[str] = []
    error_msg: str | None = None
    response_metadata = route_evidence.new_route_info(requested_model=req.model)
    async for ev in source:
        if isinstance(ev.get("route_info"), dict):
            response_metadata = ev["route_info"]
        if ev.get("event") == "segment_reset":
            parts.clear()
        elif ev.get("event") == "delta" and ev.get("delta"):
            parts.append(ev["delta"])
        elif ev.get("event") == "result" and not parts and ev.get("response"):
            parts.append(ev["response"])
        elif ev.get("event") == "error" and ev.get("error"):
            error_msg = ev["error"]

    if error_msg:
        raise HTTPException(status_code=500, detail=error_msg)

    content = "".join(parts).strip()
    return JSONResponse({
        "id": f"agy-{uuid.uuid4().hex[:12]}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": req.model or "agy",
        "requested_model": req.model,
        "response_metadata": response_metadata,
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": content},
            "finish_reason": "stop",
        }],
    })


@router.get("/v1/models")
async def openai_models() -> JSONResponse:
    m = await account_store.available_models()
    now = int(time.time())
    return JSONResponse({
        "object": "list",
        "data": [{"id": n["id"], "object": "model", "created": now, "owned_by": "antigravity"}
                 for n in m["models"]] or [{"id": "agy", "object": "model",
                                             "created": now, "owned_by": "antigravity"}],
    })
