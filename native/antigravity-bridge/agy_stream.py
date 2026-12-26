"""Runs one CLI turn and turns its output into events for the web page."""
from __future__ import annotations

import asyncio
import codecs
import json
import logging
import re
import tempfile
import uuid
from pathlib import Path
from typing import Any

from agy_metadata import read_session_historical_error, read_session_models, read_session_thinking
from acp_client import stream_agy_acp
from agy_client_profile import DesktopProfileProxy
from armor_engine import ARMOR_DELIVERY_SEAT
import account_store
import agy_homes
import bridge_settings as settings
import bridge_state as state
import chat_request
import conversation_store
import file_access
import route_evidence
import task_isolation

logger = logging.getLogger("antigravity-chat")


def _api_environment(env: dict[str, str], api: chat_request.ApiConnection) -> dict[str, str]:
    """Pin API and egress settings on a child process without changing saved Google profiles."""
    result = {key: value for key, value in env.items()
              if not re.match(r"^(?:(?:http|https|all|ws|wss|no)_proxy|node_use_env_proxy)$", key, re.I)
              and key not in {"GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "AGY_ADC_AUTH"}}
    if api.proxy_port:
        proxy = f"http://127.0.0.1:{api.proxy_port}"
        for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            result[key] = proxy
    result.update(GEMINI_API_KEY=api.api_key.get_secret_value(), GOOGLE_GEMINI_BASE_URL=api.base_url,
                  NO_PROXY="localhost,127.0.0.1,::1", no_proxy="localhost,127.0.0.1,::1")
    return result


def redact_api_event(value, secret: str):
    if isinstance(value, str):
        return value.replace(secret, "[密钥已隐藏]") if secret else value
    if isinstance(value, list):
        return [redact_api_event(item, secret) for item in value]
    if isinstance(value, dict):
        return {key: redact_api_event(item, secret) for key, item in value.items()}
    return value


def _build_argv(
    model: str | None,
    prompt: str = "",
    conversation_id: str | None = None,
    continue_last: bool = False,
    target_cwd: str | None = None,
    effort: str | None = None,
    timeout: int | None = None,
) -> list[str]:
    # agy treats the token after -p as its prompt, even when that token is a flag.
    # Attach the prompt to -p so permission and output flags cannot be swallowed.
    argv = [settings.AGY_BIN, "--dangerously-skip-permissions"]
    if settings.AGY_OUTPUT_FORMAT:
        argv += ["--output-format", settings.AGY_OUTPUT_FORMAT]
    if effort:
        argv += ["--effort", effort]
    if settings.AGY_SANDBOX:
        argv.append("--sandbox")
    if target_cwd:
        argv += ["--add-dir", target_cwd]
    if model and model.strip() and model != "default":
        argv += ["--model", model]
    clean_cid = conversation_store.sanitize_token(conversation_id)
    if clean_cid:
        argv += ["--conversation", clean_cid]
    elif continue_last:
        argv.append("--continue")
    argv += ["--print-timeout", f"{settings.AGY_TIMEOUT if timeout is None else timeout}s"]
    if prompt:
        argv.append(f"-p={prompt}")
    return argv


def _parse_ndjson_line(line_str: str) -> list[dict]:
    events: list[dict] = []
    line_clean = line_str.strip()
    if not line_clean:
        return events
    try:
        obj = json.loads(line_clean)
        if not isinstance(obj, dict):
            return [{"event": "delta", "delta": str(obj)}]

        def parse_tool(payload: dict) -> dict:
            tool_info = payload.get("tool_info")
            tool_name = payload.get("tool_name") or payload.get("tool") or payload.get("name")
            args = payload.get("args") or payload.get("input")
            tool_id = payload.get("tool_id") or payload.get("toolId") or payload.get("id")
            if isinstance(tool_info, dict):
                tool_name = tool_name or tool_info.get("name")
                args = args or tool_info.get("parameters") or tool_info.get("input")
                tool_id = tool_id or tool_info.get("id")
            out = {
                "event": "tool",
                "tool": tool_name,
                "tool_name": tool_name,
                "args": args,
                "tool_input": args,
                "status": payload.get("status") or payload.get("state") or "executing",
            }
            if tool_id:
                out["tool_id"] = str(tool_id)
            return out

        ev_type = obj.get("event") or obj.get("type")

        if ev_type == "init":
            init_obj = obj.get("init")
            cid = obj.get("conversation_id") or (
                init_obj.get("conversation_id") if isinstance(init_obj, dict) else None
            )
            model_val = (
                init_obj.get("model") if isinstance(init_obj, dict) else None
            ) or obj.get("model")
            init_ev = {"event": "init", "conversation_id": cid, "_cli_init_cid": cid}
            if model_val:
                init_ev["model"] = model_val
            events.append(init_ev)

        elif ev_type == "thinking":
            thinking = obj.get("thinking") or obj.get("thought") or obj.get("reasoning_content") or obj.get("thinking_delta") or obj.get("delta")
            if thinking:
                events.append({"event": "thinking", "thinking": thinking})

        elif ev_type in ("tool_call", "tool"):
            events.append(parse_tool(obj))

        elif ev_type == "error":
            error = obj.get("error") or obj.get("message") or "agy generation failed"
            if isinstance(error, dict):
                error = error.get("message") or json.dumps(error, ensure_ascii=False)
            events.append({"event": "error", "error": str(error)})

        elif ev_type == "step_update":
            step = obj.get("step_update") or {}
            if not isinstance(step, dict):
                step = {}
            stype = step.get("step_type")
            if stype == "thinking":
                thinking = step.get("thinking") or step.get("thinking_delta") or step.get("text_delta") or step.get("delta")
                if thinking:
                    events.append({"event": "thinking", "thinking": thinking})
            elif stype == "agent_response":
                delta = step.get("text_delta") or step.get("delta")
                if delta:
                    events.append({"event": "delta", "delta": delta})
                thinking = (
                    step.get("thinking")
                    or step.get("thought")
                    or step.get("reasoning_content")
                    or step.get("thinking_delta")
                )
                if thinking:
                    events.append({"event": "thinking", "thinking": thinking})
                if step.get("usage"):
                    res_ev = {"event": "result", "usage": step["usage"], "status": step.get("state") or "completed"}
                    if step.get("duration_seconds") is not None:
                        res_ev["duration_seconds"] = step["duration_seconds"]
                    events.append(res_ev)
            elif stype in ("tool", "tool_call") or any(key in step for key in ("tool", "tool_name", "tool_info")):
                events.append(parse_tool(step))
            else:
                delta = step.get("text_delta") or step.get("delta")
                if delta:
                    events.append({"event": "delta", "delta": delta})
                thinking = step.get("thinking") or step.get("thought") or step.get("reasoning_content") or step.get("thinking_delta")
                if thinking:
                    events.append({"event": "thinking", "thinking": thinking})

        elif ev_type == "result":
            res = obj.get("result")
            if not isinstance(res, dict):
                res = {}
            usage = res.get("usage") or obj.get("usage")
            status = res.get("status") or obj.get("status") or "completed"
            response = res.get("response")
            cid = res.get("conversation_id") or obj.get("conversation_id")
            model_val = res.get("model") or obj.get("model")
            dur_val = res.get("duration_seconds") or obj.get("duration_seconds")
            thinking = next((payload[key] for payload in (res, obj)
                             for key in ("thinking", "thought", "reasoning_content", "thinking_delta")
                             if payload.get(key)), None)
            if thinking:
                events.append({"event": "thinking", "thinking": thinking})
            result_event = {"event": "result", "usage": usage, "status": status}
            if model_val:
                result_event["model"] = model_val
            if dur_val is not None:
                result_event["duration_seconds"] = dur_val
            if response:
                result_event["response"] = str(response)
            if cid:
                result_event["conversation_id"] = cid
            events.append(result_event)
            if str(status).upper() not in ("SUCCESS", "COMPLETED", "OK", "DONE"):
                error = res.get("error") or obj.get("error") or res.get("response") or f"agy result status: {status}"
                events.append({"event": "error", "error": str(error), "_result_error": True})

        else:
            delta = obj.get("text_delta") or obj.get("delta") or obj.get("text")
            if delta:
                events.append({"event": "delta", "delta": delta})
            thinking = obj.get("thinking") or obj.get("thought") or obj.get("reasoning_content")
            if thinking:
                events.append({"event": "thinking", "thinking": thinking})
            cid = obj.get("conversation_id")
            if cid:
                events.append({"event": "init", "conversation_id": cid})
        records = route_evidence.response_evidence(obj)
        index = (obj.get("step_update", {}).get("step_index") if ev_type == "step_update"
                 and isinstance(obj.get("step_update"), dict) else obj.get("step_index"))
        if ev_type == "result" and isinstance(obj.get("result"), dict):
            index = obj["result"].get("step_index", index)
        if isinstance(index, int) and not isinstance(index, bool) and 0 <= index < (1 << 31):
            for event in events:
                if event.get("event") == "thinking":
                    event["step_index"] = index
        if ev_type == "step_update" and isinstance(obj.get("step_update"), dict):
            if not events:
                events.append({"event": "metadata"})
            events[0]["_step_index"] = obj["step_update"].get("step_index")
            events[0]["_step_type"] = obj["step_update"].get("step_type")
            index = obj["step_update"].get("step_index")
            if isinstance(index, int) and not isinstance(index, bool) and index >= 0:
                for record in records:
                    if record["field"].startswith("step_update."):
                        record["step_indices"] = [index]
        if records:
            if not events:
                events.append({"event": "metadata"})
            events[0]["_response_evidence"] = records
    except json.JSONDecodeError:
        events.append({"event": "delta", "delta": line_str + "\n"})
    return events


async def stream_agy(
    prompt: str,
    model: str | None,
    cwd: str | None = None,
    conversation_id: str | None = None,
    continue_last: bool = False,
    user_id: str = "default",
    effort: str | None = None,
    persist_conversation: bool = True,
    timeout: int | None = None,
    api_connection: chat_request.ApiConnection | None = None,
    fallback_prompt: str | None = None,
    system_append: str | None = None,
    register_injector=None,
    account_id: str | None = None,
    use_armor: bool = False,
    mcp_servers: list[dict[str, Any]] | None = None,
    agy_fast_info: dict[str, Any] | None = None,
):
    """Run agy and yield structured events (dict) as NDJSON or text chunks arrive."""
    turn_timeout = settings.AGY_TIMEOUT if timeout is None else timeout
    target_cwd = file_access.within_allowed(cwd) if cwd else None
    if not target_cwd:
        target_cwd = str(settings.SCRATCH)

    if api_connection is None:
        run_env = agy_homes.agy_environment(account_id=account_id) if account_id else agy_homes.agy_environment()
        agy_home = run_env.get("HOME") or settings.HOME
        updater = state.project_updater
        update_lease = updater.acquire_turn() if updater else None
        try:
            async for event in stream_agy_acp(
                agy_bin=settings.AGY_BIN,
                prompt=prompt,
                fallback_prompt=fallback_prompt,
                model=model,
                target_cwd=target_cwd,
                run_env=run_env,
                scratch_dir=settings.SCRATCH,
                conversation_id=conversation_id,
                user_id=user_id,
                persist_conversation=persist_conversation and settings.AGY_PERSIST_CONVERSATIONS,
                save_conversation_cb=conversation_store.save_conversation_async if (persist_conversation and settings.AGY_PERSIST_CONVERSATIONS) else None,
                route_info_factory=route_evidence.new_route_info,
                route_enricher=lambda info, trace: route_evidence.apply_claude_agy_trace(info, agy_home, trace),
                system_append=system_append,
                update_lease=update_lease,
                timeout=turn_timeout,
                register_injector=register_injector,
                use_armor=use_armor,
                mcp_servers=mcp_servers,
                agy_fast_info=agy_fast_info,
                is_shutting_down=lambda: state.web_turns.shutting_down,
            ):
                yield event
        finally:
            if update_lease:
                update_lease.close()
        return

    effective_cli_prompt = prompt
    if use_armor and effective_cli_prompt and ARMOR_DELIVERY_SEAT not in effective_cli_prompt:
        effective_cli_prompt = f"{ARMOR_DELIVERY_SEAT}\n\n{effective_cli_prompt}"

    argv = _build_argv(
        # The CLI validates its own model id. The relay independently pins the user's
        # actual upstream model; keep the requested model unchanged in turn metadata.
        "gemini-3.1-pro" if api_connection and api_connection.chat_compat else model,
        prompt=effective_cli_prompt,
        conversation_id=conversation_id,
        continue_last=continue_last,
        target_cwd=target_cwd,
        effort=effort,
        timeout=timeout,
    )
    if api_connection:
        argv[1:1] = ["--settings", json.dumps({"modelProvider": "gemini"})]
    route_info = route_evidence.new_route_info(uuid.uuid4().hex, model)
    if use_armor:
        route_info["armor"] = {"enabled": True, "status": "armed_cli", "retries": 0}
    log_dir = tempfile.TemporaryDirectory(prefix="agy-route-", dir=str(settings.SCRATCH))
    log_path = Path(log_dir.name) / "cli.log"
    argv.extend(["--log-file", str(log_path)])
    profile_proxy = None
    update_lease = None
    try:
        updater = state.project_updater
        if updater:
            update_lease = updater.acquire_turn()
        run_env = agy_homes.agy_environment()
        if api_connection:
            run_env = _api_environment(run_env, api_connection)
        profile = "native" if api_connection else run_env.get("AGY_UPSTREAM_PROFILE", "native").lower()
        if profile == "desktop" and model and model != "default":
            # The menu includes native-only models. Use the profile that actually
            # advertised this exact id; never substitute a different model.
            catalog = await account_store.available_models()
            selected = next((item for item in catalog["models"] if item["id"] == model), {})
            profile = selected.get("upstream_profile", profile)
        if profile == "desktop":
            profile_proxy = DesktopProfileProxy(
                run_env.get("CLOUD_CODE_URL", "https://daily-cloudcode-pa.googleapis.com"),
                run_env.get("AGY_DESKTOP_VERSION", "2.22.0"), turn_timeout,
                proxy_url=run_env.get("HTTPS_PROXY", ""),
            )
            run_env["CLOUD_CODE_URL"] = profile_proxy.url
        proc = await task_isolation.start_process(
            *argv,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=target_cwd,
            env=run_env,
        )
    except Exception:
        if update_lease:
            update_lease.close()
        if profile_proxy:
            await asyncio.to_thread(profile_proxy.close)
        log_dir.cleanup()
        yield {"event": "metadata", "route_info": route_info}
        raise
    except BaseException:
        if update_lease:
            update_lease.close()
        if profile_proxy:
            await asyncio.to_thread(profile_proxy.close)
        log_dir.cleanup()
        raise

    assert proc.stdout is not None
    assert proc.stderr is not None
    buffered_line = ""
    stderr_tail = bytearray()
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    deadline = asyncio.get_running_loop().time() + turn_timeout if turn_timeout > 0 else None

    async def _drain_stderr() -> None:
        # Must keep reading stderr concurrently with stdout — if the child fills the
        # pipe buffer and no one reads it, the child blocks on write() and the whole
        # process (including stdout) deadlocks.
        assert proc.stderr is not None
        while True:
            chunk = await proc.stderr.read(4096)
            if not chunk:
                return
            stderr_tail.extend(chunk)
            del stderr_tail[:-4000]

    stderr_task = asyncio.create_task(_drain_stderr())

    async def _reap_process() -> None:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=1)
        except (asyncio.TimeoutError, ProcessLookupError):
            logger.warning("Timed out reaping agy process")

    active_cid, active_cid_ambiguous, observed_steps, response_steps = None, False, set(), set()
    coverage_unknown, current_response_seen = False, False
    pending_result_errors = []

    def _enrich_event(ev: dict) -> dict | None:
        nonlocal active_cid, active_cid_ambiguous, coverage_unknown, current_response_seen
        if ev.pop("_result_error", False):
            pending_result_errors.append(ev)
            return None
        cli_cid = ev.pop("_cli_init_cid", None)
        if isinstance(cli_cid, str):
            if active_cid is not None and active_cid != cli_cid:
                active_cid_ambiguous = True
            else:
                active_cid = cli_cid
        step_index, step_type = ev.pop("_step_index", None), ev.pop("_step_type", None)
        if (isinstance(step_index, int) and not isinstance(step_index, bool) and 0 <= step_index < (1 << 31)
                and isinstance(step_type, str) and step_type in ("agent_response", "tool", "tool_call")):
            observed_steps.add(step_index)
            if step_type == "agent_response":
                response_steps.add(step_index)
        elif step_type == "agent_response":
            coverage_unknown = True
        route_evidence.merge_response_evidence(route_info, ev.pop("_response_evidence", []))
        ev_type = ev.get("event")
        if ev_type == "delta" and step_type == "agent_response" and str(ev.get("delta", "")).strip():
            current_response_seen = True
        if ev_type == "result":
            route_evidence.merge_response_evidence(route_info, route_evidence.request_log_evidence(log_path))
        if ev_type in ("init", "result", "metadata"):
            route_evidence.update_route_coverage(route_info, response_steps, coverage_unknown)
            ev["route_info"] = json.loads(json.dumps(route_info))
        return ev

    stream_error, native_thinking = None, []
    try:
        while True:
            if deadline is None:
                chunk = await proc.stdout.read(1024)
            else:
                remaining = deadline - asyncio.get_running_loop().time()
                if remaining <= 0:
                    raise asyncio.TimeoutError
                chunk = await asyncio.wait_for(proc.stdout.read(1024), timeout=remaining)
            if not chunk:
                break
            text = decoder.decode(chunk)

            if settings.AGY_OUTPUT_FORMAT.strip().lower() == "stream-json":
                buffered_line += text
                lines = buffered_line.split("\n")
                buffered_line = lines.pop()
                for line in lines:
                    parsed_events = _parse_ndjson_line(line)
                    for ev in parsed_events:
                        enriched = _enrich_event(ev)
                        if enriched is None:
                            continue
                        if persist_conversation and enriched.get("event") == "init" and enriched.get("conversation_id") and settings.AGY_PERSIST_CONVERSATIONS:
                            await conversation_store.save_conversation_async(user_id, enriched["conversation_id"])
                        yield enriched
            else:
                yield {"event": "delta", "delta": text}

        text = decoder.decode(b"", final=True)
        if text:
            buffered_line += text

        if buffered_line and buffered_line.strip():
            if settings.AGY_OUTPUT_FORMAT.strip().lower() == "stream-json":
                parsed_events = _parse_ndjson_line(buffered_line)
                for ev in parsed_events:
                    enriched = _enrich_event(ev)
                    if enriched is None:
                        continue
                    if persist_conversation and enriched.get("event") == "init" and enriched.get("conversation_id") and settings.AGY_PERSIST_CONVERSATIONS:
                        await conversation_store.save_conversation_async(user_id, enriched["conversation_id"])
                    yield enriched
            else:
                yield {"event": "delta", "delta": buffered_line}

        if proc.returncode is None:
            if deadline is None:
                await proc.wait()
            else:
                remaining = deadline - asyncio.get_running_loop().time()
                if remaining <= 0:
                    raise asyncio.TimeoutError
                await asyncio.wait_for(proc.wait(), timeout=remaining)
        if proc.returncode not in (0, None):
            err_txt = stderr_tail.decode(errors="replace").strip()
            if api_connection:
                err_txt = "第三方 Gemini API 请求失败，请检查地址、密钥、模型及协议兼容性"
            logger.warning(f"agy exited {proc.returncode}: {err_txt}")
            yield {"event": "error", "error": err_txt or f"antigravity-chat: agy exited with code {proc.returncode}"}

    except asyncio.TimeoutError:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        err_txt = stderr_tail.decode(errors="replace").strip()
        if api_connection:
            err_txt = "第三方 Gemini API 请求超时"
        detail = f" — {err_txt}" if err_txt else ""
        yield {"event": "error", "error": f"antigravity-chat: timed out after {turn_timeout}s{detail}"}
    except Exception as exc:
        stream_error = exc
    finally:
        stderr_task.cancel()
        try:
            await stderr_task
        except (asyncio.CancelledError, Exception):
            pass
        try:
            await _reap_process()
            route_evidence.merge_response_evidence(route_info, route_evidence.request_log_evidence(log_path))
            if run_env.get("HOME") and active_cid and not active_cid_ambiguous and observed_steps:
                try:
                    records = await asyncio.to_thread(read_session_models, run_env["HOME"], active_cid, observed_steps)
                    route_evidence.merge_response_evidence(route_info, records)
                except Exception:
                    logger.warning("Could not read agy response metadata")
                if response_steps:
                    try:
                        native_thinking = await asyncio.to_thread(read_session_thinking, run_env["HOME"],
                                                                  active_cid, response_steps, observed_steps)
                    except Exception:
                        logger.warning("Could not read agy thinking metadata")
        finally:
            try:
                if profile_proxy:
                    await asyncio.to_thread(profile_proxy.close)
            finally:
                if update_lease:
                    update_lease.close()
                log_dir.cleanup()
    for event in pending_result_errors:
        historical = None
        if (stream_error is None and proc.returncode == 0 and current_response_seen
                and run_env.get("HOME") and active_cid and not active_cid_ambiguous and response_steps):
            try:
                historical = await asyncio.to_thread(read_session_historical_error, run_env["HOME"],
                                                    active_cid, observed_steps, response_steps, event["error"])
            except Exception:
                logger.warning("Could not verify aggregate error scope")
        if historical:
            yield {"event": "notice", "scope": "historical", "step_index": historical["step_index"],
                   "detail": historical["error"]}
        else:
            yield event
    for event in native_thinking:
        yield event
    route_evidence.update_route_coverage(route_info, response_steps, coverage_unknown)
    yield {"event": "metadata", "route_info": json.loads(json.dumps(route_info))}
    if stream_error is not None:
        raise stream_error
