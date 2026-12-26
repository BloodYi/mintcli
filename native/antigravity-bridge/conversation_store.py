"""Which conversations each web user has: the list, the open one, titles, pins and the link to the native conversation."""
from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from pathlib import Path

from fastapi import HTTPException

import bridge_settings as settings

logger = logging.getLogger("antigravity-chat")

_conversations_lock = asyncio.Lock()


def sanitize_token(val: str | None, default: str | None = None) -> str | None:
    if not val or not isinstance(val, str):
        return default
    clean = "".join(c for c in val if c.isalnum() or c in ("-", "_")).strip()
    return clean if clean else default


def _read_conversations() -> dict:
    if not settings.CONVERSATIONS_FILE.exists():
        return {}
    try:
        return json.loads(settings.CONVERSATIONS_FILE.read_text())
    except Exception as exc:
        logger.warning(f"Failed to read conversation mapping file {settings.CONVERSATIONS_FILE}: {exc}")
        return {}


def _write_conversations(data: dict) -> None:
    try:
        tmp_file = settings.CONVERSATIONS_FILE.with_suffix(".json.tmp")
        tmp_file.write_text(json.dumps(data, indent=2))
        tmp_file.replace(settings.CONVERSATIONS_FILE)
    except Exception as exc:
        logger.warning(f"Failed to write conversation mapping file {settings.CONVERSATIONS_FILE}: {exc}")


def _ensure_user(data: dict, uid: str) -> dict:
    """Return user's store in multi-conversation format, migrating old format in-memory.

    New format: {"active_id": <cid|None>, "conversations": {<cid>: {"title":..., "updated_at":...}}}
    Old format: {"conversation_id":..., "title":..., "updated_at":...}
    """
    entry = data.get(uid)
    if isinstance(entry, dict) and isinstance(entry.get("conversations"), dict):
        entry.setdefault("active_id", None)
        return entry
    new_entry: dict = {"active_id": None, "conversations": {}}
    if isinstance(entry, dict):
        cid = sanitize_token(entry.get("conversation_id"))
        if cid:
            new_entry["conversations"][cid] = {
                "title": entry.get("title") or "Conversation",
                "updated_at": entry.get("updated_at") or time.time(),
                "pinned": bool(entry.get("pinned", False)),
            }
            new_entry["active_id"] = cid
    data[uid] = new_entry
    return new_entry


def parse_transcript_to_messages(transcript_path: Path, *, include_monitor: bool = False) -> list[dict]:
    if not transcript_path.exists():
        return []
    try:
        lines = transcript_path.read_text(errors="replace").splitlines()
    except Exception as exc:
        logger.warning(f"Failed to read transcript {transcript_path}: {exc}")
        return []

    messages: list[dict] = []
    current_user: dict | None = None
    assistant_steps: list[dict] = []
    observed_steps: set[int] = set()
    usage_by_step: dict[int, dict] = {}
    cumulative_usage: dict[str, int] = {}

    def flush_turn() -> None:
        nonlocal current_user, assistant_steps, observed_steps
        if current_user:
            messages.append(current_user)
            current_user = None
        if assistant_steps:
            final_content = ""
            all_thinking = []
            tool_name = None
            for step in assistant_steps:
                c = step.get("content") or ""
                th = step.get("thinking") or ""
                tl = step.get("tool")
                if tl:
                    tool_name = tl
                if th and th.strip() and th.strip() != "...":
                    all_thinking.append(th.strip())
                if c.strip():
                    final_content = c.strip()

            if "<think>" in final_content:
                tm = re.search(r"<think>(.*?)(?:</think>|$)", final_content, re.DOTALL)
                if tm:
                    th_inner = tm.group(1).strip()
                    if th_inner and th_inner != "...":
                        all_thinking.append(th_inner)
                    final_content = re.sub(r"<think>.*?</think>\s*", "", final_content, flags=re.DOTALL).strip()

            combined_thinking = "\n\n".join(all_thinking).strip()
            if final_content or combined_thinking or tool_name:
                messages.append({
                    "role": "assistant",
                    "created_at": assistant_steps[0].get("created_at"),
                    "content": final_content,
                    "thinking": combined_thinking,
                    "thoughtOpen": True,
                    "tool": tool_name,
                })
            if include_monitor and messages and messages[-1].get("role") == "assistant":
                messages[-1]["_native_steps"] = sorted(observed_steps)
                messages[-1]["_native_response_steps"] = sorted({step["step_index"] for step in assistant_steps
                    if isinstance(step.get("step_index"), int) and not isinstance(step["step_index"], bool)})
                if cumulative_usage:
                    total = cumulative_usage.get("input_tokens", 0) + cumulative_usage.get("output_tokens", 0)
                    labels = (("input_tokens", "输入"), ("output_tokens", "输出"),
                              ("thinking_tokens", "思考"), ("cache_read_tokens", "缓存"))
                    details = " / ".join(f"{label} {cumulative_usage[key]:,}" for key, label in labels if key in cumulative_usage)
                    messages[-1]["metrics"] = f"{total:,} tokens ({details})"
            assistant_steps = []
        observed_steps = set()

    for line in lines:
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue

        t = obj.get("type")
        src = obj.get("source")
        content = obj.get("content") or ""
        thinking = obj.get("thinking") or ""
        tool_calls = obj.get("tool_calls") or []

        if not (t == "USER_INPUT" and src == "USER_EXPLICIT"):
            index = obj.get("step_index")
            if isinstance(index, int) and not isinstance(index, bool) and index >= 0:
                observed_steps.add(index)
        if t == "USER_INPUT" and src == "USER_EXPLICIT":
            flush_turn()
            index = obj.get("step_index")
            if isinstance(index, int) and not isinstance(index, bool) and index >= 0:
                observed_steps.add(index)
            m = re.search(r"<USER_REQUEST>(.*?)</USER_REQUEST>", content, re.DOTALL)
            raw = m.group(1) if m else content
            if "--- Conversation so far ---" in raw:
                parts = raw.split("--- Conversation so far ---")
                after = parts[1].split("--- End conversation ---")[0].strip()
                user_lines = []
                for uline in after.splitlines():
                    if uline.startswith("User: "):
                        user_lines.append(uline[6:])
                    elif user_lines:
                        user_lines[-1] += "\n" + uline
                if user_lines:
                    raw = user_lines[-1]
            elif "Reply as the Assistant to the last User message" in raw:
                raw = raw.split("Reply as the Assistant to the last User message")[0].strip()

            raw = re.sub(r"\[系统设定：.*?\]\s*", "", raw).strip()
            attachments = []
            att_matches = re.finditer(r"\[附带(图片|文件):\s*(.+?)\s*\(本地路径:\s*(.+?)\)[\s\S]*?\]", raw)
            for am in att_matches:
                is_img = am.group(1) == "图片"
                att_name = am.group(2)
                att_path = am.group(3)
                url = None
                if "uploads/" in att_path:
                    url = "/uploads/" + att_path.split("uploads/")[-1]
                attachments.append({
                    "filename": att_name,
                    "path": att_path,
                    "url": url or att_path,
                    "is_image": is_img,
                })
            cleaned_text = re.sub(r"\[附带(图片|文件):.+?\]\s*", "", raw).strip()
            current_user = {"role": "user", "content": cleaned_text or raw,
                            "created_at": obj.get("created_at")}
            if attachments:
                current_user["attachments"] = attachments

        elif t == "PLANNER_RESPONSE" and src == "MODEL":
            tl = None
            if tool_calls:
                for tc in tool_calls:
                    fn = tc.get("function") or {}
                    tl = fn.get("name") or tc.get("name") or tl
            index = obj.get("step_index")
            if include_monitor and isinstance(index, int) and not isinstance(index, bool):
                numeric = {key: value for key in ("input_tokens", "output_tokens", "thinking_tokens", "cache_read_tokens")
                           if isinstance((value := obj.get(key)), int) and not isinstance(value, bool) and value >= 0}
                if numeric:
                    previous = usage_by_step.get(index, {})
                    current = {**previous, **numeric}
                    for key, value in current.items():
                        cumulative_usage[key] = cumulative_usage.get(key, 0) + value - previous.get(key, 0)
                    usage_by_step[index] = current
            assistant_steps.append({"content": content, "thinking": thinking, "tool": tl,
                                    "step_index": index, "created_at": obj.get("created_at")})

    flush_turn()
    return messages


def save_conversation(user_id: str, conversation_id: str, title: str | None = None) -> dict:
    """Upsert a conversation into the user's list and mark it active."""
    uid = sanitize_token(user_id, "default") or "default"
    cid = sanitize_token(conversation_id)
    if not cid:
        return {}
    data = _read_conversations()
    target_uids = set([uid, "default"])
    for target_uid in target_uids:
        udata = _ensure_user(data, target_uid)
        convs = udata["conversations"]
        existing = convs.get(cid, {})
        convs[cid] = {
            "title": title or existing.get("title") or "Conversation",
            "updated_at": time.time(),
            "pinned": bool(existing.get("pinned", False)),
            **({"needs_replay": True} if existing.get("needs_replay") else {}),
        }
        udata["active_id"] = cid
    _write_conversations(data)
    default_entry = data.get("default", {}).get("conversations", {}).get(cid, {})
    return {"conversation_id": cid, **default_entry}


def conversation_needs_replay(conversation_id: str | None) -> bool:
    cid = sanitize_token(conversation_id)
    if not cid:
        return False
    data = _read_conversations()
    for udata in data.values():
        if isinstance(udata, dict):
            entry = (udata.get("conversations") or {}).get(cid)
            if isinstance(entry, dict) and entry.get("needs_replay"):
                return True
    return False


def set_conversation_needs_replay(conversation_id: str, needs_replay: bool) -> None:
    cid = sanitize_token(conversation_id)
    if not cid:
        return
    data = _read_conversations()
    changed = False
    for udata in data.values():
        if not isinstance(udata, dict):
            continue
        convs = udata.get("conversations")
        if not isinstance(convs, dict) or cid not in convs:
            continue
        entry = dict(convs[cid])
        if needs_replay:
            if not entry.get("needs_replay"):
                entry["needs_replay"] = True
                convs[cid] = entry
                changed = True
        elif "needs_replay" in entry:
            entry.pop("needs_replay", None)
            convs[cid] = entry
            changed = True
    if needs_replay and not changed:
        udata = _ensure_user(data, "default")
        convs = udata["conversations"]
        entry = dict(convs.get(cid) or {"title": "Conversation", "updated_at": time.time(), "pinned": False})
        entry["needs_replay"] = True
        convs[cid] = entry
        changed = True
    if changed:
        _write_conversations(data)


async def set_conversation_needs_replay_async(conversation_id: str, needs_replay: bool) -> None:
    async with _conversations_lock:
        await asyncio.to_thread(set_conversation_needs_replay, conversation_id, needs_replay)


async def save_conversation_async(user_id: str, conversation_id: str, title: str | None = None) -> dict:
    async with _conversations_lock:
        return await asyncio.to_thread(save_conversation, user_id, conversation_id, title)


def get_conversation_id(user_id: str = "default") -> str | None:
    """Retrieve the active conversation ID."""
    uid = sanitize_token(user_id, "default") or "default"
    data = _read_conversations()
    udata = _ensure_user(data, uid)
    if udata.get("active_id"):
        return udata.get("active_id")
    return data.get("default", {}).get("active_id")


async def get_conversation_id_async(user_id: str = "default") -> str | None:
    async with _conversations_lock:
        return await asyncio.to_thread(get_conversation_id, user_id)


def list_user_conversations(user_id: str = "default") -> tuple[list, str | None]:
    """Return all conversations across the deployment (pinned-first, updated_at desc, active_id)."""
    uid = sanitize_token(user_id, "default") or "default"
    data = _read_conversations()

    merged_convs = {}
    active_id = None

    if "default" in data and isinstance(data["default"], dict):
        merged_convs.update(data["default"].get("conversations", {}))
        active_id = data["default"].get("active_id")

    if uid in data and isinstance(data[uid], dict):
        for cid, info in data[uid].get("conversations", {}).items():
            if cid not in merged_convs or info.get("updated_at", 0) > merged_convs[cid].get("updated_at", 0):
                merged_convs[cid] = info
        if data[uid].get("active_id"):
            active_id = data[uid].get("active_id")

    for other_uid, udata in data.items():
        if isinstance(udata, dict) and "conversations" in udata:
            for cid, info in udata["conversations"].items():
                if cid not in merged_convs:
                    merged_convs[cid] = info

    items = [
        {"conversation_id": cid, "title": info.get("title") or "Conversation",
         "updated_at": info.get("updated_at") or 0,
         "pinned": bool(info.get("pinned", False))}
        for cid, info in merged_convs.items()
    ]
    items.sort(key=lambda x: (x["pinned"], x["updated_at"]), reverse=True)
    return items, active_id


async def list_user_conversations_async(user_id: str = "default") -> tuple[list, str | None]:
    async with _conversations_lock:
        return await asyncio.to_thread(list_user_conversations, user_id)


def delete_user_conversation(user_id: str, conversation_id: str) -> bool:
    """Delete one conversation across all user stores and message cache."""
    uid = sanitize_token(user_id, "default") or "default"
    cid = sanitize_token(conversation_id)
    if not cid:
        return False
    data = _read_conversations()
    deleted = False
    for target_uid in set([uid, "default"] + list(data.keys())):
        udata = data.get(target_uid)
        if isinstance(udata, dict) and "conversations" in udata and cid in udata["conversations"]:
            del udata["conversations"][cid]
            deleted = True
            if udata.get("active_id") == cid:
                remaining = sorted(udata["conversations"].items(), key=lambda kv: kv[1].get("updated_at") or 0, reverse=True)
                udata["active_id"] = remaining[0][0] if remaining else None
    if deleted:
        _write_conversations(data)
        msg_file = settings.MESSAGES_DIR / f"{cid}.json"
        msg_file.unlink(missing_ok=True)
    return deleted


async def delete_user_conversation_async(user_id: str, conversation_id: str) -> bool:
    async with _conversations_lock:
        return await asyncio.to_thread(delete_user_conversation, user_id, conversation_id)


def set_active_conversation(user_id: str, conversation_id: str) -> bool:
    """Mark an existing conversation as active."""
    uid = sanitize_token(user_id, "default") or "default"
    cid = sanitize_token(conversation_id)
    if not cid:
        return False
    data = _read_conversations()
    found = False
    for target_uid in set([uid, "default"]):
        udata = _ensure_user(data, target_uid)
        if cid in udata["conversations"]:
            udata["active_id"] = cid
            found = True
    if found:
        _write_conversations(data)
    return found


async def set_active_conversation_async(user_id: str, conversation_id: str) -> bool:
    async with _conversations_lock:
        return await asyncio.to_thread(set_active_conversation, user_id, conversation_id)


def rename_conversation(user_id: str, conversation_id: str, title: str) -> bool:
    """Rename a conversation."""
    uid = sanitize_token(user_id, "default") or "default"
    cid = sanitize_token(conversation_id)
    clean_title = (title or "").strip()[:80]
    if not cid or not clean_title:
        return False
    data = _read_conversations()
    found = False
    for target_uid in set([uid, "default"] + list(data.keys())):
        udata = data.get(target_uid)
        if isinstance(udata, dict) and "conversations" in udata and cid in udata["conversations"]:
            udata["conversations"][cid]["title"] = clean_title
            found = True
    if found:
        _write_conversations(data)
    return found


async def rename_conversation_async(user_id: str, conversation_id: str, title: str) -> bool:
    async with _conversations_lock:
        return await asyncio.to_thread(rename_conversation, user_id, conversation_id, title)


def set_conversation_pinned(user_id: str, conversation_id: str, pinned: bool) -> bool:
    """Persist a pin for an existing conversation."""
    uid = sanitize_token(user_id)
    cid = sanitize_token(conversation_id)
    if not cid or not isinstance(pinned, bool):
        return False
    data = _read_conversations()
    found = False
    for target_uid in set([uid, "default"] + list(data.keys())):
        if not target_uid:
            continue
        udata = data.get(target_uid)
        if isinstance(udata, dict) and "conversations" in udata and cid in udata["conversations"]:
            udata["conversations"][cid]["pinned"] = pinned
            found = True
    if not found:
        return False
    tmp_file = settings.CONVERSATIONS_FILE.with_suffix(".json.tmp")
    try:
        tmp_file.write_text(json.dumps(data, indent=2))
        tmp_file.replace(settings.CONVERSATIONS_FILE)
    except Exception as exc:
        logger.warning(f"Failed to persist conversation pin: {exc}")
        raise HTTPException(status_code=500, detail="could not save conversation pin") from exc
    return True


async def set_conversation_pinned_async(user_id: str, conversation_id: str, pinned: bool) -> bool:
    async with _conversations_lock:
        return await asyncio.to_thread(set_conversation_pinned, user_id, conversation_id, pinned)


def clear_conversation(user_id: str = "default") -> None:
    """Clear ALL conversations for a user."""
    uid = sanitize_token(user_id, "default") or "default"
    data = _read_conversations()
    if uid in data:
        del data[uid]
        _write_conversations(data)


async def clear_conversation_async(user_id: str = "default") -> None:
    async with _conversations_lock:
        await asyncio.to_thread(clear_conversation, user_id)


def list_conversations() -> dict:
    """List stored conversation mappings."""
    return _read_conversations()


async def list_conversations_async() -> dict:
    async with _conversations_lock:
        return await asyncio.to_thread(list_conversations)
