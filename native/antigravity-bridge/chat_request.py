"""The body of a chat request."""
from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field, SecretStr, StrictBool


class Message(BaseModel):
    role: str
    content: str = ""
    attachments: list[dict] | None = None


class ApiConnection(BaseModel):
    """Server-resolved credentials held only by this turn's in-memory stream closure."""
    base_url: str = Field(min_length=1, max_length=1000)
    api_key: SecretStr
    proxy_port: int = Field(default=0, ge=0, le=65535)
    chat_compat: bool = False


class ChatRequest(BaseModel):
    messages: list[Message]
    model: str | None = None
    system: str | None = None
    cwd: str | None = None
    conversation_id: str | None = None
    continue_conversation: bool | None = None
    user_id: str | None = "default"
    thinking: bool | None = None
    turn_id: str | None = None
    message_snapshot: list[dict] | None = None
    model_label: str | None = None
    history_revision: str | None = None
    stream: StrictBool = False
    stream_options: dict[str, Any] | None = None
    api_connection: ApiConnection | None = None
    use_claude_agy: StrictBool = False
    use_armor: StrictBool = False
    use_transam: StrictBool = False
    use_agy_fast: StrictBool = False
    account_id: str | None = None
    extra_mcp_servers: dict[str, Any] | None = None


def merge_extra_mcp_servers(
    agy_fast_cfg: dict[str, Any] | None,
    agy_fast_meta: dict[str, Any] | None,
    extra_mcp_servers: dict[str, Any] | None,
) -> tuple[list[dict[str, Any]] | None, dict[str, Any] | None, list[str] | None]:
    acp_list: list[dict[str, Any]] = []
    if agy_fast_cfg and agy_fast_meta and isinstance(agy_fast_cfg.get("acp_mcp_servers"), list):
        acp_list.extend(agy_fast_cfg["acp_mcp_servers"])
    if isinstance(extra_mcp_servers, dict) and isinstance(extra_mcp_servers.get("acp"), list):
        acp_list.extend(item for item in extra_mcp_servers["acp"] if isinstance(item, dict))

    claude_map: dict[str, Any] = {}
    if agy_fast_cfg and agy_fast_meta and isinstance(agy_fast_cfg.get("claude_mcp_servers"), dict):
        claude_map.update(agy_fast_cfg["claude_mcp_servers"])
    if isinstance(extra_mcp_servers, dict) and isinstance(extra_mcp_servers.get("claude"), dict):
        claude_map.update(extra_mcp_servers["claude"])

    allowed_list: list[str] = []
    if agy_fast_cfg and agy_fast_meta and isinstance(agy_fast_cfg.get("claude_allowed_tools"), list):
        allowed_list.extend(str(item) for item in agy_fast_cfg["claude_allowed_tools"] if isinstance(item, str))
    if isinstance(extra_mcp_servers, dict) and isinstance(extra_mcp_servers.get("allowed_tools"), list):
        allowed_list.extend(str(item) for item in extra_mcp_servers["allowed_tools"] if isinstance(item, str))

    return (acp_list or None), (claude_map or None), (allowed_list or None)
