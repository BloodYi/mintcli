"""The home folder each account's CLI runs in, and the environment it is started with."""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import uuid
from pathlib import Path

from fastapi import HTTPException

from egress import egress_environment
import account_files
import bridge_settings as settings

logger = logging.getLogger("antigravity-chat")

active_account_turns: dict[str, int] = {}

_SHARED_AGY_CLI_DIRS = (
    "conversations",
    "brain",
    "annotations",
    "implicit",
    "presence",
    "bin",
    "builtin",
    "cache",
    "mcp",
)
_SHARED_AGY_CLI_FILES = ("installation_id",)


def _credits_settings_file() -> Path:
    return Path(
        os.getenv(
            "AGY_CREDITS_SETTINGS_FILE",
            str(settings.ACCOUNTS_DIR / ".credits_settings.json"),
        )
    )


def load_credits_settings() -> dict[str, dict[str, bool]]:
    path = _credits_settings_file()
    if not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return {}
        out: dict[str, dict[str, bool]] = {}
        for k, v in raw.items():
            if isinstance(k, str) and isinstance(v, dict) and isinstance(v.get("useG1Credits"), bool):
                out[k] = {"useG1Credits": v["useG1Credits"]}
        return out
    except Exception:
        return {}


def save_credits_settings(data: dict[str, dict[str, bool]]) -> None:
    path = _credits_settings_file()
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    account_files.atomic_write_json(path, json.dumps(data, indent=2, ensure_ascii=False) + "\n")


def _read_settings_json_dict(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def get_account_use_g1_credits(account_id: str | None) -> bool:
    """Return whether `useG1Credits` (Google One AI Credits overages) is enabled for an account."""
    canonical = ""
    if account_id:
        target_file = account_files.resolve_account_file(account_id)
        canonical = target_file.stem if target_file else account_id
    if canonical:
        override = load_credits_settings().get(canonical)
        if override is not None and isinstance(override.get("useG1Credits"), bool):
            return override["useG1Credits"]
    source_settings = Path(settings.HOME).expanduser().resolve() / ".gemini" / "antigravity-cli" / "settings.json"
    base = _read_settings_json_dict(source_settings)
    return bool(base.get("useG1Credits") is True)


def _sync_account_settings_json(source_cli_dir: Path, account_cli_dir: Path, canonical_id: str) -> None:
    src = source_cli_dir / "settings.json"
    dst = account_cli_dir / "settings.json"
    override = load_credits_settings().get(canonical_id)
    if override is None:
        if src.exists():
            ensure_symlink(dst, src)
        return
    base = _read_settings_json_dict(src)
    merged = {**base, "useG1Credits": bool(override["useG1Credits"])}
    if dst.is_symlink():
        dst.unlink(missing_ok=True)
    account_files.atomic_write_json(dst, json.dumps(merged, indent=2, ensure_ascii=False) + "\n")


def set_account_use_g1_credits(account_id: str, enabled: bool) -> dict[str, object]:
    """Persist per-account `useG1Credits` and materialize it into the account's isolated `settings.json`."""
    target_file = account_files.resolve_account_file(account_id)
    if not target_file or not target_file.exists():
        raise HTTPException(status_code=404, detail=f"账号 '{account_id}' 不存在")
    canonical_id = target_file.stem
    all_settings = load_credits_settings()
    all_settings[canonical_id] = {"useG1Credits": bool(enabled)}
    save_credits_settings(all_settings)
    prepare_account_home(canonical_id)
    return {"account_id": canonical_id, "use_g1_credits": bool(enabled)}


def ensure_symlink(link_path: Path, target_path: Path) -> None:
    link_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        if link_path.is_symlink() and link_path.resolve() == target_path.resolve():
            return
    except OSError:
        pass
    if link_path.exists() and not link_path.is_symlink():
        return
    tmp_link = link_path.with_name(f".{link_path.name}.{uuid.uuid4().hex}.tmp")
    try:
        tmp_link.symlink_to(target_path)
        os.replace(tmp_link, link_path)
    finally:
        if tmp_link.is_symlink() or tmp_link.exists():
            try:
                tmp_link.unlink()
            except OSError:
                pass


def _write_mcp_config(source_home: Path, runtime_home: Path) -> None:
    runtime_config = runtime_home / ".gemini" / "config"
    if not settings.AGY_DISABLE_MCP and not settings.AGY_DISABLED_MCP_SERVERS:
        source_config_dir = source_home / ".gemini" / "config"
        if source_config_dir.exists():
            ensure_symlink(runtime_config, source_config_dir)
        return
    if runtime_config.is_symlink():
        runtime_config.unlink(missing_ok=True)
    runtime_config.mkdir(parents=True, exist_ok=True)
    mcp_config = {"mcpServers": {}}
    if not settings.AGY_DISABLE_MCP:
        source_config = source_home / ".gemini" / "config" / "mcp_config.json"
        try:
            source_data = json.loads(source_config.read_text())
            servers = source_data.get("mcpServers", {})
            if isinstance(servers, dict):
                mcp_config = {
                    **source_data,
                    "mcpServers": {
                        name: config
                        for name, config in servers.items()
                        if name.lower() not in settings.AGY_DISABLED_MCP_SERVERS
                    },
                }
        except (OSError, json.JSONDecodeError) as exc:
            logger.warning("Failed to filter agy MCP config %s: %s", source_config, exc)
    tmp_mcp = runtime_config / f"mcp_config.{uuid.uuid4().hex}.tmp"
    tmp_mcp.write_text(json.dumps(mcp_config, indent=2) + "\n")
    tmp_mcp.replace(runtime_config / "mcp_config.json")


def _account_homes_root() -> Path:
    return Path(os.getenv("AGY_ACCOUNT_HOMES_DIR", str(settings.SCRATCH / ".agy-account-homes"))).expanduser().resolve()


def _account_home_dir(account_id: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9._@-]", "_", account_id)[:48] or "account"
    digest = hashlib.sha256(account_id.encode("utf-8")).hexdigest()[:10]
    return _account_homes_root() / f"{safe}-{digest}"


def sync_account_home_token_to_storage(account_id: str) -> None:
    """Persist any refreshed OAuth token from an isolated account home back to storage."""
    target_file = account_files.resolve_account_file(account_id)
    if not target_file or not target_file.exists():
        return
    account_token = _account_home_dir(target_file.stem) / ".gemini" / "antigravity-cli" / "antigravity-oauth-token"
    try:
        home_data, home_token_file = account_files.read_slot_token(account_token)
        if not home_token_file or home_token_file.is_symlink() or not account_files.has_valid_token(home_data):
            return
        stored_data = json.loads(target_file.read_text())
        if account_files.is_unified_token(stored_data) and not home_data.get("unified"):
            home_data = {**home_data, "unified": True}
        if not account_files.same_account(home_data, stored_data):
            return
        merged = {**stored_data, **home_data}
        if merged != stored_data:
            account_files.atomic_write_json(target_file, json.dumps(merged, indent=2) + "\n")
        try:
            active_data, _ = account_files.read_slot_token(settings.ACTIVE_TOKEN_FILE)
            if active_data and account_files.same_account(active_data, merged):
                active_merged = {**active_data, **merged}
                if active_merged != active_data:
                    account_files.write_slot_token(settings.ACTIVE_TOKEN_FILE, active_merged)
        except Exception:
            pass
    except Exception as exc:
        logger.warning("Failed to sync isolated account token for %s: %s", account_id, exc)


def prepare_account_home(account_id: str) -> Path:
    """Prepare an isolated HOME for one agy account while sharing conversation transcripts."""
    target_file = account_files.resolve_account_file(account_id)
    if not target_file or not target_file.exists():
        raise HTTPException(status_code=404, detail=f"账号 '{account_id}' 不存在")
    content = target_file.read_text()
    target_data = json.loads(content)
    if not account_files.has_valid_token(target_data):
        raise HTTPException(status_code=400, detail=f"账号 '{account_id}' 凭证无效")

    canonical_id = target_file.stem
    account_home = _account_home_dir(canonical_id)
    account_cli_dir = account_home / ".gemini" / "antigravity-cli"
    account_home.mkdir(parents=True, exist_ok=True, mode=0o700)
    account_cli_dir.mkdir(parents=True, exist_ok=True, mode=0o700)

    source_home = Path(settings.HOME).expanduser().resolve()
    source_cli_dir = source_home / ".gemini" / "antigravity-cli"
    if source_cli_dir.exists():
        for name in _SHARED_AGY_CLI_DIRS:
            src = source_cli_dir / name
            if name in ("conversations", "brain", "annotations", "implicit", "presence"):
                src.mkdir(parents=True, exist_ok=True)
            if src.exists():
                ensure_symlink(account_cli_dir / name, src)
        for name in _SHARED_AGY_CLI_FILES:
            src = source_cli_dir / name
            if src.exists():
                ensure_symlink(account_cli_dir / name, src)
    _sync_account_settings_json(source_cli_dir, account_cli_dir, canonical_id)

    _write_mcp_config(source_home, account_home)

    account_token = account_cli_dir / "antigravity-oauth-token"
    target_is_unified = account_files.is_unified_token(target_data)
    target_slot_file = account_files.unified_token_file(account_token) if target_is_unified else account_token
    slot_flag_file = account_files.unified_session_flag_file(account_token)
    slot_layout_matches = (
        slot_flag_file.exists() if target_is_unified else not slot_flag_file.exists()
    )
    if target_slot_file.is_symlink():
        target_slot_file.unlink(missing_ok=True)

    needs_write = True
    if slot_layout_matches and target_slot_file.exists():
        try:
            existing_data = json.loads(target_slot_file.read_text())
            if account_files.same_account(existing_data, target_data):
                if active_account_turns.get(canonical_id, 0) > 0:
                    needs_write = False
                elif target_slot_file.stat().st_mtime_ns > target_file.stat().st_mtime_ns:
                    needs_write = False
                    sync_account_home_token_to_storage(canonical_id)
        except Exception:
            needs_write = True
    if needs_write:
        account_files.write_slot_token(account_token, target_data, content)

    return account_home


def agy_environment(account_id: str | None = None) -> dict[str, str]:
    """Run chat turns with per-account credential isolation and optional MCP filtering."""
    env = egress_environment(os.environ.copy())

    effective_account = account_id
    if not effective_account and account_files.locate_slot_token_file(settings.ACTIVE_TOKEN_FILE)[0] is not None:
        effective_account = account_files.active_account_id()
    if effective_account:
        try:
            account_home = prepare_account_home(effective_account)
            env["HOME"] = str(account_home)
            return env
        except HTTPException:
            if account_id:
                raise
        except Exception as exc:
            logger.warning("Failed to prepare isolated agy home for %s: %s", effective_account, exc)
            if account_id:
                raise

    if not settings.AGY_DISABLE_MCP and not settings.AGY_DISABLED_MCP_SERVERS:
        return env

    source_home = Path(os.path.expanduser("~")).resolve()
    source_legacy_token = source_home / ".gemini" / "antigravity-cli" / "antigravity-oauth-token"
    token_source, source_is_unified = account_files.locate_slot_token_file(source_legacy_token)
    if not token_source:
        logger.warning("AGY_DISABLE_MCP is enabled but no agy OAuth token was found; using the current HOME")
        return env

    runtime_home = Path(os.getenv("AGY_RUNTIME_HOME", str(settings.SCRATCH / ".agy-home"))).expanduser().resolve()
    if runtime_home == source_home:
        logger.warning("AGY_RUNTIME_HOME points at HOME; MCP isolation is disabled")
        return env

    _write_mcp_config(source_home, runtime_home)

    # Reuse the user's token without copying credentials into the runtime directory.
    runtime_legacy_token = runtime_home / ".gemini" / "antigravity-cli" / "antigravity-oauth-token"
    runtime_unified_token = account_files.unified_token_file(runtime_legacy_token)
    runtime_unified_flag = account_files.unified_session_flag_file(runtime_legacy_token)
    if source_is_unified:
        ensure_symlink(runtime_unified_token, token_source)
        source_flag = account_files.unified_session_flag_file(source_legacy_token)
        if source_flag.exists():
            ensure_symlink(runtime_unified_flag, source_flag)
        else:
            runtime_unified_flag.parent.mkdir(parents=True, exist_ok=True)
            runtime_unified_flag.write_text("")
            runtime_unified_flag.chmod(0o600)
        runtime_legacy_token.unlink(missing_ok=True)
    else:
        ensure_symlink(runtime_legacy_token, token_source)
        runtime_unified_flag.unlink(missing_ok=True)
        runtime_unified_token.unlink(missing_ok=True)

    source_installation_id = source_home / ".gemini" / "antigravity-cli" / "installation_id"
    if source_installation_id.exists():
        runtime_installation_id = runtime_home / ".gemini" / "antigravity-cli" / "installation_id"
        ensure_symlink(runtime_installation_id, source_installation_id)

    env["HOME"] = str(runtime_home)
    return env
