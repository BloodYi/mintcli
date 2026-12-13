# MintCLI 共享内存

适用于使用 systemd 和 cgroup v2 的 Linux VPS。主服务、Antigravity 桥、CLI 自动更新服务以及按需创建的 Claude 和 CLI 更新进程共用 `mintcli.slice`。每个服务都可以使用池中剩余的全部额度，内存按需分配。

在新部署或升级的服务器上，从仓库或服务端发布包根目录执行一次安装命令。

```sh
sudo sh docs/systemd/install.sh
```

安装程序将生成器复制到 `/etc/systemd/system-generators/`，重新加载 systemd，并同步已在共享组内运行的服务上限。安装程序不会重启应用。升级旧版本时，在任务结束后重启主服务和桥接服务，使新进程启动参数生效。如果某个服务原先位于其他组，它也会在下次启动时加入共享组。

每次开机和执行 `systemctl daemon-reload` 时，生成器根据 `/proc/meminfo` 的 `MemTotal` 计算约 75% 的共享上限。可见内存至少 4 GiB 时按最接近的 1 GiB 取整，512 MiB 至 4 GiB 以下按 128 MiB 取整，更小的机器按 1 MiB 取整。调整 VPS 配置后，重启系统会自动重新计算。在线调整内存后可再次运行安装命令，同步正在运行的控制组。

| VPS 内存 | 共享上限示例 |
| --- | --- |
| 2 GiB | 1.5 GiB |
| 4 GiB | 3 GiB |
| 8 GiB | 6 GiB |
| 16 GiB | 12 GiB |
| 32 GiB | 24 GiB |

用以下命令检查结果。主服务与桥的 `MemoryMax` 应为 `infinity`，`EffectiveMemoryMax` 应与共享组上限相同，除非上级控制组限制更低。

```sh
systemctl show mintcli.slice mintcli.service mintcli-antigravity.service -p Id -p MemoryMax -p EffectiveMemoryMax
cat /sys/fs/cgroup/mintcli.slice/memory.max
systemd-cgls /mintcli.slice
```

共享组保留原有的交换空间和进程数量设置。多个任务争用内存时，一个任务可能占用整个池，触及总上限可能导致组内进程被系统终止。
