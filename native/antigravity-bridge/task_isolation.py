"""Gives the CLI processes the bridge starts a memory group of their own.

They used to share one limit with the bridge, so a task that used it up could take the bridge down too.
Now such a task is stopped at its own, lower limit, and before the bridge if the shared one is reached.

Tasks enter the delegated group before exec. The sweep covers other launchers.

It needs the setup in docs/systemd: the service's group is delegated to the bridge, which runs in its `main`
group, and MINTCLI_TASK_MEMORY_MAX holds the limit. Anywhere else it does nothing. The mintcli server does the
same for its own processes in server/modules/system/task-isolation.service.ts.
"""
from __future__ import annotations

import asyncio
import logging
import os
import shutil
from pathlib import Path
from typing import Any

logger = logging.getLogger("antigravity-chat")

BRIDGE_GROUP = "main"
TASK_GROUP = "tasks"
# When memory runs out, the kernel stops the process with the most points first: the memory it uses, plus this
# many thousandths of all there is. Prefer tasks under pressure at the shared limit.
TASK_OOM_SCORE = "1000"
# `start_process` has a process moved at once. This is for whatever was started in another way.
SWEEP_SECONDS = 5
CGROUP_ROOT = Path("/sys/fs/cgroup")
PROC_ROOT = Path("/proc")

# Set to have the processes in the bridge's group moved now; None as long as nothing is moved at all.
_membership: str | None = None
_wake: asyncio.Event | None = None
_reported: set[int | None] = set()


def task_memory_max() -> str:
    """The limit for tasks as cgroups write it, `10240M` for example; empty when there is none."""
    return os.getenv("MINTCLI_TASK_MEMORY_MAX", "").strip()


def _report(problem: OSError) -> None:
    """Log a problem that is not just a process that ended. It would come back with every one, so do it once."""
    if isinstance(problem, (FileNotFoundError, ProcessLookupError)) or problem.errno in _reported:
        return
    _reported.add(problem.errno)
    logger.warning("A task shares the memory limit of the bridge: %s", problem)


async def start_process(*command: str, **options: Any) -> asyncio.subprocess.Process:
    """Use this for everything the bridge starts, in place of `asyncio.create_subprocess_exec`."""
    if _membership and Path(command[0]).name != "systemd-run" and shutil.which(
        command[0], path=(options.get("env") or os.environ).get("PATH")
    ):
        enter = 'set -e; echo 1000 > /proc/self/oom_score_adj; echo 0 > "$1"; shift; exec "$@"'
        command = ("/bin/sh", "-c", enter, "mintcli-task", _membership, *command)
    process = await asyncio.create_subprocess_exec(*command, **options)
    if _wake is not None:
        _wake.set()
    return process


def stop_before_the_bridge(pid: int) -> None:
    """Let the kernel stop this process, and what it starts, before the bridge."""
    try:
        (PROC_ROOT / str(pid) / "oom_score_adj").write_text(TASK_OOM_SCORE)
    except OSError as problem:
        _report(problem)


def prepare_task_group() -> Path | None:
    """Make the group for tasks and return the service's group, or None when tasks stay where they are."""
    limit = task_memory_max()
    if not limit:
        return None
    try:
        own = next(line[3:] for line in (PROC_ROOT / "self" / "cgroup").read_text().splitlines() if line.startswith("0::"))
        if Path(own).name != BRIDGE_GROUP:
            raise OSError(f"the bridge runs in {own}")
        unit = (CGROUP_ROOT / own.lstrip("/")).parent
        (unit / "cgroup.subtree_control").write_text("+memory +pids")
        (unit / TASK_GROUP).mkdir(exist_ok=True)
        (unit / TASK_GROUP / "memory.max").write_text(limit)
    except (OSError, StopIteration) as exc:
        logger.warning("Tasks share the memory limit of the bridge: %s", exc)
        return None
    return unit


def _name(pid: str) -> str:
    try:
        return (PROC_ROOT / pid / "comm").read_text().strip()
    except OSError:
        return ""  # It has ended.


def move_tasks(unit: Path) -> None:
    """Move every process that the bridge started out of the bridge's group.

    A process can start another one before it is moved, which then stays behind, so this looks again until it
    finds nothing new.
    """
    seen = {str(os.getpid())}
    try:
        while found := set((unit / BRIDGE_GROUP / "cgroup.procs").read_text().split()) - seen:
            seen |= found
            for pid, name in [(pid, _name(pid)) for pid in found]:
                stop_before_the_bridge(int(pid))
                if name == "systemd-run":
                    continue  # systemd moves it to a group of its own; it must not be taken out of that again.
                try:
                    (unit / TASK_GROUP / "cgroup.procs").write_text(pid)
                except OSError as problem:
                    _report(problem)
    except OSError as problem:
        _report(problem)


async def keep_tasks_apart() -> None:
    """Runs for as long as the bridge does."""
    global _wake, _membership
    unit = prepare_task_group()
    if unit is None:
        return
    if CGROUP_ROOT == Path("/sys/fs/cgroup"):
        _membership = str(unit / TASK_GROUP / "cgroup.procs")
    _wake = asyncio.Event()
    try:
        while True:
            _wake.clear()
            # In a thread, because everything the bridge does would wait for the kernel otherwise.
            await asyncio.to_thread(move_tasks, unit)
            try:
                await asyncio.wait_for(_wake.wait(), SWEEP_SECONDS)
            except asyncio.TimeoutError:
                pass
    finally:
        _membership = None
        _wake = None
