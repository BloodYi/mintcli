"""The saved messages of a conversation, joined with the turn that is still running."""
from __future__ import annotations

import hashlib
import json
import uuid
from pathlib import Path

from agy_metadata import read_session_models
import bridge_settings as settings
import bridge_state as state
import conversation_store
import route_evidence


def ensure_message_ids(cid: str, messages: list[dict]) -> list[dict]:
    occurrences: dict[tuple, int] = {}
    for message in messages:
        key = (message.get("role"), message.get("content"))
        occurrence = occurrences.get(key, 0)
        occurrences[key] = occurrence + 1
        if not message.get("id"):
            message["id"] = uuid.uuid5(uuid.NAMESPACE_URL, json.dumps([cid, *key, occurrence], ensure_ascii=False)).hex
    return messages


# Native legacy reconstruction is expensive; invalidate on transcript/DB/WAL changes.
_native_monitor_cache: dict[tuple, tuple[tuple, str]] = {}


def _native_monitor_history(cid: str, transcript: Path) -> list[dict]:
    database = Path(settings.HOME) / ".gemini" / "antigravity-cli" / "conversations" / (cid + ".db")
    signature = []
    for path in (transcript, database, database.with_name(database.name + "-wal")):
        try:
            info = path.stat()
            signature.append((info.st_size, info.st_mtime_ns))
        except OSError:
            signature.append(None)
    key = (settings.HOME, cid, str(transcript))
    cached = _native_monitor_cache.get(key)
    if cached and cached[0] == tuple(signature):
        return json.loads(cached[1])
    historical = conversation_store.parse_transcript_to_messages(transcript, include_monitor=True)
    for message in historical:
        steps = set(message.pop("_native_steps", []))
        response_steps = set(message.pop("_native_response_steps", []))
        if message.get("role") == "assistant" and steps:
            info = route_evidence.new_route_info()
            route_evidence.merge_response_evidence(info, read_session_models(settings.HOME, cid, steps))
            route_evidence.update_route_coverage(info, response_steps)
            if info["returned_models"] or info["returned_model_fulls"]:
                message["routeInfo"] = info
    encoded = json.dumps(historical, ensure_ascii=False)
    if len(encoded.encode("utf-8")) <= 8 * 1024 * 1024:
        if len(_native_monitor_cache) >= 8:
            _native_monitor_cache.pop(next(iter(_native_monitor_cache)))
        _native_monitor_cache[key] = (tuple(signature), encoded)
    return historical


def read_message_history(cid: str) -> list[dict]:
    """Read the shared history, recovering real timestamps from legacy transcripts."""
    msg_file = settings.MESSAGES_DIR / f"{cid}.json"
    messages = None
    if msg_file.exists():
        messages = json.loads(msg_file.read_text(encoding="utf-8"))
        if not isinstance(messages, list):
            raise ValueError("Invalid message history")
    needs_history = messages is None or any(not message.get("created_at") or (
        message.get("role") == "assistant" and (not message.get("metrics") or
        not (message.get("routeInfo", {}).get("returned_models") or message.get("routeInfo", {}).get("returned_model_fulls"))))
        for message in messages)
    if needs_history:
        logs = Path(settings.HOME) / ".gemini" / "antigravity-cli" / "brain" / cid / ".system_generated" / "logs"
        transcript = logs / "transcript_full.jsonl"
        if not transcript.exists():
            transcript = logs / "transcript.jsonl"
        historical = _native_monitor_history(cid, transcript)
        if messages is None:
            return ensure_message_ids(cid, historical)
        # Join exact content and occurrence, never attach another turn's metadata by position.
        matches: dict[tuple, list] = {}
        for message in historical:
            matches.setdefault((message.get("role"), message.get("content")), []).append(message)
        for message in messages:
            candidates = matches.get((message.get("role"), message.get("content")), [])
            if candidates:
                original = candidates.pop(0)
                for field in ("created_at", "metrics"):
                    if not message.get(field) and original.get(field):
                        message[field] = original[field]
                existing = message.get("routeInfo") or {}
                if original.get("routeInfo") and not (existing.get("returned_models") or existing.get("returned_model_fulls")):
                    info = existing or route_evidence.new_route_info()
                    route_evidence.merge_response_evidence(info, original["routeInfo"]["evidence"])
                    route_evidence.update_route_coverage(info, set(original["routeInfo"]["observed_step_indices"]))
                    message["routeInfo"] = info
        for message in messages:
            if message.get("role") != "assistant":
                continue
            existing = message.get("routeInfo")
            if (
                isinstance(existing, dict)
                and existing.get("acp_session_ids")
                and not (existing.get("returned_models") or existing.get("returned_model_fulls"))
            ):
                for candidate_home in route_evidence.claude_agy_candidate_homes():
                    route_evidence.apply_claude_agy_trace(existing, candidate_home, {})
                    if existing.get("returned_models") or existing.get("returned_model_fulls"):
                        break
    # A bridge restart drops in-memory turns while their last snapshots remain on disk.
    if messages and not state.web_turns.for_conversation(cid):
        last = messages[-1]
        if last.get("role") == "assistant" and last.get("status") == "streaming" and last.get("turnId"):
            last["status"] = "error"
            last["thoughtOpen"] = False
            detail = "本轮生成已中断。此前写入项目的文件可在原目录检查。"
            partial = str(last.get("content") or "").strip()
            last["content"] = f"{partial}\n\n{detail}" if partial else detail
    return ensure_message_ids(cid, messages)


def message_revision(messages: list[dict]) -> str:
    return hashlib.sha256(json.dumps(messages, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def search_conversation_messages(items: list[dict], query: str) -> list[dict]:
    needle = query.casefold()
    found = []
    for item in items:
        cid = item["conversation_id"]
        matches, count = [], 0
        try:
            history = read_message_history(cid)
        except (OSError, ValueError, TypeError):
            history = []
        for index, message in enumerate(history):
            text = str(message.get("content") or "")
            attachments = " ".join(str(att.get("filename") or "") for att in message.get("attachments") or [])
            searchable = text + ("\n" + attachments if attachments else "")
            position = searchable.casefold().find(needle)
            if position < 0:
                continue
            count += 1
            if len(matches) < 5:
                start = max(0, position - 35)
                snippet = searchable[start:position + len(query) + 90].replace("\n", " ")
                matches.append({"message_index": index, "message_id": message.get("id"),
                                "snippet": ("…" if start else "") + snippet,
                                "created_at": message.get("created_at"), "role": message.get("role")})
        if matches or needle in str(item.get("title") or "").casefold() or needle in cid.casefold():
            found.append({**item, "matches": matches, "match_count": count})
    return found
