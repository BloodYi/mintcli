"""One subscription request for an idle AGY account, outside all chat runtimes."""
from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
import json
import os
import re
import time
import uuid

import account_files
import account_quota
import account_store
import account_tier_refresh
import account_tiers
from egress import egress_environment
from translate_accounts import AUTO_FREE_FREEPRO_ACCOUNT_ID


def _pick_model(group: str, models: list[dict[str, str]]) -> str:
    # Only use models advertised for this exact account. Exclude Argon, orchestrators
    # and custom models, which may have different windows or billing arrangements.
    patterns = {
        "gemini models": r"gemini-[0-9.]+-(?:flash|hydrogen|carbon|neon|pro)",
        "claude and gpt models": r"(?:gpt-oss-[0-9]+b|claude-(?:haiku|sonnet)-[0-9.-]+)",
    }
    pattern = patterns[group.casefold()] + r"(?:-none|-low|-medium|-high|-xhigh|-tiered)?"
    candidates = [m["id"] for m in models if re.fullmatch(pattern, m.get("id", ""))]
    return min(candidates, key=lambda model: (
        not any(key in model for key in ("flash", "hydrogen", "gpt-oss", "haiku")),
        not model.endswith(("-none", "-low")), model.endswith("high"),
    ))


def _check_quota(account_id: str, group: str) -> None:
    # The scheduler has just forced a fresh /usage read. Check the original
    # fraction too, since the display percentage alone can round up to 100.
    entry = account_quota.get_cached_account_quota_entry(account_id)
    if not entry or entry.get("account_id") != account_id or entry.get("quota_mode") != "percentage":
        raise ValueError("Missing account quota")
    measured = entry["timestamp"]
    if not 0 <= time.time() - measured <= account_quota.ACCOUNT_QUOTA_CACHE_TTL_SECONDS:
        raise ValueError("Stale quota")
    rows = [r for r in entry["quotas"] if r["model"].casefold() == group.casefold()]
    if any(not (0 < r["percentage"] <= 100) for r in rows):
        raise ValueError("Quota unavailable")
    window, = [r for r in rows if r["type"] == "five_hour"]
    if window["percentage"] != 100 or window.get("remaining_fraction", 1) != 1:
        raise ValueError("Window already used")
    if window.get("resets_at"):
        resets = account_quota._parse_iso_utc_timestamp(window["resets_at"])
        if resets is None or abs(resets - measured - 5 * 3600) > 60:
            raise ValueError("Window already running")


async def start_window(account_id: str, group: str, disconnected: Callable[[], Awaitable[bool]]) -> None:
    target = account_files.resolve_account_file(account_id)
    if not target or target.stem != account_id or account_id in ("__active__", AUTO_FREE_FREEPRO_ACCOUNT_ID):
        raise ValueError("Unknown account")
    _check_quota(account_id, group)
    models = await asyncio.wait_for(account_store.fetch_account_models(account_id), timeout=15)
    model = _pick_model(group, models)
    token = json.loads(target.read_text())["token"]
    access_token = token.get("access_token") if isinstance(token, dict) else token
    if not isinstance(access_token, str) or not access_token:
        raise ValueError("Missing OAuth token")

    env = egress_environment(os.environ.copy())
    base = env.get("CLOUD_CODE_URL", "https://daily-cloudcode-pa.googleapis.com").rstrip("/")
    if base not in ("https://daily-cloudcode-pa.googleapis.com", "https://cloudcode-pa.googleapis.com"):
        raise ValueError("Expected Google Cloud Code endpoint")
    account, access_token = await account_tier_refresh.load_code_assist(account_id, access_token, base, env)
    project = account.get("cloudaicompanionProject")
    if isinstance(project, dict):
        project = project.get("id")
    tier = {
        "tier": account_tiers.classify_antigravity_tier(account),
        "paid_tier_id": (account.get("paidTier") or {}).get("id"),
        "current_tier_id": (account.get("currentTier") or {}).get("id"),
    }
    if not tier["tier"] or account_quota._is_managed_workspace_tier(tier) or not isinstance(project, str) or not project:
        raise ValueError("No personal subscription quota")
    _check_quota(account_id, group)
    if await disconnected():
        raise ValueError("Request cancelled")

    # Single bounded generation. No tools, history, agent system prompt, credit
    # opt-in, model fallback or retry even if the response is lost.
    result = await asyncio.to_thread(account_tier_refresh._http_post_json, f"{base}/v1internal:generateContent",
        access_token, {
            "project": project,
            "model": model,
            "requestId": "agent-" + str(uuid.uuid4()),
            "userAgent": "antigravity",
            "requestType": "agent",
            "request": {
                "contents": [{"role": "user", "parts": [{"text": "."}]}],
                "generationConfig": {"maxOutputTokens": 1},
            },
        }, env)
    if result.get("error") or not result.get("response", result).get("candidates"):
        raise ValueError("Unconfirmed generation")
