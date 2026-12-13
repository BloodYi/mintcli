# MintCLI 共享内存上限

适用于已将主服务、Antigravity 桥和任务进程放入 `mintcli.slice` 的 systemd 主机。该配置将它们合计可用的内存上限设为 12 GiB，保留各子服务的独立限制。系统按需分配内存。

在仓库根目录执行以下命令即可持久化配置，并让当前运行的服务立即使用新上限。

```sh
sudo install -Dm644 docs/systemd/mintcli.slice.d/zzzz-shared-memory.conf /etc/systemd/system/mintcli.slice.d/zzzz-shared-memory.conf
sudo systemctl daemon-reload
sudo systemctl set-property --runtime mintcli.slice MemoryMax=12G
systemctl show mintcli.slice -p MemoryCurrent -p MemoryMax
cat /sys/fs/cgroup/mintcli.slice/memory.max
```

在 cgroup v2 主机上，最后一行应输出 `12884901888`。可用 `systemd-cgls /mintcli.slice` 查看共享上限覆盖的进程。
