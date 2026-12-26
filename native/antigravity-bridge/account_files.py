"""The sign-in files of the Google accounts: reading, writing, comparing them and finding the active one."""
from __future__ import annotations

import base64
import hashlib
import json
import logging
import uuid
from pathlib import Path

import bridge_settings as settings

logger = logging.getLogger("antigravity-chat")


def atomic_write_json(path: Path, payload: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    tmp.write_text(payload)
    tmp.chmod(0o600)
    tmp.replace(path)


def unified_token_file(legacy_token_file: Path) -> Path:
    return legacy_token_file.with_name(f"{legacy_token_file.name}-unified")


def unified_session_flag_file(legacy_token_file: Path) -> Path:
    return legacy_token_file.with_name(f"{legacy_token_file.name}-unified-session")


def is_unified_token(data: object) -> bool:
    return isinstance(data, dict) and bool(data.get("unified"))


def locate_slot_token_file(legacy_token_file: Path) -> tuple[Path | None, bool]:
    """Locate the active OAuth token file matching agy's slottedTokenStorage precedence."""
    unified_file = unified_token_file(legacy_token_file)
    unified_flag = unified_session_flag_file(legacy_token_file)
    if unified_flag.exists() and unified_file.exists():
        return unified_file, True
    if legacy_token_file.exists():
        return legacy_token_file, False
    if unified_file.exists():
        return unified_file, True
    return None, False


def read_slot_token(legacy_token_file: Path) -> tuple[dict | None, Path | None]:
    token_file, is_unified = locate_slot_token_file(legacy_token_file)
    if not token_file:
        return None, None
    data = json.loads(token_file.read_text())
    if not isinstance(data, dict):
        return None, token_file
    if is_unified and not data.get("unified"):
        data = {**data, "unified": True}
    return data, token_file


def write_slot_token(legacy_token_file: Path, data: dict, raw_json: str | None = None) -> Path:
    unified = is_unified_token(data)
    unified_file = unified_token_file(legacy_token_file)
    unified_flag = unified_session_flag_file(legacy_token_file)
    payload = raw_json if raw_json is not None else (json.dumps(data, indent=2) + "\n")
    if unified:
        if unified_file.is_symlink():
            unified_file.unlink(missing_ok=True)
        atomic_write_json(unified_file, payload)
        unified_flag.parent.mkdir(parents=True, exist_ok=True)
        if unified_flag.is_symlink():
            unified_flag.unlink(missing_ok=True)
        if not unified_flag.exists():
            unified_flag.write_text("")
            unified_flag.chmod(0o600)
        legacy_token_file.unlink(missing_ok=True)
        return unified_file
    if legacy_token_file.is_symlink():
        legacy_token_file.unlink(missing_ok=True)
    atomic_write_json(legacy_token_file, payload)
    unified_flag.unlink(missing_ok=True)
    unified_file.unlink(missing_ok=True)
    return legacy_token_file


def _decode_id_token(id_token: str | None) -> dict:
    if not id_token or not isinstance(id_token, str):
        return {}
    try:
        parts = id_token.split(".")
        if len(parts) >= 2:
            payload = parts[1] + "=" * (-len(parts[1]) % 4)
            return json.loads(base64.urlsafe_b64decode(payload.encode("utf-8")).decode("utf-8"))
    except Exception as exc:
        logger.debug("Failed to decode id_token JWT: %s", exc)
    return {}


def get_token_account_info(token_data: dict) -> dict:
    id_token = token_data.get("id_token")
    claims = _decode_id_token(id_token) if id_token else {}
    email = token_data.get("id_token_email") or claims.get("email") or token_data.get("email") or "unknown"
    name = claims.get("name") or token_data.get("name") or email
    exp = claims.get("exp")
    return {
        "email": email,
        "name": name,
        "exp": exp,
        "auth_method": token_data.get("auth_method", "oauth"),
    }


def has_valid_token(data: object) -> bool:
    """Return True only when an OAuth credential payload carries a non-empty token."""
    if not isinstance(data, dict):
        return False
    token = data.get("token")
    if isinstance(token, str):
        return bool(token.strip())
    if isinstance(token, dict):
        return any(isinstance(v, str) and bool(v.strip()) for v in token.values())
    return False


def same_account(left: dict, right: dict) -> bool:
    """Match credentials across CLI refreshes without treating unknown as an identity."""
    if not has_valid_token(left) or not has_valid_token(right):
        return False
    left_token, right_token = left.get("token"), right.get("token")
    if isinstance(left_token, dict) and isinstance(right_token, dict):
        left_refresh = left_token.get("refresh_token")
        right_refresh = right_token.get("refresh_token")
        if left_refresh and right_refresh and left_refresh == right_refresh:
            return True
    if left_token and right_token and left_token == right_token:
        return True
    left_email = get_token_account_info(left)["email"]
    right_email = get_token_account_info(right)["email"]
    return left_email != "unknown" and right_email != "unknown" and left_email.casefold() == right_email.casefold()


def sync_active_account_to_storage() -> None:
    """Ensure the currently active OAuth token is saved in ACCOUNTS_DIR."""
    try:
        data, _ = read_slot_token(settings.ACTIVE_TOKEN_FILE)
        if not has_valid_token(data):
            return
        info = get_token_account_info(data)
        email = info.get("email")

        # Keep refreshed credentials while retaining saved names and ID claims.
        if settings.ACCOUNTS_DIR.exists():
            for f in settings.ACCOUNTS_DIR.glob("*.json"):
                try:
                    f_data = json.loads(f.read_text())
                    if same_account(data, f_data):
                        merged = {**f_data, **data}
                        if merged != f_data:
                            tmp = f.with_suffix(".tmp")
                            tmp.write_text(json.dumps(merged, indent=2) + "\n")
                            tmp.chmod(0o600)
                            tmp.replace(f)
                        return
                except Exception:
                    pass

        if not email or email == "unknown":
            email = "account_" + hashlib.sha256(json.dumps(data.get("token"), sort_keys=True).encode()).hexdigest()[:12]
        safe_name = "".join(c for c in email if c.isalnum() or c in ("@", ".", "_", "-"))
        account_file = settings.ACCOUNTS_DIR / f"{safe_name}.json"
        if not account_file.exists():
            account_file.write_text(json.dumps(data, indent=2) + "\n")
            account_file.chmod(0o600)
    except Exception as exc:
        logger.warning("Failed to auto-backup active account to %s: %s", settings.ACCOUNTS_DIR, exc)


def resolve_account_file(account_id: str) -> Path | None:
    if not account_id or not isinstance(account_id, str) or any(ch in account_id for ch in ("/", "\\", "\x00")) or ".." in account_id:
        return None
    if not settings.ACCOUNTS_DIR.exists():
        return None
    candidates = [settings.ACCOUNTS_DIR / f"{account_id}.json", settings.ACCOUNTS_DIR / account_id]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    for f in settings.ACCOUNTS_DIR.glob("*.json"):
        if f.stem == account_id or f.name == account_id:
            return f
        try:
            d = json.loads(f.read_text())
            if get_token_account_info(d).get("email") == account_id:
                return f
        except Exception:
            pass
    return None


def active_account_id() -> str | None:
    sync_active_account_to_storage()
    if not settings.ACCOUNTS_DIR.exists():
        return None
    try:
        active_data, _ = read_slot_token(settings.ACTIVE_TOKEN_FILE)
        if not has_valid_token(active_data):
            return None
    except Exception:
        return None
    for f in sorted(settings.ACCOUNTS_DIR.glob("*.json")):
        try:
            f_data = json.loads(f.read_text())
            if same_account(active_data, f_data):
                return f.stem
        except Exception:
            pass
    return None
