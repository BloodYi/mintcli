# MintCLI 共享内存

适用于使用 systemd 和 cgroup v2 的 Linux VPS。主服务、Antigravity 桥、CLI 自动更新服务以及按需创建的 Claude 和 CLI 更新进程共用 `mintcli.slice`。每个服务都可以使用池中剩余的全部额度，内存按需分配。

任务单独限额。主服务启动的进程（各家 CLI、它们的工具、终端）合计最多使用共享上限的六分之五，桥启动的进程也是如此，每个独立运行的 Claude 进程同样受这个上限约束。任务用满自己的额度时，系统只终止任务中占用最多的进程，主服务和桥继续运行。

几组任务同时运行时，合计仍可能用满共享上限。因此主服务和桥各有一份保底内存（共享上限的十二分之一，`MemoryMin`），任务不会把它们挤到交换空间；需要终止进程时，任务也总是先于主服务和桥。

在新部署或升级的服务器上，从仓库或服务端发布包根目录执行一次安装命令。

```sh
sudo sh docs/systemd/install.sh
```

安装程序将生成器复制到 `/etc/systemd/system-generators/`，重新加载 systemd，并同步已在共享组内运行的服务上限。安装程序不会重启应用。升级旧版本时，在任务结束后重启主服务和桥接服务，使新进程启动参数生效。如果某个服务原先位于其他组，它也会在下次启动时加入共享组。

每次开机和执行 `systemctl daemon-reload` 时，生成器根据 `/proc/meminfo` 的 `MemTotal` 计算约 75% 的共享上限。可见内存至少 4 GiB 时按最接近的 1 GiB 取整，512 MiB 至 4 GiB 以下按 128 MiB 取整，更小的机器按 1 MiB 取整。调整 VPS 配置后，重启系统会自动重新计算。在线调整内存后可再次运行安装命令，同步正在运行的控制组。

| VPS 内存 | 共享上限示例 | 每组任务最多 | 主服务和桥各保底 |
| --- | --- | --- | --- |
| 2 GiB | 1.5 GiB | 1.25 GiB | 128 MiB |
| 4 GiB | 3 GiB | 2.5 GiB | 256 MiB |
| 8 GiB | 6 GiB | 5 GiB | 512 MiB |
| 16 GiB | 12 GiB | 10 GiB | 1 GiB |
| 32 GiB | 24 GiB | 20 GiB | 2 GiB |

用以下命令检查结果。主服务与桥的 `MemoryMax` 应为 `infinity`，`EffectiveMemoryMax` 应与共享组上限相同，除非上级控制组限制更低。

```sh
systemctl show mintcli.slice mintcli.service mintcli-antigravity.service -p Id -p MemoryMax -p EffectiveMemoryMax
cat /sys/fs/cgroup/mintcli.slice/memory.max
cat /sys/fs/cgroup/mintcli.slice/mintcli.service/tasks/memory.max
cat /sys/fs/cgroup/mintcli.slice/mintcli.service/main/memory.min
systemd-cgls /mintcli.slice
```

任务的额度在服务启动时生效，需要 systemd 254 或更新版本。`systemd-cgls` 中，主服务和桥各自位于 `main`，它们启动的进程位于 `tasks`。更旧的 systemd 上没有这两个分组，任务仍与服务共用上限。所有内存上限都由这个生成器写入，不要在其他 drop-in 里再设一份。

共享组保留原有的交换空间和进程数量设置。同一组任务争用内存时，一个任务可能占满这一组的额度，触及上限时系统会终止占用最多的任务进程。
