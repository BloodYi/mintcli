"""Chooses the account and model that translate the thinking text, free accounts first."""
from __future__ import annotations

import asyncio
import logging
import re
from typing import Any

from think_translate_engine import get_translate_cooldown_reason
import account_files
import account_quota
import agy_models

logger = logging.getLogger("antigravity-chat")


def _pick_cached_fast_translate_model(account_id: str) -> str:
    """When user leaves translation model blank, prefer a cached lightweight Flash model if known."""
    candidates: list[dict[str, str]] = []
    if account_id:
        entry = agy_models.account_models_cache.get(account_id)
        if entry and entry[1]:
            candidates = entry[1]
    if not candidates and agy_models.models_cache and agy_models.models_cache[1]:
        candidates = agy_models.models_cache[1]
    if not candidates:
        return ""
    ids = [str(item.get("id") or "").strip() for item in candidates if isinstance(item, dict) and item.get("id")]
    non_orch = [mid for mid in ids if mid and not agy_models.is_orchestrator_model(mid, None)]
    for pattern in (
        r"^gemini-[a-z0-9.]*-hydrogen-low$",
        r"^gemini-[a-z0-9.]*-hydrogen-medium$",
        r"^gemini-[a-z0-9.]*-hydrogen$",
        r"^gemini-[a-z0-9.]*-flash-low$",
        r"^gemini-[a-z0-9.]*-flash-medium$",
        r"^gemini-[a-z0-9.]*-flash",
    ):
        rx = re.compile(pattern, re.IGNORECASE)
        for mid in non_orch:
            if rx.search(mid):
                return mid
    return ""


AUTO_FREE_FREEPRO_ACCOUNT_ID = "auto-free-freepro"

TRANSLATE_QUOTA_SYNC_TIMEOUT_SECONDS = 8.0
_translate_quota_refresh_tasks: dict[str, asyncio.Task] = {}


def schedule_translate_quota_refresh(account_id: str, *, force: bool = False) -> None:
    acc_id = (account_id or "").strip()
    if not acc_id or acc_id == AUTO_FREE_FREEPRO_ACCOUNT_ID or account_files.resolve_account_file(acc_id) is None:
        return
    existing = _translate_quota_refresh_tasks.get(acc_id)
    if existing and not existing.done():
        return

    async def _runner() -> None:
        try:
            await asyncio.wait_for(
                account_quota.fetch_quota_for_account(acc_id, force=force, include_credits=False),
                timeout=account_quota.QUOTA_TIMEOUT_SECONDS,
            )
        except Exception as exc:
            logger.debug("Background translate quota refresh skipped for %s: %s", acc_id, exc)

    try:
        task = asyncio.create_task(_runner())
    except RuntimeError:
        return
    _translate_quota_refresh_tasks[acc_id] = task
    task.add_done_callback(lambda _t, aid=acc_id: _translate_quota_refresh_tasks.pop(aid, None))


async def refresh_translate_quotas_for_accounts(
    account_ids: list[str],
    model: str | None,
    *,
    sync_missing: bool = True,
) -> dict[str, dict[str, Any]]:
    """Inspect cached quotas for candidate accounts and refresh missing or past-reset entries."""
    disk_cache = account_quota.load_quota_disk_cache()
    statuses: dict[str, dict[str, Any]] = {}
    to_sync: list[tuple[str, bool]] = []

    for raw_id in account_ids:
        acc_id = (raw_id or "").strip()
        if not acc_id or acc_id in statuses:
            continue
        entry = account_quota.get_cached_account_quota_entry(acc_id, disk_cache=disk_cache)
        info = account_quota.inspect_translate_account_quota(acc_id, model, entry)
        statuses[acc_id] = info
        if sync_missing and info["needs_sync_refresh"] and account_files.resolve_account_file(acc_id) is not None:
            # Force live refresh when a previous 0% window's reset time has already elapsed.
            force_live = entry is not None
            to_sync.append((acc_id, force_live))
        elif info["needs_bg_refresh"] and not info["exhausted"]:
            schedule_translate_quota_refresh(acc_id, force=False)

    if to_sync:
        async def _probe_one(aid: str, force_live: bool) -> tuple[str, dict[str, Any] | None]:
            try:
                data = await asyncio.wait_for(
                    account_quota.fetch_quota_for_account(aid, force=force_live, include_credits=False),
                    timeout=TRANSLATE_QUOTA_SYNC_TIMEOUT_SECONDS,
                )
                return aid, data if isinstance(data, dict) else None
            except Exception as exc:
                logger.debug("Sync translate quota probe failed for %s: %s", aid, exc)
                return aid, None

        results = await asyncio.gather(*(_probe_one(aid, fl) for aid, fl in to_sync))
        for aid, fresh_entry in results:
            if fresh_entry is not None:
                statuses[aid] = account_quota.inspect_translate_account_quota(aid, model, fresh_entry)

    return statuses


def _classify_translate_free_pool_kind(tier: str | None) -> str | None:
    """Return 'freepro' or 'free' if an AGY subscription_tier belongs to the Free/FreePro auto-switch pool."""
    normalized = re.sub(r"[_-]+", " ", (tier or "").strip().lower())
    normalized = re.sub(r"\s+", " ", normalized).strip()
    if not normalized:
        return None
    if normalized in ("freepro", "free pro"):
        return "freepro"
    if any(tok in normalized for tok in ("ultra", "paid", "plus", "enterprise", "business", "premium", "edu pro", "team", "workspace", "payg", "pay as you go")):
        return None
    if normalized in (
        "free",
        "free tier",
        "standard",
        "standard tier",
        "legacy",
        "legacy tier",
        "edu",
        "starter",
        "none",
        "trial",
        "unsubscribed",
    ):
        return "free"
    if re.search(r"\b(free|starter|trial|unsubscribed)\b", normalized):
        return "free"
    return None


def select_free_freepro_translate_accounts(stored_accounts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Return stored AGY accounts eligible for the Free/FreePro auto-switch translation pool."""
    eligible: list[tuple[int, int, str, dict[str, Any]]] = []
    for acc in stored_accounts:
        acc_id = str(acc.get("id") or "").strip()
        if not acc_id or account_files.resolve_account_file(acc_id) is None:
            continue
        kind = _classify_translate_free_pool_kind(acc.get("subscription_tier"))
        if kind is None:
            continue
        blocked_rank = 1 if acc.get("verification_blocked") else 0
        kind_rank = 0 if kind == "freepro" else 1
        eligible.append((blocked_rank, kind_rank, acc_id, acc))
    eligible.sort(key=lambda item: (item[0], item[1], item[2]))
    return [item[3] for item in eligible]


def _translate_account_tier_rank(tier: str | None) -> int:
    t = (tier or "").strip().lower()
    if "ultra" in t:
        return 0
    if "paid" in t:
        return 1
    if "free" in t:
        return 2
    if "starter" in t:
        return 4
    return 3


def build_agy_translate_candidates(
    selected_account: str,
    selected_model: str,
    stored_accounts: list[dict[str, Any]],
    quota_statuses: dict[str, dict[str, Any]] | None = None,
) -> list[tuple[str, str, bool]]:
    """Build ordered (account_id, model, is_fallback) candidates for resilient thinking translation."""
    clean_model = (selected_model or "").strip()
    if clean_model == "default":
        clean_model = ""
    if clean_model and agy_models.is_orchestrator_model(clean_model, None):
        clean_model = ""

    def _is_quota_exhausted(acc_id: str) -> bool:
        if not quota_statuses or not acc_id:
            return False
        info = quota_statuses.get(acc_id)
        return bool(info and info.get("exhausted"))

    def _quota_sort_tuple(acc_id: str) -> tuple[int, int]:
        if not quota_statuses or not acc_id:
            return (1, 0)
        info = quota_statuses.get(acc_id)
        if not info or not info.get("known"):
            return (1, 0)
        if info.get("exhausted"):
            return (2, 0)
        min_pct = info.get("min_pct")
        return (0, -(int(min_pct) if isinstance(min_pct, int) else 0))

    if selected_account == AUTO_FREE_FREEPRO_ACCOUNT_ID:
        pool_accounts = select_free_freepro_translate_accounts(stored_accounts)
        if quota_statuses is not None:
            pool_accounts = [
                acc
                for acc in pool_accounts
                if not _is_quota_exhausted(str(acc.get("id") or "").strip())
            ]
            pool_accounts.sort(
                key=lambda acc: (
                    1 if acc.get("verification_blocked") else 0,
                    1 if get_translate_cooldown_reason(str(acc.get("id") or "").strip(), clean_model) else 0,
                    _quota_sort_tuple(str(acc.get("id") or "").strip())[0],
                    0 if _classify_translate_free_pool_kind(acc.get("subscription_tier")) == "freepro" else 1,
                    _quota_sort_tuple(str(acc.get("id") or "").strip())[1],
                    str(acc.get("id") or "").strip(),
                )
            )
        primary_pass: list[tuple[str, str, bool]] = []
        fallback_pass: list[tuple[str, str, bool]] = []
        for idx, acc in enumerate(pool_accounts):
            acc_id = str(acc.get("id") or "").strip()
            acc_fast = _pick_cached_fast_translate_model(acc_id) or "gemini-4-hydrogen-low"
            is_first_acc = idx == 0
            if clean_model:
                cached_entry = agy_models.account_models_cache.get(acc_id)
                cached_ids = {
                    str(m.get("id") or "").strip()
                    for m in (cached_entry[1] if cached_entry and cached_entry[1] else [])
                    if isinstance(m, dict)
                }
                if not cached_ids or clean_model in cached_ids:
                    primary_pass.append((acc_id, clean_model, not is_first_acc))
                    if acc_fast != clean_model:
                        fallback_pass.append((acc_id, acc_fast, True))
                else:
                    primary_pass.append((acc_id, acc_fast, not is_first_acc))
            else:
                primary_pass.append((acc_id, acc_fast, not is_first_acc))
            if acc_fast != "":
                fallback_pass.append((acc_id, "", True))

        deduped_pool: list[tuple[str, str, bool]] = []
        seen_pool: set[tuple[str, str]] = set()
        for acc_id, mod_id, is_fb in primary_pass + fallback_pass:
            key = (acc_id, mod_id)
            if key in seen_pool:
                continue
            seen_pool.add(key)
            deduped_pool.append((acc_id, mod_id, is_fb))
        return deduped_pool

    active_id = next((str(a.get("id") or "").strip() for a in stored_accounts if a.get("active")), "")
    primary_acc = selected_account or active_id
    primary_exists = (not primary_acc) or (account_files.resolve_account_file(primary_acc) is not None)

    raw_candidates: list[tuple[str, str, bool]] = []
    if primary_exists and not _is_quota_exhausted(primary_acc):
        primary_effective = clean_model or _pick_cached_fast_translate_model(primary_acc)
        raw_candidates.append((primary_acc, primary_effective, False))
        primary_fast = _pick_cached_fast_translate_model(primary_acc) or "gemini-4-hydrogen-low"
        if primary_effective != primary_fast:
            raw_candidates.append((primary_acc, primary_fast, True))
        if primary_effective != "" and primary_fast != "":
            raw_candidates.append((primary_acc, "", True))

    backups = [
        acc
        for acc in stored_accounts
        if str(acc.get("id") or "").strip()
        and str(acc.get("id") or "").strip() != primary_acc
        and not _is_quota_exhausted(str(acc.get("id") or "").strip())
    ]
    backups.sort(
        key=lambda acc: (
            _quota_sort_tuple(str(acc.get("id") or "").strip())[0],
            0 if acc.get("active") else 1,
            _translate_account_tier_rank(acc.get("subscription_tier")),
            _quota_sort_tuple(str(acc.get("id") or "").strip())[1],
        )
    )

    for acc in backups:
        b_id = str(acc.get("id") or "").strip()
        if not b_id or account_files.resolve_account_file(b_id) is None:
            continue
        b_fast = _pick_cached_fast_translate_model(b_id) or "gemini-4-hydrogen-low"
        if clean_model and clean_model != b_fast:
            cached_entry = agy_models.account_models_cache.get(b_id)
            cached_ids = {
                str(m.get("id") or "").strip()
                for m in (cached_entry[1] if cached_entry and cached_entry[1] else [])
                if isinstance(m, dict)
            }
            tier_rank = _translate_account_tier_rank(acc.get("subscription_tier"))
            if (cached_ids and clean_model in cached_ids) or (not cached_ids and tier_rank <= 1):
                raw_candidates.append((b_id, clean_model, True))
        raw_candidates.append((b_id, b_fast, True))
        if b_fast != "":
            raw_candidates.append((b_id, "", True))

    deduped: list[tuple[str, str, bool]] = []
    seen: set[tuple[str, str]] = set()
    for acc_id, mod_id, is_fb in raw_candidates:
        key = (acc_id, mod_id)
        if key in seen:
            continue
        seen.add(key)
        deduped.append((acc_id, mod_id, is_fb))
    return deduped


def list_translate_quota_bypass_entries(
    stored_accounts: list[dict[str, Any]],
    configured_account: str,
    configured_model: str,
) -> list[dict[str, Any]]:
    """Surface cached 0% (5h or weekly) accounts as cooldown-like bypass entries for monitoring."""
    disk_cache = account_quota.load_quota_disk_cache()
    scope_accounts = (
        select_free_freepro_translate_accounts(stored_accounts)
        if configured_account == AUTO_FREE_FREEPRO_ACCOUNT_ID
        else stored_accounts
    )
    bypasses: list[dict[str, Any]] = []
    for acc in scope_accounts:
        acc_id = str(acc.get("id") or "").strip()
        if not acc_id:
            continue
        q_info = account_quota.inspect_translate_account_quota(
            acc_id,
            configured_model,
            account_quota.get_cached_account_quota_entry(acc_id, disk_cache=disk_cache),
        )
        if not q_info.get("exhausted"):
            continue
        bypasses.append(
            {
                "scope": "account",
                "account_id": acc_id,
                "model": "",
                "category": "quota_exhausted",
                "reason": q_info.get("reason") or "5小时或周额度已用尽（0%）",
                "remaining_seconds": int(q_info.get("remaining_seconds") or 1800),
                "recorded_at": None,
            }
        )
    return bypasses
