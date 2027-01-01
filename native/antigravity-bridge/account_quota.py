"""The quota of each account: asking the CLI for it, reading its answer, and the copies in memory and on disk."""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import json
import logging
import os
import re
import threading
import time
from pathlib import Path
from typing import Any

from fastapi import HTTPException

from process_lifecycle import reap_cli_process
import account_files
import account_tiers
import agy_homes
import bridge_settings as settings
import task_isolation

logger = logging.getLogger("antigravity-chat")

quota_cache: dict[str, Any] = {
    "data": None,
    "timestamp": 0.0,
    "retry_at": 0.0,
}
_quota_lock = asyncio.Lock()
_account_quota_cache: dict[str, dict[str, Any]] = {}
_account_quota_locks: dict[str, asyncio.Lock] = {}
_account_quota_sem: asyncio.Semaphore | None = None
_quota_disk_lock = threading.Lock()
QUOTA_TIMEOUT_SECONDS = 25.0
QUOTA_RETRY_SECONDS = 15.0
ACCOUNT_QUOTA_CACHE_TTL_SECONDS = 300.0


def _quotas_cache_file() -> Path:
    return settings.ACCOUNTS_DIR.parent / "account_quotas.json"


def load_quota_disk_cache() -> dict[str, dict[str, Any]]:
    cache_file = _quotas_cache_file()
    with _quota_disk_lock:
        if not cache_file.exists():
            return {}
        try:
            data = json.loads(cache_file.read_text())
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}


def _save_quota_disk_entry(account_id: str, entry: dict[str, Any]) -> None:
    if not account_id:
        return
    cache_file = _quotas_cache_file()
    with _quota_disk_lock:
        cache: dict[str, Any] = {}
        if cache_file.exists():
            try:
                loaded = json.loads(cache_file.read_text())
                if isinstance(loaded, dict):
                    cache = loaded
            except Exception:
                cache = {}
        cache[account_id] = entry
        try:
            cache_file.parent.mkdir(parents=True, exist_ok=True)
            tmp = cache_file.with_suffix(".tmp")
            tmp.write_text(json.dumps(cache, indent=2, ensure_ascii=False) + "\n")
            tmp.chmod(0o600)
            tmp.replace(cache_file)
        except Exception as exc:
            logger.warning("Failed to save account quota cache: %s", exc)


def remove_quota_disk_entry(account_id: str) -> None:
    _account_quota_cache.pop(account_id, None)
    _account_quota_locks.pop(account_id, None)
    cache_file = _quotas_cache_file()
    with _quota_disk_lock:
        if not cache_file.exists():
            return
        try:
            loaded = json.loads(cache_file.read_text())
            if isinstance(loaded, dict) and account_id in loaded:
                loaded.pop(account_id, None)
                tmp = cache_file.with_suffix(".tmp")
                tmp.write_text(json.dumps(loaded, indent=2, ensure_ascii=False) + "\n")
                tmp.chmod(0o600)
                tmp.replace(cache_file)
        except Exception:
            pass


def get_cached_account_quota_entry(
    account_id: str,
    disk_cache: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any] | None:
    acc_id = (account_id or "").strip()
    if not acc_id:
        return None
    slot = _account_quota_cache.get(acc_id)
    if isinstance(slot, dict) and isinstance(slot.get("data"), dict) and isinstance(slot["data"].get("quotas"), list):
        return slot["data"]
    cache = disk_cache if disk_cache is not None else load_quota_disk_cache()
    entry = cache.get(acc_id)
    if isinstance(entry, dict) and isinstance(entry.get("quotas"), list):
        return entry
    return None


TRANSLATE_QUOTA_STALE_SECONDS = 120.0


def _parse_iso_utc_timestamp(raw: str | None) -> float | None:
    text = (raw or "").strip()
    if not text:
        return None
    try:
        normalized = text[:-1] + "+00:00" if text.endswith(("Z", "z")) else text
        dt = datetime.fromisoformat(normalized)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except Exception:
        return None


def translate_quota_group_for_model(model: str | None) -> str:
    clean = (model or "").strip().lower()
    if not clean or clean == "default":
        return "gemini"
    if "claude" in clean or "gpt" in clean or clean.startswith(("o1", "o3", "o4")):
        return "claude_gpt"
    if "argon" in clean:
        return "argon"
    return "gemini"


def inspect_translate_account_quota(
    account_id: str,
    model: str | None,
    quota_entry: dict[str, Any] | None,
    now_ts: float | None = None,
) -> dict[str, Any]:
    """Check whether an account's 5-hour or weekly quota for the target model group is exhausted (<= 0%)."""
    now = time.time() if now_ts is None else now_ts
    if not isinstance(quota_entry, dict) or not isinstance(quota_entry.get("quotas"), list) or not quota_entry.get("quotas"):
        return {
            "known": False,
            "exhausted": False,
            "five_hour_exhausted": False,
            "weekly_exhausted": False,
            "five_hour_pct": None,
            "weekly_pct": None,
            "five_hour_resets_at": None,
            "weekly_resets_at": None,
            "min_pct": None,
            "remaining_seconds": None,
            "reason": None,
            "needs_sync_refresh": bool((account_id or "").strip()),
            "needs_bg_refresh": False,
            "measured_at": None,
        }

    measured_at_raw = quota_entry.get("timestamp")
    try:
        measured_at = float(measured_at_raw) if measured_at_raw is not None else None
    except (TypeError, ValueError):
        measured_at = None

    group = translate_quota_group_for_model(model)
    raw_items = [item for item in quota_entry.get("quotas", []) if isinstance(item, dict) and item.get("type") in ("five_hour", "weekly")]

    def _matches_group(item: dict[str, Any], target_group: str) -> bool:
        m_name = str(item.get("model") or "").strip().lower()
        t_name = str(item.get("type_name") or "").strip().lower()
        is_argon = "argon" in m_name or "argon" in t_name
        if target_group == "claude_gpt":
            return "claude" in m_name or "gpt" in m_name
        if target_group == "argon":
            return is_argon
        return "gemini" in m_name and not is_argon

    matched = [item for item in raw_items if _matches_group(item, group)]
    if not matched and group == "argon":
        matched = [item for item in raw_items if _matches_group(item, "gemini")]
    if not matched:
        matched = [
            item
            for item in raw_items
            if "argon" not in str(item.get("model") or "").lower()
            and "argon" not in str(item.get("type_name") or "").lower()
        ]

    five_hour_pct: int | None = None
    weekly_pct: int | None = None
    five_hour_resets_at: str | None = None
    weekly_resets_at: str | None = None
    five_hour_exhausted = False
    weekly_exhausted = False
    needs_sync_refresh = False
    max_reset_remaining: int | None = None

    for item in matched:
        wtype = str(item.get("type") or "").strip()
        try:
            pct = int(item.get("percentage"))
        except (TypeError, ValueError):
            continue
        resets_at = str(item.get("resets_at") or "").strip() or None
        reset_ts = _parse_iso_utc_timestamp(resets_at)

        window_exhausted = False
        if pct <= 0:
            if reset_ts is not None:
                if now < reset_ts:
                    window_exhausted = True
                    rem = max(1, int(round(reset_ts - now)))
                    max_reset_remaining = rem if max_reset_remaining is None else max(max_reset_remaining, rem)
                else:
                    needs_sync_refresh = True
            elif measured_at is not None and (now - measured_at) < 6 * 3600:
                window_exhausted = True
                max_reset_remaining = max_reset_remaining or 1800
            else:
                needs_sync_refresh = True

        if wtype == "five_hour":
            if five_hour_pct is None or pct < five_hour_pct:
                five_hour_pct = pct
                five_hour_resets_at = resets_at
            if window_exhausted:
                five_hour_exhausted = True
        elif wtype == "weekly":
            if weekly_pct is None or pct < weekly_pct:
                weekly_pct = pct
                weekly_resets_at = resets_at
            if window_exhausted:
                weekly_exhausted = True

    exhausted = five_hour_exhausted or weekly_exhausted
    reason: str | None = None
    if five_hour_exhausted and weekly_exhausted:
        reason = "5小时额度与周额度均已用尽（0%）"
    elif five_hour_exhausted:
        suffix = f"，重置时间 {five_hour_resets_at}" if five_hour_resets_at else ""
        reason = f"5小时额度已用尽（0%{suffix}）"
    elif weekly_exhausted:
        suffix = f"，重置时间 {weekly_resets_at}" if weekly_resets_at else ""
        reason = f"周额度已用尽（0%{suffix}）"

    pct_values = [p for p in (five_hour_pct, weekly_pct) if p is not None]
    min_pct = min(pct_values) if pct_values else None
    age = (now - measured_at) if measured_at is not None else None
    needs_bg_refresh = (not needs_sync_refresh) and (age is None or age >= TRANSLATE_QUOTA_STALE_SECONDS)

    return {
        "known": bool(pct_values),
        "exhausted": exhausted,
        "five_hour_exhausted": five_hour_exhausted,
        "weekly_exhausted": weekly_exhausted,
        "five_hour_pct": five_hour_pct,
        "weekly_pct": weekly_pct,
        "five_hour_resets_at": five_hour_resets_at,
        "weekly_resets_at": weekly_resets_at,
        "min_pct": min_pct,
        "remaining_seconds": max_reset_remaining if exhausted else None,
        "reason": reason,
        "needs_sync_refresh": needs_sync_refresh,
        "needs_bg_refresh": needs_bg_refresh,
        "measured_at": measured_at,
    }


GEMINI_ADMIN_CONSOLE_URL = "https://gemini.admin.google.com"
AGY_CREDITS_BILLING_URL = "https://antigravity.google/g1-credits"


def invalidate_account_quota_cache(account_id: str) -> None:
    target_file = account_files.resolve_account_file(account_id)
    canonical = target_file.stem if target_file else account_id
    _account_quota_cache.pop(canonical, None)
    if account_files.active_account_id() == canonical:
        quota_cache["data"] = None
        quota_cache["timestamp"] = 0.0
        quota_cache["retry_at"] = 0.0


def _is_managed_workspace_tier(tier_entry: Any) -> bool:
    if not isinstance(tier_entry, dict):
        return False
    paid_id = str(tier_entry.get("paid_tier_id") or "").strip().lower().replace("_", "-")
    cur_id = str(tier_entry.get("current_tier_id") or "").strip().lower().replace("_", "-")
    tier_name = str(tier_entry.get("tier") or "").strip().lower()
    if paid_id.startswith("ws-") or any(tok in paid_id for tok in ("teams", "team-", "enterprise", "business", "workspace", "payg")):
        return True
    if any(tok in cur_id for tok in ("enterprise", "business", "gcp-ge-plus", "gcp-ge-ultra")):
        return True
    if any(tok in tier_name for tok in ("teams", "team standard", "team premium", "enterprise", "business", "workspace", "pay as you go", "payg")):
        return True
    return False


def _summarize_usage_group_description(model: str, description: str) -> dict[str, Any]:
    lower = description.lower()
    not_included = "not included" in lower
    payg = any(tok in lower for tok in ("pay-as-you-go", "pay as you go", "prepaid", "ai credits", "billed"))
    included = not not_included and any(tok in lower for tok in ("draws from your quota", "included", "shared quota", "quota pool", "base quota", "your quota"))

    if not_included and payg:
        summary = "不含在基础配额内，按量计费（需管理员开通）"
    elif not_included:
        summary = "不含在基础配额内，请联系管理员开通"
    elif included and payg:
        summary = "使用企业/团队配额，按量超额由管理员统一管理"
    elif included:
        summary = "使用企业/团队配额，由管理员统一管理"
    elif payg:
        summary = "按量计费（组织预付额度），由管理员统一管理"
    else:
        summary = description

    return {
        "model": model,
        "description": description,
        "summary": summary,
        "included": included,
        "payg": payg,
    }


def _parse_usage_output(usage_text: str) -> list[dict]:
    stripped = (usage_text or "").lstrip()
    if stripped.startswith("{"):
        try:
            payload = json.loads(stripped)
            groups = ((payload.get("command") or {}).get("data") or {}).get("groups")
            if isinstance(groups, list):
                items: list[dict] = []
                for group in groups:
                    if not isinstance(group, dict):
                        continue
                    m_name = str(group.get("name") or "").strip()
                    for bucket in group.get("buckets") or []:
                        if not isinstance(bucket, dict):
                            continue
                        frac = bucket.get("remaining_fraction")
                        if not isinstance(frac, (int, float)):
                            continue
                        pct = max(0, min(100, int(round(float(frac) * 100))))
                        l_type = str(bucket.get("name") or bucket.get("window") or "").strip()
                        win = str(bucket.get("window") or "").strip().lower()
                        is_5h = win in ("5h", "five_hour") or "Five Hour" in l_type
                        is_weekly = win == "weekly" or "Weekly" in l_type
                        type_code = "five_hour" if is_5h else ("weekly" if is_weekly else "daily")
                        type_label = "5小时滑动额度 (消失额度)" if is_5h else ("周额度" if is_weekly else "每日额度")
                        items.append({
                            "model": m_name,
                            "type": type_code,
                            "type_name": l_type or type_code,
                            "label": type_label,
                            "percentage": pct,
                            # The UI rounds to whole percents. Automation needs to distinguish 99.9% from 100%.
                            "remaining_fraction": frac,
                            "resets_at": str(bucket.get("reset_time") or "").strip(),
                        })
                return items
        except Exception:
            pass

    pattern = re.compile(
        r"^[ \t]*(.+?)(?:\t+|[ ]{2,})((?:(?:Weekly|Five Hour|Daily)\s+Limit\s+Remaining|Gemini 4 Argon Weekly Limit))(?:\t+|[ ]+)(\d+)%(?:[ \t]+([^\r\n]*))?[ \t]*$",
        re.M,
    )
    items = []
    for match in pattern.finditer(usage_text):
        m_name, l_type, pct_str, resets_raw = match.groups()
        m_name = m_name.strip()
        l_type = l_type.strip()
        pct = int(pct_str)
        resets_at = (resets_raw or "").strip()

        is_5h = "Five Hour" in l_type
        is_weekly = "Weekly" in l_type
        is_daily = "Daily" in l_type

        type_code = "five_hour" if is_5h else ("weekly" if is_weekly else "daily")
        type_label = "5小时滑动额度 (消失额度)" if is_5h else ("周额度" if is_weekly else "每日额度")

        items.append({
            "model": m_name,
            "type": type_code,
            "type_name": l_type,
            "label": type_label,
            "percentage": pct,
            "resets_at": resets_at,
        })
    return items


def _parse_usage_groups(usage_text: str) -> list[dict]:
    """Parse informational quota group descriptions (e.g. Workspace Team / Enterprise / PAYG accounts)."""
    stripped = (usage_text or "").lstrip()
    if stripped.startswith("{"):
        try:
            payload = json.loads(stripped)
            groups = ((payload.get("command") or {}).get("data") or {}).get("groups")
            if isinstance(groups, list):
                parsed: list[dict] = []
                for group in groups:
                    if not isinstance(group, dict):
                        continue
                    if group.get("buckets"):
                        continue
                    m_name = str(group.get("name") or "").strip()
                    desc = str(group.get("description") or "").strip()
                    if m_name and desc:
                        parsed.append(_summarize_usage_group_description(m_name, desc))
                return parsed
        except Exception:
            pass

    pct_line = re.compile(
        r"^[ \t]*(.+?)(?:\t+|[ ]{2,})((?:(?:Weekly|Five Hour|Daily)\s+Limit\s+Remaining|Gemini 4 Argon Weekly Limit))(?:\t+|[ ]+)(\d+)%(?:[ \t]+([^\r\n]*))?[ \t]*$"
    )
    groups: list[dict] = []
    for raw_line in (usage_text or "").splitlines():
        if not raw_line.strip() or "\t" not in raw_line:
            continue
        if pct_line.match(raw_line):
            continue
        parts = [p.strip() for p in raw_line.split("\t") if p.strip()]
        if len(parts) < 2:
            continue
        model = parts[0]
        description = " ".join(parts[1:]).strip()
        if not model or not description or model.lower().startswith("error"):
            continue
        groups.append(_summarize_usage_group_description(model, description))
    return groups


def _parse_credits_output(credits_text: str) -> int:
    m = re.search(r"Remaining credits\s+(\d+)", credits_text)
    if m:
        try:
            return int(m.group(1))
        except ValueError:
            pass
    return 0


def _parse_credits_details(credits_text: str) -> dict[str, Any]:
    text = credits_text or ""
    m = re.search(r"Remaining credits\s+(\d+)", text)
    if m:
        try:
            return {"credits": int(m.group(1)), "credits_reported": True, "cli_disabled_notice": False, "ineligible": False}
        except ValueError:
            pass
    lower = text.lower()
    if "ai credits not enabled" in lower:
        return {"credits": None, "credits_reported": False, "cli_disabled_notice": True, "ineligible": False}
    if "aren't available" in lower or "not available" in lower:
        return {"credits": None, "credits_reported": False, "cli_disabled_notice": False, "ineligible": True}
    return {"credits": 0, "credits_reported": False, "cli_disabled_notice": False, "ineligible": False}


async def fetch_quota_from_agy(force: bool = False) -> dict:
    async with _quota_lock:
        now = time.time()
        if not force and quota_cache["data"] and (now - quota_cache["timestamp"] < 45.0):
            res = dict(quota_cache["data"])
            res["cached"] = True
            return res

        retry_delay = quota_cache.get("retry_at", 0.0) - time.monotonic()
        if retry_delay > 0:
            raise HTTPException(
                status_code=quota_cache.get("error_status", 504),
                detail=quota_cache.get("error_detail", "获取额度暂时不可用，请稍后刷新重试"),
                headers={"Retry-After": str(max(1, int(retry_delay + 0.999)))},
            )

        active_id = account_files.active_account_id()
        tier_entry = account_tiers.load_tier_cache().get(active_id) if active_id else None
        subscription_tier = account_tiers.resolve_cached_tier(tier_entry)
        skip_credits = _is_managed_workspace_tier(tier_entry)

        proc_usage = proc_credits = None
        try:
            proc_usage = await task_isolation.start_process(
                settings.AGY_BIN, "-p=/usage",
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                cwd=str(settings.SCRATCH),
                env=agy_homes.agy_environment(),
                start_new_session=os.name == "posix",
            )
            if not skip_credits:
                proc_credits = await task_isolation.start_process(
                    settings.AGY_BIN, "-p=/credits",
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    cwd=str(settings.SCRATCH),
                    env=agy_homes.agy_environment(),
                    start_new_session=os.name == "posix",
                )
                (out_usage, _), (out_credits, _) = await asyncio.wait_for(
                    asyncio.gather(proc_usage.communicate(), proc_credits.communicate()),
                    timeout=QUOTA_TIMEOUT_SECONDS,
                )
            else:
                out_usage, _ = await asyncio.wait_for(
                    proc_usage.communicate(),
                    timeout=QUOTA_TIMEOUT_SECONDS,
                )
                out_credits = b""
        except asyncio.TimeoutError:
            logger.warning("agy usage/credits timed out")
            quota_cache.update(retry_at=time.monotonic() + QUOTA_RETRY_SECONDS,
                                error_status=504, error_detail="获取额度超时，请稍后刷新重试")
            raise HTTPException(status_code=504, detail="获取额度超时，请稍后刷新重试")
        except Exception as exc:
            logger.error("Error executing agy usage: %s", exc)
            quota_cache.update(retry_at=time.monotonic() + QUOTA_RETRY_SECONDS,
                                error_status=500, error_detail="获取额度失败，请稍后重试")
            raise HTTPException(status_code=500, detail=f"获取额度失败: {exc}")
        finally:
            await asyncio.gather(reap_cli_process(proc_usage), reap_cli_process(proc_credits))

        usage_text = out_usage.decode("utf-8", errors="replace")
        credits_text = out_credits.decode("utf-8", errors="replace")

        quotas = _parse_usage_output(usage_text)
        usage_groups = _parse_usage_groups(usage_text)
        is_managed = (not quotas) and bool(usage_groups)
        credits_val = 0 if skip_credits else _parse_credits_output(credits_text)
        credits_details = {"credits": 0, "credits_reported": False, "cli_disabled_notice": False, "ineligible": True} if skip_credits else _parse_credits_details(credits_text)
        use_g1_credits = agy_homes.get_account_use_g1_credits(active_id)

        current_email = "未知账号"
        try:
            active_data, _ = account_files.read_slot_token(settings.ACTIVE_TOKEN_FILE)
            if active_data:
                info = account_files.get_token_account_info(active_data)
                current_email = info.get("email") or current_email
        except Exception:
            pass

        data = {
            "ok": True,
            "email": current_email,
            "subscription_tier": subscription_tier,
            "quota_mode": "percentage" if quotas else ("managed" if is_managed else "unknown"),
            "quotas": quotas,
            "usage_groups": usage_groups,
            "dashboard_url": GEMINI_ADMIN_CONSOLE_URL if is_managed else None,
            "credits": credits_val,
            "credits_reported": bool(credits_details.get("credits_reported")),
            "credits_ineligible": bool(credits_details.get("ineligible")) or is_managed or skip_credits,
            "use_g1_credits": use_g1_credits,
            "credits_billing_url": GEMINI_ADMIN_CONSOLE_URL if (is_managed or skip_credits) else AGY_CREDITS_BILLING_URL,
            "timestamp": now,
        }

        quota_cache["data"] = data
        quota_cache["timestamp"] = now
        quota_cache["retry_at"] = 0.0
        if active_id and (quotas or usage_groups):
            entry = {**data, "account_id": active_id}
            _account_quota_cache[active_id] = {"data": entry, "timestamp": now, "retry_at": 0.0}
            _save_quota_disk_entry(active_id, entry)
        res = dict(data)
        res["cached"] = False
        return res


async def fetch_quota_for_account(account_id: str, force: bool = False, include_credits: bool = True) -> dict:
    """Measure one stored Antigravity account in its isolated HOME without switching the active account."""
    global _account_quota_sem
    target_file = account_files.resolve_account_file(account_id)
    if not target_file or not target_file.exists():
        raise HTTPException(status_code=404, detail=f"账号 '{account_id}' 不存在")
    canonical_id = target_file.stem
    try:
        token_data = json.loads(target_file.read_text())
        account_email = account_files.get_token_account_info(token_data).get("email") or canonical_id
    except Exception:
        account_email = canonical_id

    lock = _account_quota_locks.setdefault(canonical_id, asyncio.Lock())
    async with lock:
        now = time.time()
        slot = _account_quota_cache.get(canonical_id)
        if slot is None:
            disk_entry = load_quota_disk_cache().get(canonical_id)
            has_disk_quota = isinstance(disk_entry, dict) and (
                (isinstance(disk_entry.get("quotas"), list) and bool(disk_entry.get("quotas")))
                or (isinstance(disk_entry.get("usage_groups"), list) and bool(disk_entry.get("usage_groups")))
            )
            if has_disk_quota and disk_entry.get("timestamp"):
                slot = {"data": disk_entry, "timestamp": float(disk_entry["timestamp"]), "retry_at": 0.0}
                _account_quota_cache[canonical_id] = slot
            else:
                slot = {"data": None, "timestamp": 0.0, "retry_at": 0.0}
                _account_quota_cache[canonical_id] = slot

        if not force and slot.get("data") and (now - float(slot.get("timestamp") or 0.0) < ACCOUNT_QUOTA_CACHE_TTL_SECONDS):
            res = dict(slot["data"])
            res["account_id"] = canonical_id
            res["cached"] = True
            return res

        retry_delay = float(slot.get("retry_at") or 0.0) - time.monotonic()
        if retry_delay > 0:
            raise HTTPException(
                status_code=int(slot.get("error_status") or 504),
                detail=str(slot.get("error_detail") or "获取额度暂时不可用，请稍后刷新重试"),
                headers={"Retry-After": str(max(1, int(retry_delay + 0.999)))},
            )

        if _account_quota_sem is None:
            _account_quota_sem = asyncio.Semaphore(3)

        tier_entry = account_tiers.load_tier_cache().get(canonical_id)
        subscription_tier = account_tiers.resolve_cached_tier(tier_entry)
        run_credits = include_credits and not _is_managed_workspace_tier(tier_entry)

        async with _account_quota_sem:
            proc_usage = proc_credits = None
            try:
                env = agy_homes.agy_environment(account_id=canonical_id)
                proc_usage = await task_isolation.start_process(
                    settings.AGY_BIN, "-p=/usage",
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    cwd=str(settings.SCRATCH),
                    env=env,
                    start_new_session=os.name == "posix",
                )
                if run_credits:
                    proc_credits = await task_isolation.start_process(
                        settings.AGY_BIN, "-p=/credits",
                        stdin=asyncio.subprocess.DEVNULL,
                        stdout=asyncio.subprocess.PIPE,
                        stderr=asyncio.subprocess.PIPE,
                        cwd=str(settings.SCRATCH),
                        env=env,
                        start_new_session=os.name == "posix",
                    )
                    (out_usage, _), (out_credits, _) = await asyncio.wait_for(
                        asyncio.gather(proc_usage.communicate(), proc_credits.communicate()),
                        timeout=QUOTA_TIMEOUT_SECONDS,
                    )
                else:
                    out_usage, _ = await asyncio.wait_for(
                        proc_usage.communicate(),
                        timeout=QUOTA_TIMEOUT_SECONDS,
                    )
                    out_credits = b""
            except asyncio.TimeoutError:
                logger.warning("agy usage timed out for account %s", canonical_id)
                slot.update(
                    retry_at=time.monotonic() + QUOTA_RETRY_SECONDS,
                    error_status=504,
                    error_detail="获取额度超时，请稍后刷新重试",
                )
                raise HTTPException(status_code=504, detail="获取额度超时，请稍后刷新重试")
            except HTTPException:
                raise
            except Exception as exc:
                logger.error("Error executing agy usage for %s: %s", canonical_id, exc)
                slot.update(
                    retry_at=time.monotonic() + QUOTA_RETRY_SECONDS,
                    error_status=500,
                    error_detail="获取额度失败，请稍后重试",
                )
                raise HTTPException(status_code=500, detail=f"获取额度失败: {exc}")
            finally:
                await asyncio.gather(reap_cli_process(proc_usage), reap_cli_process(proc_credits))

        usage_text = out_usage.decode("utf-8", errors="replace")
        credits_text = out_credits.decode("utf-8", errors="replace")
        quotas = _parse_usage_output(usage_text)
        usage_groups = _parse_usage_groups(usage_text)
        is_managed = (not quotas) and bool(usage_groups)
        credits_val = _parse_credits_output(credits_text) if run_credits else (0 if is_managed else int((slot.get("data") or {}).get("credits") or 0))
        credits_details = _parse_credits_details(credits_text) if run_credits else {
            "credits": credits_val,
            "credits_reported": bool((slot.get("data") or {}).get("credits_reported")),
            "cli_disabled_notice": False,
            "ineligible": is_managed or _is_managed_workspace_tier(tier_entry),
        }
        use_g1_credits = agy_homes.get_account_use_g1_credits(canonical_id)
        measured_at = time.time()
        data = {
            "ok": True,
            "account_id": canonical_id,
            "email": account_email,
            "subscription_tier": subscription_tier,
            "quota_mode": "percentage" if quotas else ("managed" if is_managed else "unknown"),
            "quotas": quotas,
            "usage_groups": usage_groups,
            "dashboard_url": GEMINI_ADMIN_CONSOLE_URL if is_managed else None,
            "credits": credits_val,
            "credits_reported": bool(credits_details.get("credits_reported")),
            "credits_ineligible": bool(credits_details.get("ineligible")) or is_managed or _is_managed_workspace_tier(tier_entry),
            "use_g1_credits": use_g1_credits,
            "credits_billing_url": GEMINI_ADMIN_CONSOLE_URL if (is_managed or _is_managed_workspace_tier(tier_entry)) else AGY_CREDITS_BILLING_URL,
            "timestamp": measured_at,
        }
        if quotas or usage_groups:
            slot["data"] = data
            slot["timestamp"] = measured_at
            slot["retry_at"] = 0.0
            _save_quota_disk_entry(canonical_id, data)
            if account_files.active_account_id() == canonical_id:
                quota_cache["data"] = data
                quota_cache["timestamp"] = measured_at
                quota_cache["retry_at"] = 0.0
        res = dict(data)
        res["cached"] = False
        return res
