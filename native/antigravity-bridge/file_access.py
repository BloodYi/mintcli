"""Which folders and files the web page may reach, and the folder browser."""
from __future__ import annotations

import os
from pathlib import Path

from fastapi import HTTPException

import bridge_settings as settings

_SENSITIVE_DIR_SEGMENTS = frozenset({
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".docker",
    ".git",
    ".svn",
    ".hg",
})

_SENSITIVE_FILENAMES = frozenset({
    "auth.db",
    "auth.db-wal",
    "auth.db-shm",
    "antigravity-oauth-token",
    "antigravity-oauth-token-unified",
    "antigravity-oauth-token-unified-session",
    "oauth_creds.json",
    ".credentials.json",
    "credentials.json",
    ".agychat.env",
    ".env",
    ".env.local",
    ".env.production",
    ".env.development",
    ".npmrc",
    ".pypirc",
    ".netrc",
    ".git-credentials",
    ".bash_history",
    ".zsh_history",
    ".python_history",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "id_dsa",
})


def is_sensitive_path(resolved_path: str) -> bool:
    """Block credential stores, private keys, auth databases, and .env files."""
    p = Path(resolved_path)
    name_lower = p.name.lower()
    if name_lower in _SENSITIVE_FILENAMES or name_lower.endswith((".env", ".pem", ".key", ".p12", ".pfx")):
        return True
    parts_lower = [seg.lower() for seg in p.parts]
    if any(seg in _SENSITIVE_DIR_SEGMENTS for seg in parts_lower):
        return True
    normalized = resolved_path.replace("\\", "/").lower()
    if "/.gemini/antigravity-cli/accounts" in normalized or "/.codex/auth.json" in normalized:
        return True
    return False


def within_allowed(path: str | None) -> str | None:
    if not path or not path.strip():
        return None
    rp = os.path.realpath(os.path.expanduser(path.strip()))
    for root in settings.ALLOWED_ROOTS:
        if rp == root or rp.startswith(root + os.sep):
            return rp
    return None


def _is_project_dir(path: str) -> bool:
    return any(
        os.path.exists(os.path.join(path, m))
        for m in (".git", "CLAUDE.md", "AGENTS.md", "package.json", "pyproject.toml", "README.md")
    )


def browse_fs(path: str | None) -> dict:
    """List immediate subdirectories of a jailed path (or allowed roots if path is empty)."""
    if not path:
        entries = [
            {
                "name": os.path.basename(r) or r,
                "path": r,
                "is_project": _is_project_dir(r),
            }
            for r in settings.ALLOWED_ROOTS
            if os.path.isdir(r)
        ]
        return {"path": "", "parent": None, "up": None, "roots": settings.ALLOWED_ROOTS, "entries": entries}

    rp = within_allowed(path)
    if rp is None or not os.path.isdir(rp) or is_sensitive_path(rp):
        raise HTTPException(status_code=400, detail="Path outside allowed roots or not a directory")

    entries = []
    try:
        filenames = sorted(os.listdir(rp))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to list directory: {exc}")

    for name in filenames:
        if name.startswith("."):
            continue
        full = os.path.join(rp, name)
        if os.path.isdir(full):
            entries.append({"name": name, "path": full, "is_project": _is_project_dir(full)})

    parent = os.path.dirname(rp)
    up = parent if within_allowed(parent) is not None else ""
    return {"path": rp, "parent": up, "up": up, "roots": settings.ALLOWED_ROOTS, "entries": entries}
