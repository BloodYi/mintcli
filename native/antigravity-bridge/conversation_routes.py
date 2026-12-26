"""Routes for the conversation list and the saved messages."""
from __future__ import annotations

import asyncio
import json
import logging

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, StrictBool

import bridge_settings as settings
import bridge_state as state
import conversation_store
import message_history

logger = logging.getLogger("antigravity-chat")

router = APIRouter()


@router.get("/api/conversations/search")
async def search_conversations(q: str = Query(default="", max_length=200), user_id: str = "default") -> dict:
    query = q.strip()
    items, _ = await conversation_store.list_user_conversations_async(user_id)
    results = await asyncio.to_thread(message_history.search_conversation_messages, items, query) if query else items
    return {"query": query, "conversations": results}


@router.get("/api/conversations")
async def conversations(user_id: str = "default") -> dict:
    uid = conversation_store.sanitize_token(user_id, "default") or "default"
    items, active_id = await conversation_store.list_user_conversations_async(uid)
    return {"user_id": uid, "conversations": items, "active_id": active_id,
            "conversation_id": active_id}


@router.delete("/api/conversations/{cid}")
async def delete_conversation_ep(cid: str, user_id: str = "default") -> dict:
    uid = conversation_store.sanitize_token(user_id, "default") or "default"
    ok = await conversation_store.delete_user_conversation_async(uid, cid)
    if not ok:
        raise HTTPException(status_code=404, detail="conversation not found")
    return {"status": "deleted", "conversation_id": cid}


@router.post("/api/conversations/{cid}/activate")
async def activate_conversation_ep(cid: str, user_id: str = "default") -> dict:
    uid = conversation_store.sanitize_token(user_id, "default") or "default"
    ok = await conversation_store.set_active_conversation_async(uid, cid)
    if not ok:
        raise HTTPException(status_code=404, detail="conversation not found")
    return {"status": "activated", "conversation_id": cid}


class RenameRequest(BaseModel):
    title: str


@router.patch("/api/conversations/{cid}")
async def rename_conversation_ep(cid: str, user_id: str = "default", req: RenameRequest | None = None) -> dict:
    uid = conversation_store.sanitize_token(user_id, "default") or "default"
    title = (req.title if req else "")
    ok = await conversation_store.rename_conversation_async(uid, cid, title)
    if not ok:
        raise HTTPException(status_code=404, detail="conversation not found or bad title")
    return {"status": "renamed", "conversation_id": cid, "title": title.strip()[:80]}


class PinRequest(BaseModel):
    pinned: StrictBool


@router.patch("/api/conversations/{cid}/pin")
async def pin_conversation_ep(cid: str, req: PinRequest, user_id: str = "default") -> dict:
    uid = conversation_store.sanitize_token(user_id)
    clean_cid = conversation_store.sanitize_token(cid)
    ok = await conversation_store.set_conversation_pinned_async(uid, clean_cid, req.pinned)
    if not ok:
        raise HTTPException(status_code=404, detail="conversation not found")
    return {"status": "pinned" if req.pinned else "unpinned",
            "conversation_id": clean_cid, "pinned": req.pinned}


@router.delete("/api/conversations")
async def delete_conversation(user_id: str = "default") -> dict:
    uid = conversation_store.sanitize_token(user_id, "default") or "default"
    await conversation_store.clear_conversation_async(uid)
    return {"status": "cleared", "user_id": uid}


class SaveMessagesRequest(BaseModel):
    messages: list[dict]
    turn_id: str | None = None
    base_revision: str | None = None


_MESSAGE_RESPONSE_CACHE_MAX_ENTRIES = 8
_MESSAGE_RESPONSE_CACHE_MAX_BYTES = 64 * 1024 * 1024
_message_response_cache: dict[str, tuple[tuple[int, int], str, bytes]] = {}


def _evict_message_response_cache() -> None:
    total = sum(len(entry[2]) for entry in _message_response_cache.values())
    while len(_message_response_cache) > 1 and (
        len(_message_response_cache) > _MESSAGE_RESPONSE_CACHE_MAX_ENTRIES
        or total > _MESSAGE_RESPONSE_CACHE_MAX_BYTES
    ):
        oldest_key = next(iter(_message_response_cache))
        total -= len(_message_response_cache.pop(oldest_key)[2])


@router.get("/api/conversations/{cid}/messages")
async def get_conversation_messages_ep(cid: str, revision: str | None = None):
    clean_cid = conversation_store.sanitize_token(cid)
    if not clean_cid:
        raise HTTPException(status_code=400, detail="Invalid conversation ID")

    turn = state.web_turns.for_conversation(clean_cid)
    active_turn_info = turn.info() if turn and turn.status == "running" else None
    msg_file = settings.MESSAGES_DIR / f"{clean_cid}.json"
    file_sig: tuple[int, int] | None = None
    if turn is None:
        try:
            st = msg_file.stat()
            file_sig = (st.st_mtime_ns, st.st_size)
        except OSError:
            _message_response_cache.pop(clean_cid, None)
        if file_sig is not None:
            cached = _message_response_cache.get(clean_cid)
            if cached and cached[0] == file_sig:
                _message_response_cache[clean_cid] = _message_response_cache.pop(clean_cid)
                cached_rev, cached_body = cached[1], cached[2]
                if revision == cached_rev:
                    return {
                        "conversation_id": clean_cid,
                        "revision": cached_rev,
                        "active_turn": None,
                        "unchanged": True,
                    }
                return Response(content=cached_body, media_type="application/json")

    try:
        messages = await asyncio.to_thread(message_history.read_message_history, clean_cid)
    except Exception as exc:
        logger.warning("Failed to read messages for %s: %s", clean_cid, type(exc).__name__)
        raise HTTPException(status_code=500, detail="Could not read conversation history") from exc
    current_revision = message_history.message_revision(messages)
    result = {"conversation_id": clean_cid, "revision": current_revision,
              "active_turn": active_turn_info}
    if turn is None and file_sig is not None:
        encoded = json.dumps({**result, "messages": messages}, ensure_ascii=False).encode("utf-8")
        if len(encoded) <= _MESSAGE_RESPONSE_CACHE_MAX_BYTES:
            _message_response_cache.pop(clean_cid, None)
            _message_response_cache[clean_cid] = (file_sig, current_revision, encoded)
            _evict_message_response_cache()
        if revision == current_revision:
            return {**result, "unchanged": True}
        return Response(content=encoded, media_type="application/json")
    if revision == current_revision:
        return {**result, "unchanged": True}
    return {**result, "messages": messages}


@router.post("/api/conversations/{cid}/messages")
async def save_conversation_messages_ep(cid: str, req: SaveMessagesRequest) -> dict:
    clean_cid = conversation_store.sanitize_token(cid)
    if not clean_cid:
        raise HTTPException(status_code=400, detail="Invalid conversation ID")

    msg_file = settings.MESSAGES_DIR / f"{clean_cid}.json"
    tmp_file = msg_file.with_suffix(".tmp")
    try:
        current = message_history.read_message_history(clean_cid)
        current_revision = message_history.message_revision(current)
        turn = state.web_turns.for_conversation(clean_cid)
        own_turn = turn and req.turn_id == turn.id
        if req.turn_id and not own_turn:
            raise HTTPException(status_code=409, detail="该请求未持有当前回复，请重新同步聊天记录。")
        if req.base_revision != current_revision and (current or req.base_revision is not None):
            if own_turn:
                # Transport readers already have a server-owned snapshot. A late
                # reader must never replace newer history or another device's edits.
                return {"status": "saved", "conversation_id": clean_cid,
                        "count": len(current), "revision": current_revision, "sync_required": True}
            raise HTTPException(status_code=409, detail="聊天记录已在其他设备更新，请同步后重试。")
        snapshot = state.web_turns.protect(clean_cid, req.messages, req.turn_id)
        stored = state.web_turns.serializable(snapshot) if state.web_turns.for_conversation(clean_cid) else snapshot
        message_history.ensure_message_ids(clean_cid, stored)
        tmp_file.write_text(json.dumps(stored, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp_file.replace(msg_file)
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning(f"Failed to save messages for {clean_cid}: {exc}")
        raise HTTPException(status_code=500, detail=str(exc))
    return {"status": "saved", "conversation_id": clean_cid, "count": len(snapshot),
            "revision": message_history.message_revision(stored)}


class RecallMessagesRequest(BaseModel):
    message_id: str | None = None
    user_turn_from_end: int | None = None
    keep_count: int | None = None


@router.post("/api/conversations/{cid}/recall")
async def recall_conversation_messages_ep(cid: str, req: RecallMessagesRequest) -> dict:
    clean_cid = conversation_store.sanitize_token(cid)
    if not clean_cid:
        raise HTTPException(status_code=400, detail="Invalid conversation ID")

    active_turn = state.web_turns.for_conversation(clean_cid)
    if active_turn and active_turn.status == "running":
        await state.web_turns.stop(active_turn.id)

    try:
        current = message_history.read_message_history(clean_cid)
        cut_index: int | None = None

        if req.message_id:
            target_id = req.message_id.strip()
            for idx, item in enumerate(current):
                if item.get("id") == target_id:
                    cut_index = idx
                    break
            if cut_index is None and target_id.startswith(f"{clean_cid}:"):
                suffix = target_id[len(clean_cid) + 1:]
                if suffix.isdigit():
                    parsed_idx = int(suffix)
                    if 0 <= parsed_idx < len(current):
                        cut_index = parsed_idx

        if cut_index is None and req.user_turn_from_end is not None and req.user_turn_from_end >= 0:
            user_indices = [idx for idx, item in enumerate(current) if item.get("role") == "user"]
            if req.user_turn_from_end < len(user_indices):
                cut_index = user_indices[len(user_indices) - 1 - req.user_turn_from_end]

        if cut_index is None and req.keep_count is not None:
            if 0 <= req.keep_count < len(current):
                cut_index = req.keep_count

        if cut_index is None or cut_index < 0 or cut_index >= len(current):
            raise HTTPException(status_code=404, detail="未找到要撤回的消息。")

        recalled_message = current[cut_index]
        kept = current[:cut_index]
        stored = state.web_turns.serializable(kept)
        message_history.ensure_message_ids(clean_cid, stored)

        msg_file = settings.MESSAGES_DIR / f"{clean_cid}.json"
        tmp_file = msg_file.with_suffix(".tmp")
        tmp_file.write_text(json.dumps(stored, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp_file.replace(msg_file)

        await conversation_store.set_conversation_needs_replay_async(clean_cid, True)
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("Failed to recall messages for %s: %s", clean_cid, exc)
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    return {
        "status": "recalled",
        "conversation_id": clean_cid,
        "recalled_message": recalled_message,
        "count": len(stored),
        "removed_count": len(current) - len(stored),
        "revision": message_history.message_revision(stored),
    }
