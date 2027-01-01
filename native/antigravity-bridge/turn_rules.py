"""Puts the Armor and TRANS-AM rule files into a CLI home for as long as a turn there needs them."""
from __future__ import annotations

from pathlib import Path

from armor_engine import sync_armor_hooks, sync_armor_rules
import route_evidence

_active_armor_turns: dict[str, int] = {}
_armor_cleanup_deferred: set[str] = set()


def _resolve_home_key(home_path: str | None) -> str:
    if not home_path:
        return ""
    try:
        return str(Path(home_path).expanduser().resolve())
    except Exception:
        return str(home_path)


def sync_armor_rules_concurrency_safe(
    enabled: bool,
    *,
    target_cwd: str | None,
    agy_home: str | None,
    sync_rule_file: bool = True,
) -> str:
    """Sync 00-armor.md and L2 hooks.json without deleting files still used by another active Armor turn."""
    home_key = _resolve_home_key(agy_home)
    if enabled:
        if home_key:
            _active_armor_turns[home_key] = _active_armor_turns.get(home_key, 0) + 1
            _armor_cleanup_deferred.discard(home_key)
        sync_armor_hooks(True, agy_home=agy_home)
        if sync_rule_file:
            sync_armor_rules(True, target_cwd=target_cwd, agy_home=agy_home)
        return home_key

    # Always keep target_cwd clean; only clean homes with zero active Armor turns.
    candidates = [agy_home, *route_evidence.claude_agy_candidate_homes()]
    idle_homes: list[str] = []
    for candidate in candidates:
        ckey = _resolve_home_key(candidate)
        if not ckey:
            continue
        if _active_armor_turns.get(ckey, 0) > 0:
            _armor_cleanup_deferred.add(ckey)
        elif ckey not in idle_homes:
            idle_homes.append(ckey)
    sync_armor_rules(False, target_cwd=target_cwd, agy_home=None, extra_homes=idle_homes)
    sync_armor_hooks(False, agy_home=None, extra_homes=idle_homes)
    return ""


def release_armor_turn_home(home_key: str) -> None:
    if not home_key:
        return
    remaining = _active_armor_turns.get(home_key, 1) - 1
    if remaining > 0:
        _active_armor_turns[home_key] = remaining
        return
    _active_armor_turns.pop(home_key, None)
    if home_key in _armor_cleanup_deferred:
        _armor_cleanup_deferred.discard(home_key)
        sync_armor_rules(False, target_cwd=None, agy_home=home_key)
        sync_armor_hooks(False, agy_home=home_key)


_active_transam_turns: dict[str, int] = {}
_transam_cleanup_deferred: set[str] = set()


def sync_transam_rules_concurrency_safe(*args, **kwargs) -> str:
    return ""


def release_transam_turn_home(home_key: str) -> None:
    return None
