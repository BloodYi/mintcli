"""The accounts the bridge knows: list, add, switch and remove them, and the models each may use."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import time
import uuid
from pathlib import Path

from fastapi import HTTPException

import account_files
import account_quota
import account_tiers
import agy_homes
import agy_models
import bridge_settings as settings
import translate_accounts

logger = logging.getLogger("antigravity-chat")


def list_stored_accounts() -> list[dict]:
    account_files.sync_active_account_to_storage()
    tier_cache = account_tiers.load_tier_cache()
    quota_disk_cache = account_quota.load_quota_disk_cache()
    active_data = {}
    try:
        loaded_active, _ = account_files.read_slot_token(settings.ACTIVE_TOKEN_FILE)
        if isinstance(loaded_active, dict):
            active_data = loaded_active
    except Exception:
        pass

    accounts: list[dict] = []
    if settings.ACCOUNTS_DIR.exists():
        for f in sorted(settings.ACCOUNTS_DIR.glob("*.json")):
            try:
                data = json.loads(f.read_text())
                if not account_files.has_valid_token(data):
                    continue
                info = account_files.get_token_account_info(data)
                is_active = account_files.same_account(active_data, data)
                cached_tier = tier_cache.get(f.stem)
                subscription_tier = account_tiers.resolve_cached_tier(cached_tier)
                validation = cached_tier.get("validation") if isinstance(cached_tier, dict) else None
                if not isinstance(validation, dict):
                    validation = None
                q_info = account_quota.inspect_translate_account_quota(
                    f.stem,
                    None,
                    account_quota.get_cached_account_quota_entry(f.stem, disk_cache=quota_disk_cache),
                )
                translate_quota = (
                    {
                        "five_hour_pct": q_info["five_hour_pct"],
                        "weekly_pct": q_info["weekly_pct"],
                        "exhausted": q_info["exhausted"],
                        "reason": q_info["reason"],
                    }
                    if q_info["known"]
                    else None
                )
                accounts.append({
                    "id": f.stem,
                    "filename": f.name,
                    "email": info["email"],
                    "name": info["name"],
                    "exp": info.get("exp"),
                    "active": is_active,
                    "subscription_tier": subscription_tier,
                    "verification_required": bool(validation),
                    "verification_blocked": bool(validation) and bool(cached_tier.get("blocked")),
                    "verification_message": validation.get("message") if validation else None,
                    "translate_quota": translate_quota,
                    "updated_at": int(f.stat().st_mtime),
                })
            except Exception as exc:
                logger.warning("Failed to parse account file %s: %s", f, exc)

    accounts.sort(key=lambda a: (not a["active"], a["email"]))
    return accounts


def _clear_quota_cache() -> None:
    account_quota.quota_cache["data"] = None
    account_quota.quota_cache["timestamp"] = 0.0
    account_quota.quota_cache["retry_at"] = 0.0
    agy_models.models_cache = None
    agy_models.account_models_cache.clear()


def switch_to_account(account_id: str) -> dict:
    account_files.sync_active_account_to_storage()
    target_file = account_files.resolve_account_file(account_id)
    if not target_file or not target_file.exists():
        raise HTTPException(status_code=404, detail=f"账号 '{account_id}' 不存在")

    content = target_file.read_text()
    data = json.loads(content)
    if not account_files.has_valid_token(data):
        raise HTTPException(status_code=400, detail=f"账号 '{account_id}' 凭证无效")
    info = account_files.get_token_account_info(data)

    active_written = account_files.write_slot_token(settings.ACTIVE_TOKEN_FILE, data, content)

    # Prepare this account's isolated runtime home without touching any other running account.
    try:
        agy_homes.prepare_account_home(target_file.stem)
    except Exception as exc:
        logger.warning("Failed to prepare isolated home during switch to %s: %s", account_id, exc)

    # Sync runtime isolate token if configured
    runtime_home = Path(os.getenv("AGY_RUNTIME_HOME", str(settings.SCRATCH / ".agy-home"))).expanduser().resolve()
    runtime_token = runtime_home / ".gemini" / "antigravity-cli" / "antigravity-oauth-token"
    runtime_unified = account_files.unified_token_file(runtime_token)
    runtime_flag = account_files.unified_session_flag_file(runtime_token)
    if runtime_token.parent.exists():
        try:
            if account_files.is_unified_token(data):
                if runtime_unified.exists() or runtime_token.exists():
                    agy_homes.ensure_symlink(runtime_unified, active_written)
                    agy_homes.ensure_symlink(runtime_flag, account_files.unified_session_flag_file(settings.ACTIVE_TOKEN_FILE))
                    runtime_token.unlink(missing_ok=True)
            else:
                if runtime_token.exists() or runtime_unified.exists():
                    agy_homes.ensure_symlink(runtime_token, active_written)
                    runtime_flag.unlink(missing_ok=True)
                    runtime_unified.unlink(missing_ok=True)
        except Exception:
            pass

    _clear_quota_cache()

    return {
        "ok": True,
        "message": f"成功切换到账号 {info.get('email', account_id)}",
        "active_account": info.get("email", account_id),
    }


def save_new_account(token_data: dict | str, alias: str | None = None, switch_now: bool = False) -> dict:
    if isinstance(token_data, str):
        token_str = token_data.strip()
        if not token_str:
            raise HTTPException(status_code=400, detail="请先粘贴 agy 凭证 JSON，或使用上方「打开官方授权 / 添加账号」完成登录")
        if token_str.startswith("4/") or token_str.startswith(("http://", "https://")):
            raise HTTPException(status_code=400, detail="这是 Google 授权码或链接，请粘贴到上方官方授权卡片的「授权返回码 / 回调地址」框中提交，不要粘贴到手动凭证导入框")
        try:
            data = json.loads(token_str)
        except Exception:
            data = {"token": token_str, "auth_method": "oauth"}
    elif isinstance(token_data, dict):
        data = token_data
    else:
        raise HTTPException(status_code=400, detail="无效的 Token 数据格式")

    if not account_files.has_valid_token(data):
        raise HTTPException(status_code=400, detail="Token 数据中缺少必要的 'token' 字段")

    info = account_files.get_token_account_info(data)
    identifier = alias.strip() if alias and alias.strip() else info.get("email")
    if not identifier or identifier == "unknown":
        identifier = f"account_{uuid.uuid4().hex[:8]}"

    safe_name = "".join(c for c in identifier if c.isalnum() or c in ("@", ".", "_", "-"))
    if not safe_name:
        safe_name = f"account_{uuid.uuid4().hex[:8]}"

    target_file = settings.ACCOUNTS_DIR / f"{safe_name}.json"
    target_file.write_text(json.dumps(data, indent=2) + "\n")
    target_file.chmod(0o600)

    if switch_now:
        switch_to_account(safe_name)

    return {
        "ok": True,
        "id": safe_name,
        "email": info.get("email"),
        "name": info.get("name"),
        "switched": switch_now,
    }


def delete_stored_account(account_id: str) -> dict:
    target_file = account_files.resolve_account_file(account_id)
    if not target_file or not target_file.exists():
        raise HTTPException(status_code=404, detail="账号不存在")

    if agy_homes.active_account_turns.get(target_file.stem, 0) > 0:
        raise HTTPException(status_code=409, detail="该账号仍有回复正在生成，请等待结束后再删除")

    try:
        active_data, _ = account_files.read_slot_token(settings.ACTIVE_TOKEN_FILE)
        if active_data:
            target_data = json.loads(target_file.read_text())
            if account_files.same_account(active_data, target_data):
                raise HTTPException(status_code=400, detail="无法删除当前正在使用的账号，请先切换到其他账号")
    except HTTPException:
        raise
    except Exception:
        pass

    target_file.unlink(missing_ok=True)
    account_tiers.remove_tier_cache_entry(target_file.stem)
    account_quota.remove_quota_disk_entry(target_file.stem)
    return {"ok": True, "message": "账号已删除"}


async def fetch_account_models(account_id: str | None = None) -> list[dict[str, str]]:
    """Fetch the exact models available to a specific agy account (or active account if None)."""
    resolved_id = (account_id or "").strip()
    if resolved_id == "__active__":
        resolved_id = ""
    if resolved_id == translate_accounts.AUTO_FREE_FREEPRO_ACCOUNT_ID:
        pool_accounts = translate_accounts.select_free_freepro_translate_accounts(list_stored_accounts())
        for acc in pool_accounts:
            pool_acc_id = str(acc.get("id") or "").strip()
            if not pool_acc_id:
                continue
            try:
                pool_models = await fetch_account_models(pool_acc_id)
                if pool_models:
                    return pool_models
            except Exception:
                continue
        return []
    if resolved_id:
        if account_files.resolve_account_file(resolved_id) is None:
            raise HTTPException(status_code=404, detail=f"账号 '{resolved_id}' 不存在")
        cache_key = resolved_id
    else:
        active_id = account_files.active_account_id()
        cache_key = active_id or "__active__"

    now = time.monotonic()
    cached = agy_models.account_models_cache.get(cache_key)
    if cached and now - cached[0] < agy_models.MODELS_TTL:
        return cached[1]

    run_env = agy_homes.agy_environment(account_id=resolved_id) if resolved_id else agy_homes.agy_environment()
    names = await agy_models.fetch_profile_models(run_env, "native")
    if names:
        agy_models.account_models_cache[cache_key] = (time.monotonic(), names)
        for m in names:
            agy_models.models_label_map[m["id"]] = m["name"]
    return names


async def available_models(account_id: str | None = None) -> dict:
    if account_id is not None and account_id.strip():
        return {"models": await fetch_account_models(account_id.strip())}

    now = time.monotonic()
    if agy_models.models_cache and now - agy_models.models_cache[0] < agy_models.MODELS_TTL:
        return {"models": agy_models.models_cache[1]}

    run_env = agy_homes.agy_environment()
    complete = True
    if run_env.get("AGY_UPSTREAM_PROFILE", "native").lower() == "desktop":
        names, desktop = await asyncio.gather(
            agy_models.fetch_profile_models(run_env, "native"),
            agy_models.fetch_profile_models(run_env, "desktop"),
        )
        # Shared ids retain the configured desktop behavior; ids available only
        # to the native CLI (e.g. Argon) keep their native execution profile.
        # Keep models from the working profile available during a partial outage.
        # Retry discovery next time rather than caching an incomplete comparison.
        complete = bool(names and desktop)
        combined = {item["id"]: item for item in names}
        combined.update({item["id"]: item for item in desktop})
        names = list(combined.values())
    else:
        names = await agy_models.fetch_profile_models(run_env, "native")
    if names:
        if complete:
            agy_models.models_cache = (time.monotonic(), names)
        for m in names:
            agy_models.models_label_map[m["id"]] = m["name"]
    return {"models": names}
