"""Asks Google in the background for the subscription tier of an account."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import time
import urllib.error
import urllib.request

from process_lifecycle import reap_cli_process
from egress import egress_environment
import account_files
import account_store
import account_tiers
import agy_homes
import bridge_settings as settings
import task_isolation

logger = logging.getLogger("antigravity-chat")

ACCOUNT_TIER_TTL_SECONDS = 1800.0
ACCOUNT_TIER_RETRY_SECONDS = 120.0

tier_refresh_tasks: dict[str, asyncio.Task] = {}
tier_retry_at: dict[str, float] = {}
_tier_refresh_sem: asyncio.Semaphore | None = None


def _http_post_json(url: str, access_token: str, payload: dict, env: dict[str, str], timeout: float = 15.0) -> dict:
    proxies: dict[str, str] = {}
    https_proxy = env.get("HTTPS_PROXY") or env.get("https_proxy") or env.get("ALL_PROXY") or env.get("all_proxy")
    http_proxy = env.get("HTTP_PROXY") or env.get("http_proxy") or env.get("ALL_PROXY") or env.get("all_proxy")
    if https_proxy:
        proxies["https"] = https_proxy
    if http_proxy:
        proxies["http"] = http_proxy
    opener = urllib.request.build_opener(urllib.request.ProxyHandler(proxies)) if proxies else urllib.request.build_opener()
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {access_token}",
            "Content-Type": "application/json",
            "User-Agent": "antigravity/1.5.15",
        },
        method="POST",
    )
    with opener.open(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


async def _refresh_account_token_via_cli(account_id: str) -> str | None:
    proc = None
    try:
        proc = await task_isolation.start_process(
            settings.AGY_BIN, "-p=/credits",
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
            cwd=str(settings.SCRATCH),
            env=agy_homes.agy_environment(account_id=account_id),
            start_new_session=os.name == "posix",
        )
        await asyncio.wait_for(proc.communicate(), timeout=20.0)
    except Exception as exc:
        logger.debug("Token refresh via agy CLI failed for %s: %s", account_id, exc)
    finally:
        await reap_cli_process(proc)
    agy_homes.sync_account_home_token_to_storage(account_id)
    target_file = account_files.resolve_account_file(account_id)
    if not target_file or not target_file.exists():
        return None
    try:
        data = json.loads(target_file.read_text())
        tok = data.get("token")
        return tok.get("access_token") if isinstance(tok, dict) else (tok if isinstance(tok, str) else None)
    except Exception:
        return None


async def load_code_assist(account_id: str, access_token: str, base_url: str, env: dict[str, str]) -> tuple[dict, str]:
    """Resolve the current subscription and project, refreshing only this account on 401."""
    lca_url = f"{base_url}/v1internal:loadCodeAssist"
    lca_payload = {"metadata": {"ideType": "IDE_UNSPECIFIED", "platform": "PLATFORM_UNSPECIFIED", "pluginType": "GEMINI"}}

    try:
        lca = await asyncio.to_thread(_http_post_json, lca_url, access_token, lca_payload, env)
    except urllib.error.HTTPError as err:
        if err.code != 401:
            raise
        refreshed_token = await _refresh_account_token_via_cli(account_id)
        if not refreshed_token:
            raise
        access_token = refreshed_token
        lca = await asyncio.to_thread(_http_post_json, lca_url, access_token, lca_payload, env)
    return lca, access_token


async def refresh_account_tier(account_id: str) -> str | None:
    global _tier_refresh_sem
    if _tier_refresh_sem is None:
        _tier_refresh_sem = asyncio.Semaphore(3)
    async with _tier_refresh_sem:
        target_file = account_files.resolve_account_file(account_id)
        if not target_file or not target_file.exists():
            return None
        try:
            data = json.loads(target_file.read_text())
            tok = data.get("token")
            access_token = tok.get("access_token") if isinstance(tok, dict) else (tok if isinstance(tok, str) else None)
            if not access_token:
                return None
        except Exception:
            return None

        env = egress_environment(os.environ.copy())
        base_url = env.get("CLOUD_CODE_URL", "https://daily-cloudcode-pa.googleapis.com").rstrip("/")
        try:
            lca, _ = await load_code_assist(account_id, access_token, base_url, env)

            fam: dict | None = None
            paid_tier = lca.get("paidTier") if isinstance(lca, dict) else None
            paid_id = str(paid_tier.get("id") or "").strip().lower() if isinstance(paid_tier, dict) else ""
            if paid_id and (paid_id == "g1-pro-tier" or ("pro" in paid_id and "ultra" not in paid_id)):
                # Raw fetchAvailableModels returns the whole catalog for every Pro account, so it cannot
                # tell PaidPro from FreePro; `agy models` lists only the models this account may use.
                try:
                    cli_models = await account_store.fetch_account_models(account_id)
                except Exception as exc:
                    cli_models = []
                    logger.debug("agy models failed for %s: %s", account_id, exc)
                if cli_models:
                    fam = {"models": {m["id"]: {} for m in cli_models}}

            tier = account_tiers.classify_antigravity_tier(lca, fam)
            validation = account_tiers.extract_account_validation(lca)
            # No current/paid tier at all means Google serves nothing until the account is verified.
            blocked = bool(validation) and not tier
            if tier or validation:
                account_tiers.save_tier_cache_entry(account_id, {
                    "v": account_tiers.ACCOUNT_TIER_CACHE_VERSION,
                    "tier": tier,
                    "paid_tier_id": paid_id or None,
                    "current_tier_id": str((lca.get("currentTier") or {}).get("id") or "") or None,
                    "validation": validation,
                    "blocked": blocked,
                    "checked_at": time.time(),
                })
            if tier:
                tier_retry_at.pop(account_id, None)
            elif blocked:
                tier_retry_at[account_id] = time.monotonic() + ACCOUNT_TIER_RETRY_SECONDS
            return tier
        except Exception as exc:
            logger.debug("Failed to refresh subscription tier for agy account %s: %s", account_id, exc)
            tier_retry_at[account_id] = time.monotonic() + ACCOUNT_TIER_RETRY_SECONDS
            return None


def schedule_tier_refresh(accounts: list[dict], force: bool = False) -> None:
    if os.environ.get("AGY_DISABLE_TIER_REFRESH") == "1":
        return
    cache = account_tiers.load_tier_cache()
    now = time.time()
    mono = time.monotonic()
    for acc in accounts:
        account_id = acc.get("id")
        if not account_id:
            continue
        existing_task = tier_refresh_tasks.get(account_id)
        if existing_task and not existing_task.done():
            continue
        if not force and tier_retry_at.get(account_id, 0.0) > mono:
            continue
        cached = cache.get(account_id)
        if (
            not force
            and isinstance(cached, dict)
            and cached.get("v") == account_tiers.ACCOUNT_TIER_CACHE_VERSION
            and cached.get("tier")
            and (now - float(cached.get("checked_at") or 0.0) < ACCOUNT_TIER_TTL_SECONDS)
        ):
            continue
        try:
            task = asyncio.create_task(refresh_account_tier(account_id))
        except RuntimeError:
            return
        tier_refresh_tasks[account_id] = task
        task.add_done_callback(lambda _t, aid=account_id: tier_refresh_tasks.pop(aid, None))
