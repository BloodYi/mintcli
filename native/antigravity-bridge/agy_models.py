"""The models the CLI offers: the cached lists, their labels and which of them are orchestrators."""
from __future__ import annotations

import asyncio
import os
import re

from agy_client_profile import DesktopProfileProxy
from process_lifecycle import reap_cli_process
import bridge_settings as settings
import task_isolation

models_cache: tuple[float, list[dict[str, str]]] | None = None
account_models_cache: dict[str, tuple[float, list[dict[str, str]]]] = {}
MODELS_TTL = 300

models_label_map: dict[str, str] = {
    "gemini-3.8-flash-high": "Gemini 3.8 Flash (High)",
    "gemini-3.8-flash-medium": "Gemini 3.8 Flash (Medium)",
    "gemini-3.8-flash-low": "Gemini 3.8 Flash (Low)",
    "gemini-3.7-flash-high": "Gemini 3.7 Flash (High)",
    "gemini-3.7-flash-medium": "Gemini 3.7 Flash (Medium)",
    "gemini-3.7-flash-low": "Gemini 3.7 Flash (Low)",
    "gemini-3.6-flash-high": "Gemini 3.6 Flash (High)",
    "gemini-3.6-flash-medium": "Gemini 3.6 Flash (Medium)",
    "gemini-3.6-flash-low": "Gemini 3.6 Flash (Low)",
    "gemini-3.1-pro-high": "Gemini 3.1 Pro (High)",
    "gemini-3.1-pro-low": "Gemini 3.1 Pro (Low)",
    "claude-sonnet-4-6": "Claude Sonnet 4.6 (Thinking)",
    "claude-opus-4-6-thinking": "Claude Opus 4.6 (Thinking)",
    "gpt-oss-120b-medium": "GPT-OSS 120B (Medium)",
}


async def fetch_profile_models(run_env: dict[str, str], profile: str) -> list[dict]:
    """Discover ids with exactly the client identity used to run those models."""
    max_retries = 3
    base_delay = 0.5
    for attempt in range(max_retries):
        profile_proxy = None
        proc = None
        try:
            env = run_env.copy()
            if profile == "desktop":
                profile_proxy = DesktopProfileProxy(
                    env.get("CLOUD_CODE_URL", "https://daily-cloudcode-pa.googleapis.com"),
                    env.get("AGY_DESKTOP_VERSION", "2.22.0"), 30,
                    proxy_url=env.get("HTTPS_PROXY", ""),
                )
                env["CLOUD_CODE_URL"] = profile_proxy.url
            proc = await task_isolation.start_process(
                settings.AGY_BIN, "models",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=env,
                start_new_session=os.name == "posix",
            )
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=30)
            names = []
            if proc.returncode == 0:
                for ln in out.decode().splitlines():
                    model_id, separator, label = ln.strip().partition("\t")
                    if separator and model_id.strip():
                        names.append({"id": model_id.strip(), "name": label.strip() or model_id.strip(),
                                      "upstream_profile": profile})
            if names:
                return names
        except Exception:
            pass
        finally:
            await reap_cli_process(proc)
            if profile_proxy:
                await asyncio.to_thread(profile_proxy.close)

        if attempt < max_retries - 1:
            await asyncio.sleep(base_delay * (2 ** attempt))
    return []


_ORCHESTRATOR_MODEL_ID_RE = re.compile(
    r"^gemini-[a-z0-9.]*-?orchestrator(?:-[a-z0-9.]+)?$",
    re.IGNORECASE,
)
_ORCHESTRATOR_LABEL_RE = re.compile(r"^Orchestrator\b", re.IGNORECASE)


def is_orchestrator_model(model: str | None, model_label: str | None = None) -> bool:
    model_id = (model or "").strip()
    if "/" in model_id:
        model_id = model_id.rsplit("/", 1)[-1]
    if _ORCHESTRATOR_MODEL_ID_RE.match(model_id):
        return True
    label = (model_label or models_label_map.get(model_id) or "").strip()
    return bool(_ORCHESTRATOR_LABEL_RE.match(label))


def pick_default_claude_agy_model(items: list[dict]) -> str | None:
    first_valid: str | None = None
    for item in items:
        model_id = item.get("id") if isinstance(item, dict) else None
        if not isinstance(model_id, str) or not model_id.strip():
            continue
        clean_id = model_id.strip()
        if first_valid is None:
            first_valid = clean_id
        if not is_orchestrator_model(clean_id, item.get("name")):
            return clean_id
    return first_valid
