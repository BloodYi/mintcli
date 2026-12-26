"""Routes that translate the thinking text and hold the settings for it."""
from __future__ import annotations

import time
from pathlib import Path

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from think_translate_engine import (
    TranslateCallError,
    clear_translate_cooldowns,
    get_translate_cooldown_reason,
    list_active_translate_cooldowns,
    load_think_translate_config,
    save_think_translate_config,
    translate_thinking_text,
)
import account_files
import account_quota
import account_store
import agy_homes
import bridge_settings as settings
import translate_accounts

router = APIRouter()


class ThinkTranslateConfigRequest(BaseModel):
    account_id: str | None = None
    model: str | None = None
    target_lang: str | None = None


class ThinkTranslateRequest(BaseModel):
    text: str
    target_lang: str | None = None
    account_id: str | None = None
    model: str | None = None


def _think_translate_config_path() -> Path:
    return settings.MESSAGES_DIR.parent / "think_translate_config.json"


def _strip_agy_account_prefix(account_id: str | None) -> str:
    cleaned = (account_id or "").strip()
    if cleaned.startswith("agy:"):
        return cleaned[4:].strip()
    return cleaned


TRANSLATE_QUOTA_POST_CALL_REFRESH_SECONDS = 60.0


@router.get("/api/think-translate/config")
async def api_think_translate_config(account_id: str | None = None, lite: bool = False) -> dict:
    cfg = load_think_translate_config(_think_translate_config_path())
    cooldowns = list_active_translate_cooldowns()
    raw_accounts = account_store.list_stored_accounts()
    seen_cd_accounts = {str(item.get("account_id") or "").strip() for item in cooldowns if not item.get("model")}
    for bypass in translate_accounts.list_translate_quota_bypass_entries(
        raw_accounts,
        _strip_agy_account_prefix(cfg.get("account_id")),
        str(cfg.get("model") or ""),
    ):
        if bypass["account_id"] not in seen_cd_accounts:
            cooldowns.append(bypass)
            seen_cd_accounts.add(bypass["account_id"])
    if lite:
        return {
            **cfg,
            "accounts": [],
            "models": [],
            "cooldowns": cooldowns,
        }
    accounts = [
        {
            **acc,
            "platform": "agy",
            "label": f"agy:{acc.get('email') or acc.get('name') or acc.get('id')}",
        }
        for acc in raw_accounts
    ]
    target_account = _strip_agy_account_prefix(account_id if account_id is not None else cfg.get("account_id"))
    try:
        model_list = await account_store.fetch_account_models(target_account or None)
    except Exception:
        model_list = []
    return {
        **cfg,
        "accounts": accounts,
        "models": model_list,
        "cooldowns": cooldowns,
    }


@router.post("/api/think-translate/config")
async def api_think_translate_save_config(req: ThinkTranslateConfigRequest) -> dict:
    clean_acc = _strip_agy_account_prefix(req.account_id) if req.account_id is not None else None
    if clean_acc and clean_acc != translate_accounts.AUTO_FREE_FREEPRO_ACCOUNT_ID:
        if account_files.resolve_account_file(clean_acc) is None:
            raise HTTPException(status_code=404, detail="所选翻译账号不存在，请刷新账号列表后重试。")
    cfg = save_think_translate_config(
        _think_translate_config_path(),
        account_id=clean_acc if req.account_id is not None else None,
        model=req.model,
        target_lang=req.target_lang,
    )
    clear_translate_cooldowns(None if clean_acc == translate_accounts.AUTO_FREE_FREEPRO_ACCOUNT_ID else clean_acc)
    return {"ok": True, **cfg}


@router.post("/api/think-translate/translate")
async def api_think_translate(req: ThinkTranslateRequest) -> dict:
    cfg = load_think_translate_config(_think_translate_config_path())
    selected_account = _strip_agy_account_prefix(
        req.account_id if req.account_id is not None else cfg.get("account_id")
    )
    selected_model = (req.model if req.model is not None else cfg.get("model") or "").strip()
    target_lang = (req.target_lang if req.target_lang is not None else cfg.get("target_lang") or "zh-CN").strip() or "zh-CN"

    stored_accounts = account_store.list_stored_accounts()
    acc_email_map = {
        str(a.get("id") or "").strip(): str(a.get("email") or a.get("name") or a.get("id") or "").strip()
        for a in stored_accounts
    }
    is_auto_free_pool = selected_account == translate_accounts.AUTO_FREE_FREEPRO_ACCOUNT_ID

    if not is_auto_free_pool and selected_account and account_files.resolve_account_file(selected_account) is None and not stored_accounts:
        raise HTTPException(status_code=404, detail="配置的翻译账号不存在，请重新选择翻译账号。")

    pool_accounts = translate_accounts.select_free_freepro_translate_accounts(stored_accounts) if is_auto_free_pool else []
    if is_auto_free_pool and not pool_accounts:
        raise HTTPException(
            status_code=400,
            detail="当前没有可用的免费或 FreePro 翻译账号，请先导入对应账号或刷新账号订阅等级。",
        )

    quota_probe_ids = (
        [str(a.get("id") or "").strip() for a in pool_accounts if str(a.get("id") or "").strip()]
        if is_auto_free_pool
        else [str(a.get("id") or "").strip() for a in stored_accounts if str(a.get("id") or "").strip()]
    )
    quota_statuses = await translate_accounts.refresh_translate_quotas_for_accounts(
        quota_probe_ids,
        selected_model,
        sync_missing=is_auto_free_pool,
    )

    skipped_account_reasons: dict[str, str] = {}
    if is_auto_free_pool:
        for acc in pool_accounts:
            aid = str(acc.get("id") or "").strip()
            q_info = quota_statuses.get(aid)
            if q_info and q_info.get("exhausted"):
                skipped_account_reasons[aid] = str(q_info.get("reason") or "5小时或周额度已用尽（0%）")
    else:
        active_id = next((str(a.get("id") or "").strip() for a in stored_accounts if a.get("active")), "")
        primary_acc = selected_account or active_id
        q_primary = quota_statuses.get(primary_acc) if primary_acc else None
        if primary_acc and q_primary and q_primary.get("exhausted"):
            skipped_account_reasons[primary_acc] = str(q_primary.get("reason") or "5小时或周额度已用尽（0%）")

    candidates = translate_accounts.build_agy_translate_candidates(
        selected_account,
        selected_model,
        stored_accounts,
        quota_statuses=quota_statuses,
    )
    if is_auto_free_pool:
        if not candidates:
            summary_parts = [
                f"{acc_email_map.get(aid, aid)}（{reason}）"
                for aid, reason in skipped_account_reasons.items()
            ]
            detail_msg = (
                f"免费 / FreePro 翻译账号池额度均已耗尽：{'；'.join(summary_parts)}"
                if summary_parts
                else "免费 / FreePro 翻译账号池当前均已额度受限或不可用，请稍后重试或切换其他翻译账号。"
            )
            raise HTTPException(status_code=502, detail=detail_msg)
    elif not candidates:
        if skipped_account_reasons:
            summary_parts = [
                f"{acc_email_map.get(aid, aid)}（{reason}）"
                for aid, reason in skipped_account_reasons.items()
            ]
            raise HTTPException(
                status_code=502,
                detail=f"所有候选翻译账号的 5 小时或周额度均已耗尽：{'；'.join(summary_parts)}",
            )
        candidates = [("", selected_model if selected_model != "default" else "", False)]

    first_failure_reason: str | None = None
    last_error_message: str | None = None
    per_account_errors: dict[str, str] = dict(skipped_account_reasons)
    failed_accounts_wide: set[str] = set()
    exec_attempts = 0
    if is_auto_free_pool:
        distinct_pool_accounts = {acc_id for acc_id, _, _ in candidates if acc_id}
        max_exec_attempts = max(3, min(len(distinct_pool_accounts) * 2, 10))
    else:
        max_exec_attempts = 3

    if skipped_account_reasons:
        first_skipped_id, first_skipped_reason = next(iter(skipped_account_reasons.items()))
        first_failure_reason = f"{acc_email_map.get(first_skipped_id, first_skipped_id)} {first_skipped_reason}"
    elif not is_auto_free_pool and selected_account and account_files.resolve_account_file(selected_account) is None:
        first_failure_reason = f"原配置账号 {selected_account} 已不存在"

    for cand_acc, cand_model, is_fallback in candidates:
        if cand_acc and cand_acc in failed_accounts_wide:
            continue
        if cand_acc:
            cand_q = quota_statuses.get(cand_acc)
            if cand_q is None:
                cand_q = account_quota.inspect_translate_account_quota(
                    cand_acc,
                    cand_model,
                    account_quota.get_cached_account_quota_entry(cand_acc),
                )
            elif account_quota.translate_quota_group_for_model(cand_model) != account_quota.translate_quota_group_for_model(selected_model):
                cand_q = account_quota.inspect_translate_account_quota(
                    cand_acc,
                    cand_model,
                    account_quota.get_cached_account_quota_entry(cand_acc),
                )
            if cand_q and cand_q.get("exhausted"):
                q_msg = str(cand_q.get("reason") or "5小时或周额度已用尽（0%）")
                per_account_errors[cand_acc] = q_msg
                if first_failure_reason is None:
                    first_failure_reason = f"{acc_email_map.get(cand_acc, cand_acc)} {q_msg}"
                last_error_message = q_msg
                failed_accounts_wide.add(cand_acc)
                continue
        cooldown_msg = get_translate_cooldown_reason(cand_acc, cand_model) if cand_acc else None
        if cooldown_msg:
            if cand_acc:
                per_account_errors[cand_acc] = cooldown_msg
            if first_failure_reason is None:
                first_failure_reason = cooldown_msg
            last_error_message = cooldown_msg
            continue
        if exec_attempts >= max_exec_attempts:
            break

        exec_attempts += 1
        try:
            run_env = agy_homes.agy_environment(account_id=cand_acc) if cand_acc else agy_homes.agy_environment()
        except Exception as exc:
            msg = f"准备翻译账号环境失败：{exc}"
            if cand_acc:
                per_account_errors[cand_acc] = msg
            if first_failure_reason is None:
                first_failure_reason = msg
            last_error_message = msg
            if cand_acc:
                failed_accounts_wide.add(cand_acc)
            continue

        try:
            result = await translate_thinking_text(
                text=req.text,
                target_lang=target_lang,
                account_id=cand_acc,
                model=cand_model,
                agy_bin=settings.AGY_BIN,
                run_env=run_env,
                scratch_dir=settings.SCRATCH,
            )
            if cand_acc:
                q_after = quota_statuses.get(cand_acc)
                measured_at = q_after.get("measured_at") if isinstance(q_after, dict) else None
                if measured_at is None or (time.time() - float(measured_at)) >= TRANSLATE_QUOTA_POST_CALL_REFRESH_SECONDS:
                    translate_accounts.schedule_translate_quota_refresh(cand_acc, force=True)
            used_fallback = bool(is_fallback or first_failure_reason)
            return {
                **result,
                "account_id": cand_acc,
                "account_email": acc_email_map.get(cand_acc, cand_acc),
                "requested_account_id": selected_account,
                "requested_model": selected_model,
                "fallback_used": used_fallback,
                "fallback_reason": first_failure_reason if used_fallback else None,
            }
        except TranslateCallError as exc:
            msg = str(exc)
            if cand_acc:
                per_account_errors[cand_acc] = msg
            if first_failure_reason is None:
                first_failure_reason = msg
            last_error_message = msg
            if exc.category == "quota_exhausted" and cand_acc:
                translate_accounts.schedule_translate_quota_refresh(cand_acc, force=True)
            if exc.account_wide and cand_acc:
                failed_accounts_wide.add(cand_acc)
            elif exc.category not in {"quota_exhausted", "auth_error", "model_unavailable", "timeout", "empty_output"}:
                break
        except RuntimeError as exc:
            msg = str(exc)
            if cand_acc:
                per_account_errors[cand_acc] = msg
            if first_failure_reason is None:
                first_failure_reason = msg
            last_error_message = msg
        finally:
            if cand_acc:
                agy_homes.sync_account_home_token_to_storage(cand_acc)

    if is_auto_free_pool:
        if per_account_errors:
            summary_parts = [
                f"{acc_email_map.get(aid, aid)}（{reason}）"
                for aid, reason in per_account_errors.items()
            ]
            detail_msg = f"免费 / FreePro 翻译账号池当前均不可用：{'；'.join(summary_parts)}"
        else:
            detail_msg = (
                f"免费 / FreePro 翻译账号池当前均不可用：{last_error_message or first_failure_reason}"
                if (last_error_message or first_failure_reason)
                else "免费 / FreePro 翻译账号池当前均已额度受限或不可用，请稍后重试或切换其他翻译账号。"
            )
    else:
        detail_msg = last_error_message or first_failure_reason or "思考翻译失败，请检查可用账号额度与模型状态。"
    raise HTTPException(status_code=502, detail=detail_msg) from None
