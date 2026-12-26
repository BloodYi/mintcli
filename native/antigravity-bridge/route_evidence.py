"""Collects proof of which model really answered a turn, from what the CLI and its logs report."""
from __future__ import annotations

import logging
import os
import re
import urllib.parse
from pathlib import Path

from agy_metadata import read_acp_session_evidence
import bridge_settings as settings

logger = logging.getLogger("antigravity-chat")

_RETURNED_MODEL_FIELDS = {"modelVersion", "model_version", "responseModel", "response_model"}
_RESPONSE_ID_FIELDS = {"responseId", "response_id", "ResponseID"}


def new_route_info(request_id: str | None = None, requested_model: str | None = None) -> dict:
    return {"request_id": request_id, "requested_model": requested_model,
            "cli_config_model": None, "cli_reported_model": None, "returned_models": [], "returned_model_fulls": [],
            "response_ids": [], "upstream_urls": [], "trace_ids": [],
            "observed_step_indices": [], "model_step_indices": [], "uncovered_step_indices": [], "coverage_unknown": False,
            "evidence": [], "status": "unavailable"}


def _metadata_url(value: str) -> str | None:
    """Keep only the endpoint; never expose URL credentials or query values."""
    try:
        url = urllib.parse.urlsplit(value)
        if url.scheme not in ("http", "https") or not url.hostname:
            return None
        host = f"[{url.hostname}]" if ":" in url.hostname else url.hostname
        if url.port:
            host += f":{url.port}"
        return urllib.parse.urlunsplit((url.scheme, host, url.path, "", ""))
    except ValueError:
        return None


def response_evidence(obj: dict) -> list[dict]:
    """Read explicit metadata containers, never response text, tools or configuration."""
    kind = obj.get("event") or obj.get("type") or "metadata"
    if kind not in ("init", "result", "step_update", "metadata", "response_metadata"):
        return []
    scopes = [("", obj)]
    for name in (("init",) if kind == "init" else ("result", "step_update", "metadata")):
        if isinstance(obj.get(name), dict):
            scopes.append((name + ".", obj[name]))
    records = []
    for prefix, payload in scopes:
        containers = [(prefix, payload)]
        if kind != "init" and isinstance(payload.get("response_metadata"), dict):
            containers.append((prefix + "response_metadata.", payload["response_metadata"]))
        for field_prefix, data in containers:
            allowed = {"model"} if kind == "init" else (
                _RETURNED_MODEL_FIELDS | _RESPONSE_ID_FIELDS | {"response_model_full", "responseModelFull", "traceId", "trace_id", "upstream_url"}
                | ({"model"} if kind in ("result", "step_update") else set()))
            for key in sorted(allowed):
                value = data.get(key)
                if not isinstance(value, str) or not value.strip():
                    continue
                if key == "upstream_url":
                    value = _metadata_url(value)
                    if not value:
                        continue
                records.append({"field": field_prefix + key, "value": value,
                                "source": "cli_" + kind})
    return records


def merge_response_evidence(info: dict, records: list[dict]) -> None:
    for record in records:
        if record in info["evidence"]:
            continue
        info["evidence"].append(record)
        key, value = record["field"].rsplit(".", 1)[-1], record["value"]
        if key in _RETURNED_MODEL_FIELDS and value not in info["returned_models"]:
            info["returned_models"].append(value)
        elif key in ("response_model_full", "responseModelFull") and value not in info["returned_model_fulls"]:
            info["returned_model_fulls"].append(value)
        elif key in _RESPONSE_ID_FIELDS and value not in info["response_ids"]:
            info["response_ids"].append(value)
        elif key == "model":
            target = "cli_config_model" if record["source"] == "cli_init" else "cli_reported_model"
            info[target] = value
        elif key in ("traceId", "trace_id", "Trace"):
            if value not in info["trace_ids"]:
                info["trace_ids"].append(value)
        elif key in ("upstream_url", "URL"):
            if value not in info["upstream_urls"]:
                info["upstream_urls"].append(value)
    count = max(len(info["returned_models"]), len(info["returned_model_fulls"]))
    info["status"] = "conflict" if count > 1 else "available" if count else "unavailable"


def update_route_coverage(info: dict, response_steps: set[int], coverage_unknown: bool = False) -> None:
    fields = _RETURNED_MODEL_FIELDS | {"response_model_full", "responseModelFull"}
    covered = {index for record in info["evidence"] if record["field"].rsplit(".", 1)[-1] in fields
               for index in record.get("step_indices", []) if index in response_steps}
    info["observed_step_indices"] = sorted(response_steps)
    info["model_step_indices"] = sorted(covered)
    info["uncovered_step_indices"] = sorted(response_steps - covered)
    info["coverage_unknown"] = coverage_unknown
    info["model_conflict"] = max(len(info["returned_models"]), len(info["returned_model_fulls"])) > 1
    if info["status"] in ("available", "conflict") and (coverage_unknown or info["uncovered_step_indices"]):
        info["status"] = "partial"


def request_log_evidence(log_path: Path) -> list[dict]:
    records = []
    try:
        with log_path.open(errors="replace") as log_file:
            for line in log_file:
                # Unverified log layouts stay unavailable; never scan arbitrary text.
                match = re.fullmatch(r"\[streamGenerateContent\] ResponseID: ([A-Za-z0-9._:-]{1,200})\s*", line)
                if match:
                    records.append({"field": "log.ResponseID", "value": match[1], "source": "request_log"})
    except OSError:
        pass
    return records


def apply_claude_agy_trace(info: dict, agy_home: str | None, trace: dict) -> None:
    log_records = []
    for value in trace.get("response_ids") or []:
        if isinstance(value, str) and value.strip():
            log_records.append({"field": "log.ResponseID", "value": value.strip(), "source": "agy_acp_log"})
    for value in trace.get("trace_ids") or []:
        if isinstance(value, str) and value.strip():
            log_records.append({"field": "log.Trace", "value": value.strip(), "source": "agy_acp_log"})
    for value in trace.get("upstream_urls") or []:
        if isinstance(value, str):
            url = _metadata_url(value.strip())
            if url:
                log_records.append({"field": "log.URL", "value": url, "source": "agy_acp_log"})
    if log_records:
        merge_response_evidence(info, log_records)

    session_ids: list[str] = []
    for value in [*(info.get("acp_session_ids") or []), *(trace.get("session_ids") or [])]:
        if isinstance(value, str) and value.strip() and value.strip() not in session_ids:
            session_ids.append(value.strip())
    if session_ids:
        info["acp_session_ids"] = session_ids

    if not agy_home or not session_ids:
        return

    model_fields = _RETURNED_MODEL_FIELDS | {"response_model_full", "responseModelFull"}
    single_response_steps: set[int] = set()
    coverage_unknown = False
    any_uncovered = False
    for sid in session_ids:
        try:
            result = read_acp_session_evidence(agy_home, sid)
        except Exception:
            logger.warning("Could not read claude_agy response metadata")
            coverage_unknown = True
            continue
        records = result["records"]
        if records:
            merge_response_evidence(info, records)
        resp_steps = result["response_steps"]
        if result["coverage_unknown"]:
            coverage_unknown = True
        if len(session_ids) == 1:
            single_response_steps = resp_steps
        else:
            covered = {
                index
                for record in records
                if record["field"].rsplit(".", 1)[-1] in model_fields
                for index in record.get("step_indices", [])
                if index in resp_steps
            }
            if resp_steps - covered:
                any_uncovered = True

    count = max(len(info["returned_models"]), len(info["returned_model_fulls"]))
    info["status"] = "conflict" if count > 1 else "available" if count else "unavailable"
    if len(session_ids) == 1:
        update_route_coverage(info, single_response_steps, coverage_unknown)
    else:
        update_route_coverage(info, set(), coverage_unknown or any_uncovered)


def claude_agy_candidate_homes() -> list[str]:
    homes = [settings.HOME]
    runtime_home = os.getenv("AGY_RUNTIME_HOME")
    if runtime_home:
        resolved = str(Path(runtime_home).expanduser().resolve())
        if resolved not in homes:
            homes.append(resolved)
    return homes
