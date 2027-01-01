"""Routes for the Google accounts and their quota."""
from __future__ import annotations

import asyncio
import json
import time

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, StrictBool

import account_files
import account_quota
import account_store
import account_tier_refresh
import account_tiers
import account_window
import agy_homes

router = APIRouter()


class SwitchAccountRequest(BaseModel):
    id: str


class AddAccountRequest(BaseModel):
    token: str | None = None
    token_json: str | None = None
    alias: str | None = None
    switch_now: StrictBool = False


class AccountCreditsRequest(BaseModel):
    use_g1_credits: StrictBool


class QuotaWindowRequest(BaseModel):
    account_id: str
    group: str


@router.post("/api/internal/quota-window", include_in_schema=False)
async def start_quota_window_ep(req: QuotaWindowRequest, request: Request) -> dict:
    try:
        await account_window.start_window(req.account_id, req.group, request.is_disconnected)
    except Exception:
        # Never pass credentials, project ids, paths, or provider response text upstream.
        raise HTTPException(status_code=502, detail="未确认启动额度窗口") from None
    return {"ok": True, "account_id": req.account_id, "group": req.group}


@router.get("/api/quota")
async def get_quota_ep(force: bool = False, account_id: str | None = None, credits: bool = True) -> dict:
    if account_id:
        return await account_quota.fetch_quota_for_account(account_id=account_id, force=force, include_credits=credits)
    return await account_quota.fetch_quota_from_agy(force=force)


@router.get("/api/accounts/{account_id}/quota")
async def get_account_quota_ep(account_id: str, force: bool = False, credits: bool = True) -> dict:
    return await account_quota.fetch_quota_for_account(account_id=account_id, force=force, include_credits=credits)


@router.get("/api/accounts/{account_id}/credits")
async def get_account_credits_ep(account_id: str) -> dict:
    target_file = account_files.resolve_account_file(account_id)
    if not target_file or not target_file.exists():
        raise HTTPException(status_code=404, detail=f"账号 '{account_id}' 不存在")
    canonical_id = target_file.stem
    tier_entry = account_tiers.load_tier_cache().get(canonical_id)
    managed = account_quota._is_managed_workspace_tier(tier_entry)
    cached = account_quota.load_quota_disk_cache().get(canonical_id) or {}
    return {
        "ok": True,
        "account_id": canonical_id,
        "use_g1_credits": agy_homes.get_account_use_g1_credits(canonical_id),
        "credits": cached.get("credits", 0),
        "credits_reported": bool(cached.get("credits_reported", False)),
        "managed": managed,
        "subscription_tier": account_tiers.resolve_cached_tier(tier_entry),
        "billing_url": account_quota.GEMINI_ADMIN_CONSOLE_URL if managed else account_quota.AGY_CREDITS_BILLING_URL,
    }


@router.post("/api/accounts/{account_id}/credits")
async def set_account_credits_ep(account_id: str, req: AccountCreditsRequest) -> dict:
    target_file = account_files.resolve_account_file(account_id)
    if not target_file or not target_file.exists():
        raise HTTPException(status_code=404, detail=f"账号 '{account_id}' 不存在")
    canonical_id = target_file.stem
    tier_entry = account_tiers.load_tier_cache().get(canonical_id)
    managed = account_quota._is_managed_workspace_tier(tier_entry)
    if managed:
        return {
            "ok": True,
            "account_id": canonical_id,
            "use_g1_credits": False,
            "managed": True,
            "subscription_tier": account_tiers.resolve_cached_tier(tier_entry),
            "billing_url": account_quota.GEMINI_ADMIN_CONSOLE_URL,
            "note": "Workspace/企业账号的按量积分由管理员在 Gemini Admin Console 统一管理，无法通过个人 AI Credits 开关修改。",
        }
    updated = agy_homes.set_account_use_g1_credits(canonical_id, req.use_g1_credits)
    account_quota.invalidate_account_quota_cache(canonical_id)
    return {
        "ok": True,
        **updated,
        "managed": False,
        "subscription_tier": account_tiers.resolve_cached_tier(tier_entry),
        "billing_url": account_quota.AGY_CREDITS_BILLING_URL,
    }


@router.get("/api/accounts")
async def list_accounts_ep(force: bool = False) -> dict:
    accs = account_store.list_stored_accounts()
    account_tier_refresh.schedule_tier_refresh(accs, force=force)
    active_email = next((a["email"] for a in accs if a["active"]), None)
    return {"ok": True, "active_account": active_email, "accounts": accs}


@router.post("/api/accounts/switch")
async def switch_account_ep(req: SwitchAccountRequest) -> dict:
    return account_store.switch_to_account(req.id)


@router.post("/api/accounts/add")
async def add_account_ep(req: AddAccountRequest) -> dict:
    raw = req.token_json or req.token or ""
    result = account_store.save_new_account(raw, alias=req.alias, switch_now=req.switch_now)
    acc_id = result.get("id")
    if isinstance(acc_id, str) and acc_id:
        account_tiers.remove_tier_cache_entry(acc_id)
        account_tier_refresh.schedule_tier_refresh([{"id": acc_id}], force=True)
        task = account_tier_refresh.tier_refresh_tasks.get(acc_id)
        if task and not task.done():
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=4.0)
            except Exception:
                pass
    return result


@router.delete("/api/accounts/{account_id}")
async def delete_account_ep(account_id: str) -> dict:
    return account_store.delete_stored_account(account_id)


@router.post("/api/accounts/{account_id}/verification")
async def account_verification_ep(account_id: str) -> dict:
    """Re-check one account now and return a fresh Google verification link (the links expire quickly)."""
    target_file = account_files.resolve_account_file(account_id)
    if not target_file or not target_file.exists():
        raise HTTPException(status_code=404, detail="账号不存在")
    stem = target_file.stem
    running = account_tier_refresh.tier_refresh_tasks.get(stem)
    if running and not running.done():
        try:
            await running
        except Exception:
            pass
    account_tier_refresh.tier_retry_at.pop(stem, None)
    tier = await account_tier_refresh.refresh_account_tier(stem)
    entry = account_tiers.load_tier_cache().get(stem)
    entry = entry if isinstance(entry, dict) else {}
    validation = entry.get("validation") if isinstance(entry.get("validation"), dict) else None
    checked = float(entry.get("checked_at") or 0.0)
    if tier is None and not validation and time.time() - checked > 60:
        raise HTTPException(status_code=502, detail="暂时无法连接 Google 检查账号状态，请稍后重试")
    account_email: str | None = None
    try:
        token_data = json.loads(target_file.read_text())
        account_email = account_files.get_token_account_info(token_data).get("email")
    except Exception:
        account_email = None
    raw_url = validation.get("url") if validation else None
    verification_url = account_tiers.wrap_google_verification_url_for_email(raw_url, account_email) if raw_url else None
    return {
        "ok": True,
        "id": stem,
        "subscription_tier": account_tiers.resolve_cached_tier(entry),
        "verification_required": bool(validation),
        "verification_blocked": bool(validation) and bool(entry.get("blocked")),
        "verification_url": verification_url,
        "verification_message": validation.get("message") if validation else None,
        "learn_more_url": validation.get("learn_more_url") if validation else None,
    }
