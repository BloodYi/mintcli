import { useCallback, useEffect, useState } from 'react';
import { api, readApiJson } from '@/shared/api';

export type ArmorStatus = {
  installed: boolean;
  plugin_dir: string;
  repo: string;
  repo_url: string;
  installed_version: string | null;
  installed_commit: string | null;
  latest_version: string | null;
  latest_commit: string | null;
  release_url: string | null;
  update_available: boolean;
  last_checked_at: string | null;
  last_updated_at: string | null;
  last_error: string | null;
};

export function useArmorStatus(enabled = true) {
  const [status, setStatus] = useState<ArmorStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await api.antigravity.armorStatus();
      if (!res.ok) return;
      const data = await readApiJson<ArmorStatus>(res);
      setStatus(data);
      setError(null);
    } catch {
      // Non-fatal: bridge may still be starting up.
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
  }, [enabled, refresh]);

  const checkUpdate = useCallback(async () => {
    setChecking(true);
    setMessage(null);
    setError(null);
    try {
      const res = await api.antigravity.armorCheckUpdate();
      const data = await readApiJson<ArmorStatus & { ok?: boolean }>(res);
      setStatus(data);
      if (data.ok === false || data.last_error) {
        setError(data.last_error || '检查更新失败');
      } else if (data.update_available) {
        setMessage(`发现新版本 ${data.latest_version ? `v${data.latest_version}` : data.latest_commit || ''}`);
      } else {
        setMessage(`已是最新 (${data.installed_version ? `v${data.installed_version}` : ''}${data.installed_commit ? ` · ${data.installed_commit}` : ''})`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '检查更新失败');
    } finally {
      setChecking(false);
    }
  }, []);

  const runUpdate = useCallback(async (force = false) => {
    setUpdating(true);
    setMessage(null);
    setError(null);
    try {
      const res = await api.antigravity.armorUpdate({ force });
      const data = await readApiJson<{
        ok?: boolean;
        updated?: boolean;
        rolled_back?: boolean;
        current_version?: string;
        error?: string;
        status?: ArmorStatus;
      }>(res);
      if (data.status) setStatus(data.status);
      if (!data.ok) {
        setError(data.error || (data.rolled_back ? '验证失败已自动回滚' : '更新失败'));
      } else if (data.updated) {
        setMessage(`已更新至 v${data.current_version || data.status?.installed_version || ''}`);
      } else {
        setMessage(`已是最新版本 (v${data.current_version || data.status?.installed_version || ''})`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新失败');
    } finally {
      setUpdating(false);
    }
  }, []);

  return {
    status,
    checking,
    updating,
    message,
    error,
    refresh,
    checkUpdate,
    runUpdate,
  };
}
