#!/bin/sh
# Install outside the checkout so a subsequent release can replace it safely.
set -eu
cd "$(dirname "$0")"
install -Dm755 mintcli-memory-generator /etc/systemd/system-generators/mintcli-memory-generator
# Remove only the previous MintCLI 12 GiB example and its matching live override.
old=/etc/systemd/system/mintcli.slice.d/zzzz-shared-memory.conf
live=/run/systemd/system.control/mintcli.slice.d/50-MemoryMax.conf
if printf '[Slice]\nMemoryMax=12G\n' | cmp -s - "$old"; then
    rm -f "$old"
    if grep -qx 'MemoryMax=12884901888' "$live" 2>/dev/null; then
        rm -f "$live"
    fi
fi
systemctl daemon-reload
# Reloading unit metadata alone can leave a running cgroup on the old limit.
for unit in mintcli.slice mintcli.service mintcli-antigravity.service mintcli-cli-autoupdate.service; do
    group=$(systemctl show "$unit" -p ControlGroup --value 2>/dev/null || :)
    case "$group" in /mintcli.slice|/mintcli.slice/*) ;; *) continue ;; esac
    for property in MemoryMin:memory.min MemoryMax:memory.max MemoryHigh:memory.high MemorySwapMax:memory.swap.max; do
        file=/sys/fs/cgroup$group/${property#*:}
        [ -f "$file" ] || continue
        value=$(systemctl show "$unit" -p "${property%:*}" --value)
        [ "$value" != infinity ] || value=max
        if [ "$(cat "$file")" != "$value" ]; then
            printf '%s\n' "$value" >"$file"
        fi
    done
    printf '%s %s\n' "$unit" "$(cat "/sys/fs/cgroup$group/memory.max")"
done
