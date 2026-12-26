"""The subscription tier of each account, kept on disk, and what Google says about a blocked account."""
from __future__ import annotations

import json
import logging
import threading
import urllib.parse
from pathlib import Path
from typing import Any

import bridge_settings as settings

logger = logging.getLogger("antigravity-chat")

ACCOUNT_TIER_CACHE_VERSION = 3
_tier_cache_lock = threading.Lock()


def _tiers_cache_file() -> Path:
    return settings.ACCOUNTS_DIR.parent / "account_tiers.json"


def load_tier_cache() -> dict[str, dict]:
    cache_file = _tiers_cache_file()
    with _tier_cache_lock:
        if not cache_file.exists():
            return {}
        try:
            data = json.loads(cache_file.read_text())
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}


def save_tier_cache_entry(account_id: str, entry: dict) -> None:
    cache_file = _tiers_cache_file()
    with _tier_cache_lock:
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
            tmp.write_text(json.dumps(cache, indent=2) + "\n")
            tmp.chmod(0o600)
            tmp.replace(cache_file)
        except Exception as exc:
            logger.warning("Failed to save account tier cache: %s", exc)


def remove_tier_cache_entry(account_id: str) -> None:
    cache_file = _tiers_cache_file()
    with _tier_cache_lock:
        if not cache_file.exists():
            return
        try:
            cache = json.loads(cache_file.read_text())
            if isinstance(cache, dict) and account_id in cache:
                cache.pop(account_id, None)
                tmp = cache_file.with_suffix(".tmp")
                tmp.write_text(json.dumps(cache, indent=2) + "\n")
                tmp.chmod(0o600)
                tmp.replace(cache_file)
        except Exception:
            pass


def classify_antigravity_tier(load_code_assist: dict, available_models: dict | None = None) -> str | None:
    """Map Google Cloud Code Assist loadCodeAssist + fetchAvailableModels to official Antigravity tier labels."""
    if not isinstance(load_code_assist, dict):
        return None
    paid_tier = load_code_assist.get("paidTier")
    if isinstance(paid_tier, dict):
        paid_id = str(paid_tier.get("id") or "").strip().lower().replace("_", "-")
        paid_name = str(paid_tier.get("name") or "").strip()
        if paid_id:
            if paid_id == "g1-ultra-lite-tier" or ("ultra" in paid_id and ("lite" in paid_id or "5x" in paid_id)):
                return "Ultra 5x"
            if paid_id == "ws-ai-ultra-business-tier":
                return "Ultra Business"
            if paid_id == "gcp-ge-ultra-tier":
                return "Ultra Enterprise"
            if paid_id == "g1-ultra-tier" or "ultra" in paid_id:
                return "Ultra 20x"
            if paid_id == "g1-pro-tier" or "pro" in paid_id:
                models = available_models.get("models") if isinstance(available_models, dict) else None
                if isinstance(models, dict) and models:
                    model_ids = [str(k).lower() for k in models.keys()]
                    has_paid_models = any(
                        m.startswith(("claude-opus-5", "claude-sonnet-5", "gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"))
                        for m in model_ids
                    )
                    return "PaidPro" if has_paid_models else "FreePro"
                return "Pro"
            if paid_id == "g1-plus-tier" or "plus" in paid_id:
                return "Plus"
            return paid_name or paid_id

    current_tier = load_code_assist.get("currentTier")
    if isinstance(current_tier, dict):
        cur_id = str(current_tier.get("id") or "").strip().lower().replace("_", "-")
        cur_name = str(current_tier.get("name") or "").strip()
        if cur_id in ("free-tier", "free"):
            return "Free"
        if cur_id in ("standard-tier", "cs-standard-tier", "gcp-ge-standard-tier"):
            return "Standard"
        if cur_id == "legacy-tier":
            return "Legacy"
        if cur_id == "gcp-ge-edu-pro-tier":
            return "Edu Pro"
        if cur_id == "gcp-ge-edu-tier":
            return "Edu"
        if "enterprise" in cur_id or cur_id == "gcp-ge-plus-tier":
            return "Enterprise"
        if "business" in cur_id:
            return "Business"
        if cur_id == "gdp-premium-tier":
            return "GDP Premium"
        if cur_name and cur_name.lower() != "antigravity":
            return cur_name
        if cur_id:
            return cur_id
    return None


def resolve_cached_tier(cached_tier: Any) -> str | None:
    if not isinstance(cached_tier, dict):
        return None
    tier = cached_tier.get("tier")
    if not isinstance(tier, str) or not tier:
        return None
    if tier == "Ultra":
        paid_id = str(cached_tier.get("paid_tier_id") or "").strip().lower().replace("_", "-")
        if paid_id == "g1-ultra-lite-tier" or ("ultra" in paid_id and ("lite" in paid_id or "5x" in paid_id)):
            return "Ultra 5x"
        if paid_id == "g1-ultra-tier":
            return "Ultra 20x"
    return tier


GOOGLE_AGE_VERIFICATION_URL = "https://myaccount.google.com/age-verification"


def wrap_google_verification_url_for_email(url: str | None, email: str | None) -> str:
    """Wrap non-signin Google verification URLs with AccountChooser so the browser targets the right account."""
    clean_url = (url or "").strip()
    if not clean_url.startswith("https://"):
        return ""
    clean_email = (email or "").strip()
    if not clean_email or "@" not in clean_email or clean_email.lower() == "unknown":
        return clean_url
    try:
        parsed = urllib.parse.urlsplit(clean_url)
    except Exception:
        return clean_url
    host = (parsed.hostname or "").lower()
    if not (host == "google.com" or host.endswith(".google.com")):
        return clean_url
    if host == "accounts.google.com":
        # Preserve signed signin/continue links (e.g. ?plt=...) verbatim; only fill Email on AccountChooser if missing.
        if parsed.path.rstrip("/") == "/AccountChooser":
            qs = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
            if not any(k.lower() == "email" for k, _ in qs):
                qs.insert(0, ("Email", clean_email))
                return urllib.parse.urlunsplit((
                    parsed.scheme,
                    parsed.netloc,
                    parsed.path,
                    urllib.parse.urlencode(qs),
                    parsed.fragment,
                ))
        return clean_url
    query = urllib.parse.urlencode({"Email": clean_email, "continue": clean_url})
    return f"https://accounts.google.com/AccountChooser?{query}"


def extract_account_validation(load_code_assist: Any) -> dict | None:
    """Extract account verification or eligibility blocks from Google loadCodeAssist ineligibleTiers."""
    if not isinstance(load_code_assist, dict):
        return None
    ineligible = [item for item in (load_code_assist.get("ineligibleTiers") or []) if isinstance(item, dict)]
    for item in ineligible:
        if item.get("reasonCode") != "VALIDATION_REQUIRED":
            continue
        url = str(item.get("validationUrl") or "").strip()
        if not url.startswith("https://"):
            url = ""
        learn_more = str(item.get("validationLearnMoreUrl") or "").strip()
        return {
            "reason_code": "VALIDATION_REQUIRED",
            "url": url,
            "message": str(item.get("validationErrorMessage") or item.get("reasonMessage") or "Verify your account to continue.").strip(),
            "learn_more_url": learn_more if learn_more.startswith("https://") else "",
        }

    # If Google grants neither paidTier nor currentTier, surface other eligibility blocks (e.g. RESTRICTED_AGE)
    # so the account is marked blocked/verification-required instead of silently keeping stale tier cache.
    if classify_antigravity_tier(load_code_assist) is None:
        for item in ineligible:
            reason_code = str(item.get("reasonCode") or "").strip().upper()
            if not reason_code:
                continue
            url = str(item.get("validationUrl") or "").strip()
            if not url.startswith("https://"):
                url = GOOGLE_AGE_VERIFICATION_URL if reason_code == "RESTRICTED_AGE" else ""
            learn_more = str(item.get("validationLearnMoreUrl") or item.get("learnMoreUrl") or "").strip()
            default_msg = (
                "该 Google 账号触发了 18+ 年龄限制（RESTRICTED_AGE），请先完成 Google 年龄验证后再重新检查。"
                if reason_code == "RESTRICTED_AGE"
                else f"账号当前不具备 Antigravity 访问资格（{reason_code}）。"
            )
            return {
                "reason_code": reason_code,
                "url": url,
                "message": str(item.get("validationErrorMessage") or item.get("reasonMessage") or default_msg).strip(),
                "learn_more_url": learn_more if learn_more.startswith("https://") else "",
            }
    return None
