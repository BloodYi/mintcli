"""Settings of the bridge, read once from the environment (and a local .env file).

Read them as `settings.NAME` when they are needed, so that a test can replace one.
"""
from __future__ import annotations

import os
from pathlib import Path


def _load_env() -> None:
    env_file = Path(__file__).parent / ".env"
    if env_file.exists():
        for line in env_file.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip("'\""))


_load_env()

PORT = int(os.getenv("PORT", "26903"))
AGY_BIN = os.getenv("AGY_BIN", "agy")
AGY_TIMEOUT = int(os.getenv("AGY_TIMEOUT", "1800"))  # seconds per turn
AGY_SANDBOX = os.getenv("AGY_SANDBOX", "0") not in ("0", "false", "")
AGY_OUTPUT_FORMAT = os.getenv("AGY_OUTPUT_FORMAT", "stream-json")
AGY_PERSIST_CONVERSATIONS = os.getenv("AGY_PERSIST_CONVERSATIONS", "true").lower() in ("1", "true", "yes")
AGY_DISABLE_MCP = os.getenv("AGY_DISABLE_MCP", "false").lower() in ("1", "true", "yes")
AGY_DISABLED_MCP_SERVERS = {
    name.strip().lower()
    for name in os.getenv("AGY_DISABLED_MCP_SERVERS", "").split(",")
    if name.strip()
}
CONVERSATIONS_FILE = Path(os.getenv("AGY_CONVERSATIONS_FILE", str(Path(__file__).parent / ".antigravity_conversations.json")))
MESSAGES_DIR = Path(os.getenv("AGY_MESSAGES_DIR", str(Path(__file__).parent / "data" / "messages")))
MESSAGES_DIR.mkdir(parents=True, exist_ok=True)

# Neutral working dir so agy does not pull in unrelated repo context.
SCRATCH = Path(os.getenv("AGY_SCRATCH", str(Path(__file__).parent / "scratch")))
SCRATCH.mkdir(parents=True, exist_ok=True)
UPLOADS = Path(os.getenv("AGY_UPLOADS", str(Path(__file__).parent / "uploads")))
UPLOADS.mkdir(parents=True, exist_ok=True)
STATIC = Path(__file__).parent / "static"

HOME = os.path.expanduser("~")
DEFAULT_ALLOWED_ROOTS = f"{HOME}"
_allowed_raw = os.getenv("AGY_ALLOWED_ROOTS", DEFAULT_ALLOWED_ROOTS)
ALLOWED_ROOTS = [
    os.path.realpath(os.path.expanduser(p.strip()))
    for p in _allowed_raw.split(os.pathsep)
    if p.strip()
]
if str(UPLOADS.resolve()) not in ALLOWED_ROOTS:
    ALLOWED_ROOTS.append(str(UPLOADS.resolve()))

ACCOUNTS_DIR = Path(os.getenv("AGY_ACCOUNTS_DIR", str(Path(HOME) / ".gemini" / "antigravity-cli" / "accounts")))
ACTIVE_TOKEN_FILE = Path(HOME) / ".gemini" / "antigravity-cli" / "antigravity-oauth-token"
try:
    ACCOUNTS_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
except Exception:
    pass

SSE_HEARTBEAT_SECONDS = 15
