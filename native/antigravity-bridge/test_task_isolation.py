"""Tasks get a memory group of their own, but only where systemd set one up."""
from __future__ import annotations

import asyncio
import errno
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import task_isolation


class TaskIsolationTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.own = str(os.getpid())

    def kernel(self, group: str, pids: list[str], limit: str) -> Path:
        """Plain files in place of the kernel's: what the bridge writes there can be read back."""
        main = self.root / "cgroup" / group.lstrip("/")
        main.mkdir(parents=True)
        (main / "cgroup.procs").write_text("\n".join(pids) + "\n")
        for pid in ["self", *pids]:
            (self.root / "proc" / pid).mkdir(parents=True, exist_ok=True)
        for pid in pids:
            (self.root / "proc" / pid / "oom_score_adj").write_text("0")
        (self.root / "proc" / "self" / "cgroup").write_text(f"0::{group}\n")
        for item in (
            patch.object(task_isolation, "CGROUP_ROOT", self.root / "cgroup"),
            patch.object(task_isolation, "PROC_ROOT", self.root / "proc"),
            patch.dict(os.environ, {"MINTCLI_TASK_MEMORY_MAX": limit}),
            patch.object(task_isolation, "_reported", set()),
        ):
            item.start()
            self.addCleanup(item.stop)
        return main.parent

    def run_for_a_moment(self, meanwhile=None) -> None:
        async def run():
            keeper = asyncio.create_task(task_isolation.keep_tasks_apart())
            await asyncio.sleep(0.05)
            if meanwhile:
                await meanwhile()
                await asyncio.sleep(0.05)
            keeper.cancel()
            await asyncio.gather(keeper, return_exceptions=True)
        asyncio.run(run())

    def on_join(self, unit: Path, joins) -> None:
        """Let a test decide what happens when a process joins the group for tasks."""
        write_text = Path.write_text

        def write(path, text, *args, **kwargs):
            if path == unit / "tasks" / "cgroup.procs":
                joins(text)
            return write_text(path, text, *args, **kwargs)
        item = patch.object(Path, "write_text", write)
        item.start()
        self.addCleanup(item.stop)

    def score(self, pid: str) -> str:
        return (self.root / "proc" / pid / "oom_score_adj").read_text()

    def test_tasks_move_and_the_bridge_stays(self):
        unit = self.kernel("/mintcli.slice/mintcli-antigravity.service/main", [self.own, "41"], "10240M")
        self.run_for_a_moment()
        self.assertEqual((unit / "cgroup.subtree_control").read_text(), "+memory +pids")
        self.assertEqual((unit / "tasks" / "memory.max").read_text(), "10240M")
        self.assertEqual((unit / "tasks" / "cgroup.procs").read_text(), "41")
        self.assertEqual((self.score("41"), self.score(self.own)), ("1000", "0"))

    def test_a_process_started_later_moves_at_once(self):
        unit = self.kernel("/mintcli.slice/mintcli-antigravity.service/main", [self.own], "1G")

        async def start():
            self.assertFalse((unit / "tasks" / "cgroup.procs").exists())
            (self.root / "proc" / "42").mkdir()
            (unit / "main" / "cgroup.procs").write_text(f"{self.own}\n42\n")
            process = await task_isolation.start_process(sys.executable, "-c", "")
            await process.wait()
        self.run_for_a_moment(start)
        self.assertEqual((unit / "tasks" / "cgroup.procs").read_text(), "42")
        self.assertEqual(self.score("42"), "1000")

    def test_a_process_that_another_one_starts_meanwhile_does_not_stay_behind(self):
        unit = self.kernel("/mintcli.slice/mintcli-antigravity.service/main", ["41", "42"], "1G")
        listed = unit / "main" / "cgroup.procs"
        listed.write_text("41\n")
        joined = []

        def joins(pid):
            joined.append(pid)
            listed.write_text("42\n" if pid == "41" else "")
        self.on_join(unit, joins)
        self.run_for_a_moment()
        self.assertEqual(joined, ["41", "42"])

    def test_a_process_that_systemd_moves_is_left_to_systemd(self):
        unit = self.kernel("/mintcli.slice/mintcli-antigravity.service/main", ["41", "42"], "1G")
        (self.root / "proc" / "42" / "comm").write_text("systemd-run\n")
        self.run_for_a_moment()
        self.assertEqual((unit / "tasks" / "cgroup.procs").read_text(), "41")
        self.assertEqual(self.score("42"), "1000")

    def test_processes_that_cannot_be_moved_are_reported_once_and_the_others_still_move(self):
        unit = self.kernel("/mintcli.slice/mintcli-antigravity.service/main", ["41", "42", "43", "44"], "1G")

        def joins(pid):
            if pid in ("41", "42"):
                raise OSError(errno.EBUSY, "Device or resource busy")
            if pid == "43":
                raise ProcessLookupError(errno.ESRCH, "No such process")
        self.on_join(unit, joins)
        with self.assertLogs(task_isolation.logger, "WARNING") as logs:
            self.run_for_a_moment()
        self.assertEqual([record.getMessage() for record in logs.records],
                         ["A task shares the memory limit of the bridge: [Errno 16] Device or resource busy"])
        self.assertEqual((unit / "tasks" / "cgroup.procs").read_text(), "44")

    def test_nothing_happens_without_the_systemd_setup(self):
        for group, limit in (("/a.slice/b.service/main", ""), ("/a.slice/c.service", "10240M")):
            with self.subTest(group=group):
                unit = self.kernel(group, [str(40 + len(limit))], limit)
                self.run_for_a_moment()
                self.assertFalse((unit / "tasks").exists())
                self.assertFalse((unit / "cgroup.subtree_control").exists())
                self.assertEqual(self.score(str(40 + len(limit))), "0")


if __name__ == "__main__":
    unittest.main()
