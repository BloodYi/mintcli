"""antigravity-chat — a minimal web chat UI backed by the `agy` (antigravity) CLI.

Self-contained FastAPI app. It shells `agy --print` headlessly using `--output-format stream-json`
and streams real-time token events to a lightweight web UI, supporting stateful conversations.

This is NOT the OpenRouter proxy on :3120 — it talks to the real antigravity CLI.

This file holds the sign-in, the files, the turn routes and the chat turn itself. Everything else is in
the modules next to it: `account_*` and `agy_homes` for the Google accounts, `conversation_*` and
`message_history` for what is saved, `chat_*`, `turn_*` and `agy_stream` for running a turn, `*_routes`
for the other addresses. `bridge_settings` and `bridge_state` hold what they share.
"""
from __future__ import annotations

import asyncio
import base64
from contextlib import asynccontextmanager
import json
import logging
import os
import re
import secrets
import tempfile
import time
import urllib.parse
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, StrictBool

from acp_client import probe_agy_acp_info, stream_agy_acp
from claude_agy import resolve_active_claude_output_style, stream_claude_agy
from update_common import UpdateError
from transam_engine import (
    build_transam_turn_prompt,
    has_transam_history_tags,
    is_continue_prompt,
    resolve_transam_tier,
)
from agy_fast_engine import (
    bind_agy_fast_session_snapshot,
    check_agy_fast_update,
    get_agy_fast_status,
    has_agy_fast_session_snapshot,
    set_agy_fast_config,
    update_agy_fast_plugin,
)
import account_files
import account_routes
import account_store
import agy_homes
import agy_models
import agy_stream
import bridge_settings as settings
import bridge_state as state
import chat_prompts
import chat_request
import conversation_routes
import conversation_store
import file_access
import message_history
import openai_routes
import route_evidence
import task_isolation
import think_translate_routes
import turn_rules
import turn_setup

logger = logging.getLogger("antigravity-chat")


@asynccontextmanager
async def _app_lifespan(_app: FastAPI):
    state.web_turns.shutting_down = False
    isolation = asyncio.create_task(task_isolation.keep_tasks_apart())
    try:
        yield
    finally:
        await state.web_turns.shutdown(drain_timeout=22.0)
        isolation.cancel()


app = FastAPI(title="antigravity-chat", version="1.1.0", lifespan=_app_lifespan)

# --------------------------------------------------------------------------- #
# Session auth (form login page + HttpOnly session cookie)
# --------------------------------------------------------------------------- #

BASIC_AUTH_USER = os.getenv("BASIC_AUTH_USER", "")
BASIC_AUTH_PASS = os.getenv("BASIC_AUTH_PASS", "")
_AUTH_ENABLED = bool(BASIC_AUTH_USER and BASIC_AUTH_PASS)

_SESSION_COOKIE = "agy_session"
_SESSION_TTL = 7 * 24 * 3600  # 7 days
_sessions: dict[str, float] = {}  # token -> expiry timestamp

# Paths reachable without a session (login page/API, health checks, artwork).
_AUTH_EXEMPT = {"/healthz", "/favicon.ico", "/favicon.png", "/login", "/api/login", "/api/me"}
_AUTH_EXEMPT_PREFIX = ("/static/bg-login.jpg", "/static/bg-chat.jpg", "/static/logo.png")

_LOGIN_RATE_WINDOW_SECONDS = 60.0
_LOGIN_MAX_FAILURES = 10
_login_failures: dict[str, list[float]] = {}
MAX_UPLOAD_BYTES = int(os.getenv("AGY_MAX_UPLOAD_BYTES", str(50 * 1024 * 1024)))
_ACTIVE_UPLOAD_EXTENSIONS = frozenset({
    ".html", ".htm", ".xhtml", ".svg", ".xml", ".mhtml", ".js", ".mjs", ".swf",
})


def _client_rate_key(request: Request) -> str:
    # Only the rightmost entry was appended by our own proxy; earlier entries are
    # client-supplied and would let an attacker rotate keys to dodge the limit.
    forwarded = [part.strip() for part in request.headers.get("x-forwarded-for", "").split(",")]
    forwarded = [part for part in forwarded if part]
    if forwarded:
        return forwarded[-1]
    return (request.client.host if request.client else "") or "unknown"


def _check_login_rate_limit(key: str) -> None:
    now = time.monotonic()
    cutoff = now - _LOGIN_RATE_WINDOW_SECONDS
    entries = [ts for ts in _login_failures.get(key, []) if ts > cutoff]
    if entries:
        _login_failures[key] = entries
    else:
        _login_failures.pop(key, None)
    if len(entries) >= _LOGIN_MAX_FAILURES:
        retry_after = max(1, int(entries[0] + _LOGIN_RATE_WINDOW_SECONDS - now) + 1)
        raise HTTPException(
            status_code=429,
            detail="too many login attempts, please retry later",
            headers={"Retry-After": str(retry_after)},
        )


def _record_login_failure(key: str) -> None:
    now = time.monotonic()
    cutoff = now - _LOGIN_RATE_WINDOW_SECONDS
    if len(_login_failures) >= 2048 and key not in _login_failures:
        oldest = next(iter(_login_failures))
        _login_failures.pop(oldest, None)
    entries = [ts for ts in _login_failures.get(key, []) if ts > cutoff]
    entries.append(now)
    _login_failures[key] = entries


def _is_secure_request(request: Request) -> bool:
    forwarded_proto = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
    if forwarded_proto:
        return forwarded_proto == "https"
    return request.url.scheme == "https"


def _issue_session() -> str:
    now = time.time()
    for t in [t for t, exp in _sessions.items() if exp < now]:
        _sessions.pop(t, None)
    token = secrets.token_urlsafe(32)
    _sessions[token] = now + _SESSION_TTL
    return token


def _valid_session(request: Request) -> bool:
    token = request.cookies.get(_SESSION_COOKIE, "")
    if not token:
        return False
    exp = _sessions.get(token)
    if not exp or exp < time.time():
        _sessions.pop(token, None)
        return False
    return True


def _drop_session(request: Request) -> None:
    token = request.cookies.get(_SESSION_COOKIE, "")
    if token:
        _sessions.pop(token, None)


@app.middleware("http")
async def _session_auth(request: Request, call_next):
    path = request.url.path
    # Optional deployment entry: the native API and legacy UI keep their existing authentication.
    unified_url = os.getenv("AGY_UNIFIED_URL", "").strip()
    if path == "/" and unified_url:
        return RedirectResponse(url=unified_url, status_code=302)
    # A job-scoped read capability lets the initiating browser observe a restart.
    # This endpoint checks its own short-lived token and cannot start updates.
    if request.method == 'GET' and re.fullmatch(r'/api/updates/jobs/[a-f0-9]{32}', path):
        return await call_next(request)
    if _AUTH_ENABLED and path not in _AUTH_EXEMPT and not path.startswith(_AUTH_EXEMPT_PREFIX):
        if not _valid_session(request):
            if path.startswith("/api/"):
                return JSONResponse(status_code=401, content={"detail": "login required"})
            return RedirectResponse(url="/login?next=/legacy" if path == "/legacy" else "/login", status_code=302)
    return await call_next(request)


@app.get('/api/updates')
async def updates_status(check: bool = False):
    return await asyncio.to_thread(state.project_updater.check if check else state.project_updater.info)


@app.post('/api/updates/check')
async def updates_check():
    return await asyncio.to_thread(state.project_updater.check, True)


class UpdateRequest(BaseModel):
    commit: str


@app.post('/api/updates/install', status_code=202)
async def updates_install(request: Request, req: UpdateRequest):
    if not _AUTH_ENABLED or not _valid_session(request):
        raise HTTPException(status_code=403, detail='请先登录，再更新项目。')
    origin = request.headers.get('origin')
    expected = str(request.url).split('/api/', 1)[0]
    if ((origin and origin.rstrip('/') != expected)
            or request.headers.get('x-requested-with') != 'MarchAgent'):
        raise HTTPException(status_code=403, detail='请在本站的更新窗口中操作。')
    if any(turn.status == 'running' for turn in state.web_turns.turns.values()):
        raise HTTPException(status_code=409, detail='后台任务仍在运行，请完成或明确停止后再更新。')
    try:
        return await asyncio.to_thread(state.project_updater.start, req.commit)
    except UpdateError as error:
        raise HTTPException(status_code=409, detail=str(error))


@app.get('/api/updates/jobs/{job_id}')
async def updates_job(job_id: str, request: Request):
    try:
        return state.project_updater.read_job(job_id, request.headers.get('x-update-token', ''))
    except UpdateError as error:
        raise HTTPException(status_code=403, detail=str(error))


# --------------------------------------------------------------------------- #
# Routes
# --------------------------------------------------------------------------- #

app.mount("/static", StaticFiles(directory=settings.STATIC), name="static")


@app.api_route("/uploads/{filename:path}", methods=["GET", "HEAD"])
async def serve_upload(filename: str) -> FileResponse:
    if not filename or ".." in filename or filename.startswith(("/", "\\")):
        raise HTTPException(status_code=404, detail="Not found")
    uploads_real = os.path.realpath(str(settings.UPLOADS))
    target_real = os.path.realpath(str(settings.UPLOADS / filename))
    if not (target_real.startswith(uploads_real + os.sep) and os.path.isfile(target_real)):
        raise HTTPException(status_code=404, detail="Not found")
    ext = Path(target_real).suffix.lower()
    headers = {
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
    }
    if ext in _ACTIVE_UPLOAD_EXTENSIONS:
        safe_ascii = "".join(
            c if 32 <= ord(c) < 127 and c not in ('"', "\\") else "_"
            for c in Path(target_real).name
        ) or "download"
        headers["Content-Disposition"] = f'attachment; filename="{safe_ascii}"'
    return FileResponse(path=target_real, headers=headers)


@app.get("/")
@app.get("/legacy")
async def index() -> FileResponse:
    return FileResponse(settings.STATIC / "index.html", headers={"Cache-Control": "no-store"})


@app.get("/login")
async def login_page() -> FileResponse:
    return FileResponse(settings.STATIC / "login.html")


class LoginRequest(BaseModel):
    username: str = ""
    password: str = ""


@app.post("/api/login")
async def api_login(request: Request, req: LoginRequest) -> JSONResponse:
    rate_key = _client_rate_key(request)
    if _AUTH_ENABLED:
        _check_login_rate_limit(rate_key)
        ok = secrets.compare_digest(req.username or "", BASIC_AUTH_USER) and \
            secrets.compare_digest(req.password or "", BASIC_AUTH_PASS)
        if not ok:
            _record_login_failure(rate_key)
            raise HTTPException(status_code=401, detail="invalid credentials")
        _login_failures.pop(rate_key, None)
    token = _issue_session()
    resp = JSONResponse({"ok": True})
    resp.set_cookie(
        _SESSION_COOKIE,
        token,
        max_age=_SESSION_TTL,
        httponly=True,
        samesite="lax",
        secure=_is_secure_request(request),
        path="/",
    )
    return resp


@app.post("/api/logout")
async def api_logout(request: Request) -> JSONResponse:
    _drop_session(request)
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(_SESSION_COOKIE, path="/")
    return resp


@app.get("/api/me")
async def api_me(request: Request) -> dict:
    if _AUTH_ENABLED and not _valid_session(request):
        raise HTTPException(status_code=401, detail="login required")
    return {"ok": True, "auth": _AUTH_ENABLED}


@app.api_route("/favicon.ico", methods=["GET", "HEAD"])
async def favicon() -> FileResponse:
    return FileResponse(settings.STATIC / "logo.png", media_type="image/png")


@app.api_route("/favicon.png", methods=["GET", "HEAD"])
async def favicon_png() -> FileResponse:
    return FileResponse(settings.STATIC / "logo.png", media_type="image/png")


@app.post("/api/upload")
async def api_upload(request: Request, file: UploadFile | None = File(None)) -> JSONResponse:
    try:
        content_length = request.headers.get("content-length")
        if content_length:
            try:
                # Allow modest multipart/JSON framing overhead above MAX_UPLOAD_BYTES
                if int(content_length) > int(MAX_UPLOAD_BYTES * 1.4) + 65536:
                    raise HTTPException(status_code=413, detail=f"File too large (max {MAX_UPLOAD_BYTES // (1024 * 1024)}MB)")
            except ValueError:
                pass

        content_type = request.headers.get("content-type", "")
        if "application/json" in content_type:
            payload = await request.json()
            orig_name = Path(payload.get("filename") or "upload.png").name
            data_str = payload.get("data") or ""
            if "," in data_str:
                _, data_str = data_str.split(",", 1)
            if len(data_str) > int(MAX_UPLOAD_BYTES * 1.4) + 1024:
                raise HTTPException(status_code=413, detail=f"File too large (max {MAX_UPLOAD_BYTES // (1024 * 1024)}MB)")
            raw_bytes = base64.b64decode(data_str)
        elif file is not None:
            orig_name = Path(file.filename or "upload").name
            raw_bytes = await file.read(MAX_UPLOAD_BYTES + 1)
        else:
            raise HTTPException(status_code=400, detail="no file or data provided")

        if len(raw_bytes) > MAX_UPLOAD_BYTES:
            raise HTTPException(status_code=413, detail=f"File too large (max {MAX_UPLOAD_BYTES // (1024 * 1024)}MB)")

        clean_stem = "".join(c for c in Path(orig_name).stem if c.isalnum() or c in ("-", "_", " ")).strip() or "file"
        ext = Path(orig_name).suffix.lower()
        if not ext and "application/json" in content_type:
            ext = ".png"
        unique_name = f"{int(time.time())}_{secrets.token_hex(4)}_{clean_stem}{ext}"
        save_path = settings.UPLOADS / unique_name

        await asyncio.to_thread(save_path.write_bytes, raw_bytes)

        file_size = len(raw_bytes)
        is_image = ext in (".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg")
        return JSONResponse({
            "filename": orig_name,
            "saved_name": unique_name,
            "url": f"/uploads/{unique_name}",
            "path": str(save_path.resolve()),
            "is_image": is_image,
            "size": file_size,
        })
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning(f"Failed to save upload: {exc}")
        raise HTTPException(status_code=500, detail=f"Failed to save upload: {exc}")


_SAFE_INLINE_MEDIA_TYPES: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".ogv": "video/ogg",
}


@app.api_route("/api/download", methods=["GET", "HEAD"])
async def api_download(path: str, inline: bool = False) -> FileResponse:
    """Download a file from the server directly to the user's client."""
    if not path or not path.strip():
        raise HTTPException(status_code=400, detail="path parameter is required")

    clean_path = urllib.parse.unquote(path.strip())
    if clean_path.startswith("file://"):
        clean_path = re.sub(r"^file://+", "/", clean_path)

    clean_path = clean_path.split("#")[0].split("?")[0]
    candidate = Path(clean_path).expanduser()

    if not candidate.is_absolute():
        if (settings.SCRATCH / clean_path).exists():
            candidate = settings.SCRATCH / clean_path
        elif (settings.UPLOADS / clean_path).exists():
            candidate = settings.UPLOADS / clean_path
        else:
            candidate = settings.SCRATCH / clean_path

    rp = file_access.within_allowed(str(candidate))
    if not rp:
        scratch_real = os.path.realpath(str(settings.SCRATCH))
        uploads_real = os.path.realpath(str(settings.UPLOADS))
        cand_real = os.path.realpath(str(candidate))
        if cand_real == scratch_real or cand_real.startswith(scratch_real + os.sep):
            rp = cand_real
        elif cand_real == uploads_real or cand_real.startswith(uploads_real + os.sep):
            rp = cand_real
        else:
            raise HTTPException(status_code=403, detail="Access denied: path is outside allowed directories")

    if file_access.is_sensitive_path(rp):
        raise HTTPException(status_code=403, detail="Access denied: sensitive file cannot be downloaded")

    if not os.path.exists(rp) or not os.path.isfile(rp):
        raise HTTPException(status_code=404, detail=f"File not found: {Path(clean_path).name}")

    filename = Path(rp).name
    ascii_fallback = "".join(
        c if 32 <= ord(c) < 127 and c not in ('"', "\\") else "_"
        for c in filename
    ).strip() or "download"
    safe_filename = urllib.parse.quote(filename, safe="")
    ext = Path(rp).suffix.lower()
    inline_mime = _SAFE_INLINE_MEDIA_TYPES.get(ext) if inline else None
    disposition_type = "inline" if inline_mime else "attachment"
    return FileResponse(
        path=rp,
        media_type=inline_mime or "application/octet-stream",
        headers={
            "Content-Disposition": f"{disposition_type}; filename=\"{ascii_fallback}\"; filename*=UTF-8''{safe_filename}",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox; default-src 'none'",
            "Access-Control-Expose-Headers": "Content-Disposition",
        },
    )


@app.get("/api/inspect-route")
async def inspect_route_ep() -> dict:
    return {"ok": True, "data": route_evidence.new_route_info(),
            "message": "请查看对应消息的请求证据；全局日志不能证明该消息的返回模型。"}


class InspectRouteRequest(BaseModel):
    model: str | None = None
    use_armor: StrictBool = False
    use_transam: StrictBool = False
    use_agy_fast: StrictBool = False
    use_claude_agy: StrictBool = False


class AgyFastConfigRequest(BaseModel):
    auto_update_enabled: StrictBool


class AgyFastUpdateRequest(BaseModel):
    force: StrictBool = False
    only_if_auto_enabled: StrictBool = False


@app.get("/api/agy-fast/status")
async def api_agy_fast_status() -> dict:
    return await asyncio.to_thread(get_agy_fast_status)


@app.post("/api/agy-fast/check-update")
async def api_agy_fast_check_update() -> dict:
    return await asyncio.to_thread(check_agy_fast_update)


@app.post("/api/agy-fast/update")
async def api_agy_fast_update(req: AgyFastUpdateRequest | None = None) -> dict:
    force = bool(req.force) if req else False
    only_auto = bool(req.only_if_auto_enabled) if req else False
    return await asyncio.to_thread(update_agy_fast_plugin, force=force, only_if_auto_enabled=only_auto)


@app.post("/api/agy-fast/config")
async def api_agy_fast_config(req: AgyFastConfigRequest) -> dict:
    return await asyncio.to_thread(set_agy_fast_config, auto_update_enabled=req.auto_update_enabled)


app.include_router(think_translate_routes.router)


@app.post("/api/inspect-route")
async def inspect_selected_route(req: InspectRouteRequest) -> dict:
    """Fresh synthetic request; never continue or persist a human conversation."""
    info = route_evidence.new_route_info(requested_model=req.model)
    agy_fast_probe_meta: dict[str, Any] | None = None
    if req.use_agy_fast:
        _, agy_fast_probe_meta = await asyncio.to_thread(turn_setup.resolve_agy_fast_turn)
        if agy_fast_probe_meta is None:
            agy_fast_probe_meta = {"enabled": False, "error": "not_installed"}

    def _StampProbeFlags(target: dict[str, Any], effective_model: str | None) -> None:
        if req.use_transam:
            target["transam"] = {"enabled": True, "tier": resolve_transam_tier(effective_model, None)}
        if agy_fast_probe_meta is not None:
            target["agy_fast"] = dict(agy_fast_probe_meta)

    _StampProbeFlags(info, req.model)
    failed = False
    async def collect(folder):
        nonlocal info, failed
        if req.use_claude_agy:
            requested_model = (req.model or "").strip()
            model = requested_model if requested_model and requested_model != "default" else await turn_setup.default_claude_agy_model()
            run_env = agy_homes.agy_environment()
            agy_home = run_env.get("HOME") or settings.HOME
            active_output_style = resolve_active_claude_output_style(run_env, folder)
            if agy_models.is_orchestrator_model(model, None):
                async for event in stream_agy_acp(
                    agy_bin=settings.AGY_BIN,
                    prompt="Reply only OK. Do not use tools or access files.",
                    model=model,
                    target_cwd=folder,
                    run_env=run_env,
                    scratch_dir=settings.SCRATCH,
                    persist_conversation=False,
                    route_info_factory=lambda rid, m: {
                        **route_evidence.new_route_info(rid, m),
                        "transport": "acp",
                        "prompt_mode": "claude_code_enhanced",
                        **({"output_style": active_output_style["name"]} if active_output_style else {}),
                    },
                    route_enricher=lambda r, trace: route_evidence.apply_claude_agy_trace(r, agy_home, trace),
                    system_append=turn_setup.compose_system_append(
                        chat_prompts.claude_agy_orchestrator_system_append(None, output_style=active_output_style),
                        use_armor=req.use_armor,
                        use_transam=False,
                        agent_tools=True,
                        model=model,
                    ),
                    use_armor=req.use_armor,
                ):
                    if isinstance(event.get("route_info"), dict):
                        info = event["route_info"]
                        _StampProbeFlags(info, model)
                    if event.get("event") == "error":
                        failed = True
                return
            info["transport"] = "claude_agy"
            info["cli_config_model"] = model
            if active_output_style:
                info["output_style"] = active_output_style["name"]
            if req.use_armor:
                info["armor"] = {"enabled": True, "status": "armed", "retries": 0}
            _StampProbeFlags(info, model)
            async for event in stream_claude_agy(
                agy_bin=settings.AGY_BIN,
                env=run_env,
                cwd=folder,
                scratch=settings.SCRATCH,
                prompt="Reply only OK. Do not use tools or access files.",
                model=model,
                turn_id=info["request_id"],
                sandbox=settings.AGY_SANDBOX,
                system_append=turn_setup.compose_system_append(
                    None,
                    use_armor=req.use_armor,
                    use_transam=False,
                    agent_tools=True,
                    model=model,
                ),
                use_armor=req.use_armor,
            ):
                if event.get("event") == "armor_status":
                    info["armor"] = {"enabled": True, "status": event.get("status", "armed"), "retries": int(event.get("retries") or 0)}
                elif event.get("event") == "agy_trace":
                    await asyncio.to_thread(route_evidence.apply_claude_agy_trace, info, agy_home, event)
                elif event.get("event") == "error":
                    failed = True
            return

        async for event in agy_stream.stream_agy(
            prompt="Reply only OK. Do not use tools or access files.",
            model=req.model,
            cwd=folder,
            persist_conversation=False,
            system_append=turn_setup.compose_system_append(
                None,
                use_armor=req.use_armor,
                use_transam=False,
                agent_tools=True,
                model=req.model,
            ),
            use_armor=req.use_armor,
        ):
            if isinstance(event.get("route_info"), dict):
                info = event["route_info"]
                _StampProbeFlags(info, req.model)
            if event.get("event") == "error":
                failed = True
    try:
        with tempfile.TemporaryDirectory(prefix="agy-model-check-", dir=str(settings.SCRATCH)) as folder:
            await asyncio.wait_for(collect(folder), timeout=90)
    except asyncio.TimeoutError:
        return {"ok": False, "data": info, "message": "检测超时，请稍后重试。"}
    except Exception:
        logger.warning("Selected-model inspection failed")
        failed = True
    return {"ok": not failed, "data": info, "message": "CLI 未完成本次检测，请稍后重试。" if failed
            else "本次没有返回可关联的模型名。" if info["status"] == "unavailable" else "本次检测已完成。"}


_ACP_INFO_TTL_SECONDS = 60.0
_acp_info_cache: tuple[float, dict[str, Any]] | None = None


@app.get("/api/acp-info")
async def acp_info(refresh: bool = False) -> dict:
    global _acp_info_cache
    now = time.monotonic()
    if not refresh and _acp_info_cache and (now - _acp_info_cache[0]) < _ACP_INFO_TTL_SECONDS:
        info = _acp_info_cache[1]
    else:
        info = await probe_agy_acp_info(settings.AGY_BIN, run_env=agy_homes.agy_environment(), cwd=str(settings.SCRATCH))
        if info.get("available"):
            _acp_info_cache = (now, info)
        else:
            _acp_info_cache = None
    return {"ok": bool(info.get("available")), "acp": info}


@app.get("/healthz")
async def healthz() -> dict:
    return {
        "status": "ok",
        "version": state.project_updater.running_version,
        "backend": "agy",
        "upstream_profile": os.getenv("AGY_UPSTREAM_PROFILE", "native"),
        "sandbox": settings.AGY_SANDBOX,
        "auth": _AUTH_ENABLED,
        "output_format": settings.AGY_OUTPUT_FORMAT,
        "persist_conversations": settings.AGY_PERSIST_CONVERSATIONS,
    }


@app.get("/api/fs")
async def fs(path: str | None = None) -> dict:
    return file_access.browse_fs(path)


app.include_router(conversation_routes.router)


@app.get("/api/models")
async def models(account_id: str | None = None) -> dict:
    return await account_store.available_models(account_id)


app.include_router(account_routes.router)


def _turn_response(turn, cursor: int = 0):
    async def event_gen():
        # Cancelling this subscriber never cancels the separately owned CLI task.
        async for event in turn.events(cursor, settings.SSE_HEARTBEAT_SECONDS):
            yield ": keep-alive\n\n" if event is None else f"data: {json.dumps(event)}\n\n"
    return StreamingResponse(event_gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache, no-transform",
                                      "Connection": "keep-alive", "X-Accel-Buffering": "no"})


@app.get("/api/turns/{turn_id}")
async def get_web_turn(turn_id: str):
    turn = state.web_turns.turns.get(turn_id)
    if not turn:
        raise HTTPException(status_code=404, detail="Turn not found")
    return dict(turn.info(), message=turn.snapshot()["message"])


@app.get("/api/turns/{turn_id}/events")
async def resume_web_turn(turn_id: str, cursor: int = 0):
    turn = state.web_turns.turns.get(turn_id)
    if not turn:
        raise HTTPException(status_code=404, detail="Turn not found")
    return _turn_response(turn, max(0, cursor))


class InjectTurnMessageRequest(BaseModel):
    content: str = ""
    attachments: list[dict] | None = None
    client_attachments: list[dict] | None = None
    message_id: str | None = None


@app.post("/api/turns/{turn_id}/stop")
async def stop_web_turn(turn_id: str):
    result = await state.web_turns.stop(turn_id)
    if result is None:
        raise HTTPException(status_code=404, detail="Turn not found")
    return result


@app.post("/api/turns/{turn_id}/messages")
async def inject_web_turn_message(turn_id: str, req: InjectTurnMessageRequest):
    turn = state.web_turns.turns.get(turn_id)
    if not turn or turn.status != "running":
        raise HTTPException(status_code=409, detail="Turn is not running")
    formatted = chat_prompts.format_message_content(chat_request.Message(role="user", content=req.content, attachments=req.attachments))
    if not formatted.strip():
        raise HTTPException(status_code=422, detail="Message content must not be empty")
    persisted_attachments = req.client_attachments if req.client_attachments is not None else req.attachments
    result = await state.web_turns.inject(
        turn_id,
        req.content,
        formatted_prompt=formatted,
        attachments=persisted_attachments,
        message_id=req.message_id,
    )
    if result is None:
        raise HTTPException(status_code=409, detail="Turn does not accept live messages")
    return {"ok": True, **result}


@app.post("/api/chat")
async def chat(req: chat_request.ChatRequest):
    """Start a server-owned turn and subscribe the custom UI to its events."""
    if not req.messages:
        raise HTTPException(status_code=422, detail="messages must be non-empty")

    outbound_req = req
    armor_hits: list[str] = []
    if req.use_armor:
        softened_messages, armor_hits = chat_prompts.soften_messages_for_outbound(req.messages)
        if armor_hits:
            outbound_req = req.model_copy(update={"messages": softened_messages})

    prompt, cid, continue_last, user_id = await turn_setup.resolve_prompt_and_session(outbound_req)

    if req.use_claude_agy and req.api_connection:
        raise HTTPException(status_code=400, detail="Claude → agy 模式需要已登录的 agy 账号。")
    turn_account_id: str | None = None
    if not req.api_connection:
        if req.account_id:
            account_file = account_files.resolve_account_file(req.account_id)
            if not account_file or not account_file.exists():
                raise HTTPException(status_code=404, detail=f"账号 '{req.account_id}' 不存在")
            try:
                account_data = json.loads(account_file.read_text())
            except Exception:
                raise HTTPException(status_code=400, detail=f"账号 '{req.account_id}' 凭证无效")
            if not account_files.has_valid_token(account_data):
                raise HTTPException(status_code=400, detail=f"账号 '{req.account_id}' 凭证无效")
            turn_account_id = account_file.stem
        else:
            turn_account_id = account_files.active_account_id()
    saved = message_history.read_message_history(cid) if cid else []
    if cid and req.history_revision is not None and req.history_revision != message_history.message_revision(saved):
        raise HTTPException(status_code=409, detail="聊天记录已在其他设备更新，请同步后重新发送。")
    replay_native, native_id = turn_setup.resolve_conversation_route(cid, saved)

    bound_turn: list[Any] = []
    pending_injector: list[Any] = [None]

    def register_injector(handler) -> None:
        pending_injector[0] = handler
        if bound_turn:
            bound_turn[0].set_injector(handler)

    async def stream():
        if turn_account_id:
            agy_homes.active_account_turns[turn_account_id] = agy_homes.active_account_turns.get(turn_account_id, 0) + 1
        armor_home_lease = ""
        transam_home_lease = ""
        try:
            effective_prompt = prompt
            last_user_text = outbound_req.messages[-1].content if outbound_req.messages else prompt
            transam_continue = (
                is_continue_prompt(last_user_text) and has_transam_history_tags(saved)
                if req.use_transam
                else False
            )
            transam_meta: dict[str, Any] | None = None
            agy_fast_cfg: dict[str, Any] | None = None
            agy_fast_meta: dict[str, Any] | None = None
            if req.use_agy_fast and not req.api_connection:
                agy_fast_cfg, agy_fast_meta = await asyncio.to_thread(turn_setup.resolve_agy_fast_turn)
            fast_turn_key = cid or f"turn-{uuid.uuid4().hex}"
            include_fast_snapshot = bool(cid) or not (saved or continue_last)
            if req.use_armor and armor_hits:
                logger.info("Armor: 出站软化改写命中 %d 项: %s", len(armor_hits), armor_hits)
            effective_cwd = file_access.within_allowed(req.cwd) or str(settings.SCRATCH)
            run_env: dict[str, str] | None = None
            if not req.api_connection:
                run_env = agy_homes.agy_environment(account_id=turn_account_id) if turn_account_id else agy_homes.agy_environment()
            effective_home = (run_env.get("HOME") if run_env else None) or settings.HOME
            requested_model = (req.model or "").strip()
            resolved_model = (
                requested_model
                if (not req.use_claude_agy or (requested_model and requested_model != "default"))
                else await turn_setup.default_claude_agy_model()
            )
            # ACP and Claude->agy inject Armor & TRANS-AM per-request via system_append;
            # only sync 00-armor.md / 01-transam.md on disk for non-ACP CLI fallback (api_connection).
            armor_home_lease = turn_rules.sync_armor_rules_concurrency_safe(
                bool(req.use_armor and req.api_connection),
                target_cwd=effective_cwd,
                agy_home=effective_home,
            )
            transam_home_lease = turn_rules.sync_transam_rules_concurrency_safe(
                bool(req.use_transam and req.api_connection),
                target_cwd=effective_cwd,
                agy_home=effective_home,
                model=resolved_model,
                model_label=req.model_label,
            )

            if req.use_claude_agy:
                target_cwd = effective_cwd
                model = resolved_model
                if run_env is None:
                    run_env = agy_homes.agy_environment(account_id=turn_account_id) if turn_account_id else agy_homes.agy_environment()
                agy_home = run_env.get("HOME") or settings.HOME
                updater = state.project_updater
                if agy_models.is_orchestrator_model(model, req.model_label):
                    # Orchestrator models pair a planner (Neon/Carbon/Argon) with Gemini 4 Hydrogen
                    # using agy's own native tools. Run directly via official `agy acp` so the
                    # native handoff and full model capability remain intact, while appending
                    # Claude Code engineering workflow guidance via official ACP systemPrompt.append.
                    stable_id = cid if replay_native or native_id != cid else None
                    native_id_for_turn = None if replay_native else native_id
                    if replay_native:
                        acp_prompt = chat_prompts.prompt_with_saved_history(
                            outbound_req,
                            saved,
                            claude_agy=True,
                            soften_history=req.use_armor,
                            sanitize_transam=req.use_transam,
                        )
                        fallback_prompt = None
                    elif native_id_for_turn:
                        acp_prompt = chat_prompts.format_message_content(outbound_req.messages[-1]) if outbound_req.messages else ""
                        if req.thinking and acp_prompt:
                            acp_prompt = f"{chat_prompts.THINKING_PROMPT_PREFIX}\n\n{acp_prompt}"
                        fallback_prompt = (
                            chat_prompts.prompt_with_saved_history(
                                outbound_req,
                                saved,
                                claude_agy=True,
                                soften_history=req.use_armor,
                                sanitize_transam=req.use_transam,
                            )
                            if saved
                            else None
                        )
                    else:
                        acp_prompt = chat_prompts.render_claude_agy_prompt([], outbound_req.messages)
                        if req.thinking and acp_prompt:
                            acp_prompt = f"{chat_prompts.THINKING_PROMPT_PREFIX}\n\n{acp_prompt}"
                        fallback_prompt = None
                    if req.use_transam:
                        acp_prompt, transam_meta = build_transam_turn_prompt(
                            acp_prompt,
                            model=model,
                            model_label=req.model_label,
                            is_continue=transam_continue,
                        )
                        if fallback_prompt:
                            fallback_prompt, _ = build_transam_turn_prompt(
                                fallback_prompt,
                                model=model,
                                model_label=req.model_label,
                                is_continue=transam_continue,
                                dice=transam_meta["dice"],
                            )
                    lease = updater.acquire_turn() if updater else None

                    active_output_style = resolve_active_claude_output_style(run_env, target_cwd)

                    def _orchestrator_route_factory(request_id: str | None, requested: str | None) -> dict:
                        info = route_evidence.new_route_info(request_id, requested)
                        info["transport"] = "acp"
                        info["prompt_mode"] = "claude_code_enhanced"
                        if active_output_style:
                            info["output_style"] = active_output_style["name"]
                        if transam_meta:
                            info["transam"] = dict(transam_meta)
                        return info

                    orch_include_snapshot = (
                        not native_id_for_turn
                        or bool(fallback_prompt)
                        or has_agy_fast_session_snapshot(cid, target_cwd)
                    )
                    orch_system_append = await turn_setup.compose_system_append_async(
                        chat_prompts.claude_agy_orchestrator_system_append(req.system, output_style=active_output_style),
                        use_armor=req.use_armor,
                        use_transam=req.use_transam,
                        use_agy_fast=bool(agy_fast_meta),
                        agy_fast_mode="acp",
                        target_cwd=target_cwd,
                        include_agy_fast_snapshot=orch_include_snapshot,
                        agy_fast_session_key=fast_turn_key,
                        agent_tools=True,
                        model=model,
                        model_label=req.model_label,
                        is_continue=transam_continue,
                    )
                    try:
                        async for event in stream_agy_acp(
                            agy_bin=settings.AGY_BIN,
                            prompt=acp_prompt,
                            fallback_prompt=fallback_prompt,
                            model=model,
                            target_cwd=target_cwd,
                            run_env=run_env,
                            scratch_dir=settings.SCRATCH,
                            conversation_id=native_id_for_turn,
                            user_id=user_id,
                            persist_conversation=stable_id is None and settings.AGY_PERSIST_CONVERSATIONS,
                            save_conversation_cb=conversation_store.save_conversation_async if settings.AGY_PERSIST_CONVERSATIONS else None,
                            route_info_factory=_orchestrator_route_factory,
                            route_enricher=lambda info, trace: route_evidence.apply_claude_agy_trace(info, agy_home, trace),
                            system_append=orch_system_append,
                            update_lease=lease,
                            timeout=0,
                            register_injector=register_injector,
                            use_armor=req.use_armor,
                            mcp_servers=chat_request.merge_extra_mcp_servers(agy_fast_cfg, agy_fast_meta, req.extra_mcp_servers)[0],
                            agy_fast_info=agy_fast_meta,
                            is_shutting_down=lambda: state.web_turns.shutting_down,
                        ):
                            if event.get("event") == "init" and event.get("conversation_id") and agy_fast_meta:
                                bind_agy_fast_session_snapshot(
                                    stable_id or event["conversation_id"],
                                    target_cwd,
                                    fast_turn_key,
                                )
                            if stable_id:
                                if event.get("event") == "init" and event.get("conversation_id"):
                                    native_id_for_turn = event["conversation_id"]
                                    if replay_native:
                                        await conversation_store.set_conversation_needs_replay_async(stable_id, False)
                                if event.get("conversation_id"):
                                    event["conversation_id"] = stable_id
                                if event.get("route_info") and native_id_for_turn and native_id_for_turn != stable_id:
                                    event["route_info"]["native_conversation_id"] = native_id_for_turn
                            if transam_meta and isinstance(event.get("route_info"), dict):
                                event["route_info"]["transam"] = dict(transam_meta)
                            yield event
                    finally:
                        if lease:
                            lease.close()
                    return

                active_output_style = resolve_active_claude_output_style(run_env, target_cwd)
                stable_id = cid or "mintcli-claude-" + uuid.uuid4().hex
                route = route_evidence.new_route_info(uuid.uuid4().hex, model)
                route["transport"] = "claude_agy"
                route["cli_config_model"] = model
                if active_output_style:
                    route["output_style"] = active_output_style["name"]
                if req.use_armor:
                    route["armor"] = {"enabled": True, "status": "armed", "retries": 0}
                if agy_fast_meta:
                    route["agy_fast"] = dict(agy_fast_meta)
                claude_prompt = chat_prompts.prompt_with_saved_history(
                    outbound_req,
                    saved,
                    claude_agy=True,
                    soften_history=req.use_armor,
                    sanitize_transam=req.use_transam,
                )
                if req.use_transam:
                    claude_prompt, transam_meta = build_transam_turn_prompt(
                        claude_prompt,
                        model=model,
                        model_label=req.model_label,
                        is_continue=transam_continue,
                    )
                    route["transam"] = dict(transam_meta)
                claude_system_append = await turn_setup.compose_system_append_async(
                    chat_prompts.claude_agy_system_append(req.system),
                    use_armor=req.use_armor,
                    use_transam=req.use_transam,
                    use_agy_fast=bool(agy_fast_meta),
                    agy_fast_mode="claude_agy",
                    target_cwd=target_cwd,
                    include_agy_fast_snapshot=include_fast_snapshot,
                    agy_fast_session_key=stable_id,
                    agent_tools=True,
                    model=model,
                    model_label=req.model_label,
                    is_continue=transam_continue,
                )
                lease = updater.acquire_turn() if updater else None
                last_route_payload = json.dumps(route, sort_keys=True, ensure_ascii=False)
                saw_trace = False
                try:
                    if settings.AGY_PERSIST_CONVERSATIONS:
                        await conversation_store.save_conversation_async(user_id, stable_id)
                    yield {"event": "init", "conversation_id": stable_id, "route_info": json.loads(json.dumps(route))}
                    async for event in stream_claude_agy(
                        agy_bin=settings.AGY_BIN, env=run_env, cwd=target_cwd,
                        scratch=settings.SCRATCH,
                        prompt=claude_prompt,
                        model=model, turn_id=route["request_id"], sandbox=settings.AGY_SANDBOX,
                        system_append=claude_system_append,
                        register_injector=register_injector,
                        use_armor=req.use_armor,
                        use_agy_fast=bool(agy_fast_meta),
                        agy_fast_mcp_servers=chat_request.merge_extra_mcp_servers(agy_fast_cfg, agy_fast_meta, req.extra_mcp_servers)[1],
                        agy_fast_allowed_tools=chat_request.merge_extra_mcp_servers(agy_fast_cfg, agy_fast_meta, req.extra_mcp_servers)[2],
                        is_shutting_down=lambda: state.web_turns.shutting_down,
                    ):
                        if event.get("event") == "armor_status":
                            route["armor"] = {
                                "enabled": True,
                                "status": event.get("status", "armed"),
                                "retries": int(event.get("retries") or 0),
                            }
                            encoded = json.dumps(route, sort_keys=True, ensure_ascii=False)
                            if encoded != last_route_payload:
                                last_route_payload = encoded
                                yield {"event": "metadata", "route_info": json.loads(json.dumps(route))}
                            continue
                        if event.get("event") == "agy_trace":
                            saw_trace = True
                            await asyncio.to_thread(route_evidence.apply_claude_agy_trace, route, agy_home, event)
                            encoded = json.dumps(route, sort_keys=True, ensure_ascii=False)
                            if event.get("final") or encoded != last_route_payload:
                                last_route_payload = encoded
                                yield {"event": "metadata", "route_info": json.loads(json.dumps(route))}
                            continue
                        yield event
                    if saw_trace:
                        await asyncio.to_thread(route_evidence.apply_claude_agy_trace, route, agy_home, {})
                        encoded = json.dumps(route, sort_keys=True, ensure_ascii=False)
                        if encoded != last_route_payload:
                            yield {"event": "metadata", "route_info": json.loads(json.dumps(route))}
                finally:
                    if lease:
                        lease.close()
                return

            stable_id = cid if replay_native or native_id != cid else None
            native_id_for_turn = None if replay_native else native_id
            fallback_prompt = (
                chat_prompts.prompt_with_saved_history(
                    outbound_req,
                    saved,
                    claude_agy=False,
                    agent_acp=not bool(req.api_connection),
                    soften_history=req.use_armor,
                    sanitize_transam=req.use_transam,
                )
                if (not req.api_connection and native_id_for_turn and saved and not replay_native)
                else None
            )
            primary_prompt = (
                chat_prompts.prompt_with_saved_history(
                    outbound_req,
                    saved,
                    claude_agy=False,
                    agent_acp=not bool(req.api_connection),
                    soften_history=req.use_armor,
                    sanitize_transam=req.use_transam,
                )
                if replay_native
                else effective_prompt
            )
            if req.use_transam:
                primary_prompt, transam_meta = build_transam_turn_prompt(
                    primary_prompt,
                    model=req.model,
                    model_label=req.model_label,
                    is_continue=transam_continue,
                )
                if fallback_prompt:
                    fallback_prompt, _ = build_transam_turn_prompt(
                        fallback_prompt,
                        model=req.model,
                        model_label=req.model_label,
                        is_continue=transam_continue,
                        dice=transam_meta["dice"],
                    )
            acp_include_snapshot = (
                (not native_id_for_turn and not continue_last)
                or bool(fallback_prompt)
                or has_agy_fast_session_snapshot(cid, effective_cwd)
            )
            acp_system_append = await turn_setup.compose_system_append_async(
                chat_prompts.claude_agy_system_append(req.system) if not req.api_connection else req.system,
                use_armor=req.use_armor,
                use_transam=req.use_transam,
                use_agy_fast=bool(agy_fast_meta),
                agy_fast_mode="acp",
                target_cwd=effective_cwd,
                include_agy_fast_snapshot=acp_include_snapshot,
                agy_fast_session_key=fast_turn_key,
                agent_tools=not req.api_connection,
                model=req.model,
                model_label=req.model_label,
                is_continue=transam_continue,
            )
            async for event in agy_stream.stream_agy(
                prompt=primary_prompt,
                model=req.model, cwd=req.cwd,
                conversation_id=None if replay_native else native_id,
                continue_last=continue_last and not stable_id, user_id=user_id, timeout=0,
                persist_conversation=stable_id is None, api_connection=req.api_connection,
                fallback_prompt=fallback_prompt,
                system_append=acp_system_append,
                register_injector=register_injector,
                account_id=turn_account_id,
                use_armor=req.use_armor,
                mcp_servers=chat_request.merge_extra_mcp_servers(agy_fast_cfg, agy_fast_meta, req.extra_mcp_servers)[0],
                agy_fast_info=agy_fast_meta,
            ):
                if event.get("event") == "init" and event.get("conversation_id") and agy_fast_meta:
                    bind_agy_fast_session_snapshot(
                        stable_id or event["conversation_id"],
                        effective_cwd,
                        fast_turn_key,
                    )
                if stable_id:
                    if event.get("event") == "init" and event.get("conversation_id"):
                        native_id_for_turn = event["conversation_id"]
                        if replay_native:
                            await conversation_store.set_conversation_needs_replay_async(stable_id, False)
                    if event.get("conversation_id"):
                        event["conversation_id"] = stable_id
                    if event.get("route_info") and native_id_for_turn and native_id_for_turn != stable_id:
                        event["route_info"]["native_conversation_id"] = native_id_for_turn
                if transam_meta and isinstance(event.get("route_info"), dict):
                    event["route_info"]["transam"] = dict(transam_meta)
                if req.api_connection:
                    # Redact before WebTurn persists events or makes them available to reconnecting readers.
                    secret = req.api_connection.api_key.get_secret_value()
                    event = agy_stream.redact_api_event(event, secret)
                yield event
        except Exception:
            if req.api_connection:
                raise RuntimeError("第三方 Gemini API 连接或返回格式异常") from None
            raise
        finally:
            turn_rules.release_transam_turn_home(transam_home_lease)
            turn_rules.release_armor_turn_home(armor_home_lease)
            if turn_account_id:
                remaining = agy_homes.active_account_turns.get(turn_account_id, 1) - 1
                if remaining > 0:
                    agy_homes.active_account_turns[turn_account_id] = remaining
                else:
                    agy_homes.active_account_turns.pop(turn_account_id, None)
                agy_homes.sync_account_home_token_to_storage(turn_account_id)
    snapshot = req.message_snapshot or [message.model_dump() for message in req.messages]
    try:
        turn = state.web_turns.start(stream, cid, snapshot, req.model, req.model_label or "", req.turn_id)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error))
    bound_turn.append(turn)
    if (pending_injector[0] is not None and hasattr(turn, "set_injector")):
        turn.set_injector(pending_injector[0])
    elif (req.api_connection is not None and hasattr(turn, "mark_injector_closed")):
        turn.mark_injector_closed()
    return _turn_response(turn)


app.include_router(openai_routes.router)


def main() -> None:
    import uvicorn
    uvicorn.run("app:app", host="0.0.0.0", port=settings.PORT, reload=False)


if __name__ == "__main__":
    main()
