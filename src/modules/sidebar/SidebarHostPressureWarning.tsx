import { AlertTriangle } from 'lucide-react';

import { OPEN_HOST_RESOURCES_EVENT } from '@/shared/constants';
import { useHostResources } from '@/shared/hooks/useHostResources';

/**
 * Displays a compact host CPU/Memory/Disk pressure warning banner in the sidebar
 * whenever system load crosses elevated or critical thresholds.
 */
export default function SidebarHostPressureWarning() {
  const { snapshot } = useHostResources();

  if (!snapshot || snapshot.pressure === 'normal') {
    return null;
  }

  const isCritical = snapshot.pressure === 'critical';
  const headline = snapshot.warnings[0]
    || `宿主机负载偏高 (MEM ${Math.round(snapshot.memory.usedPercent)}%, CPU ${snapshot.cpu.usagePercent}%)`;

  return (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new Event(OPEN_HOST_RESOURCES_EVENT))}
      className={`mx-3 mb-2 flex w-[calc(100%-1.5rem)] items-start gap-2 rounded-lg border px-2.5 py-2 text-left text-[11px] transition-colors ${
        isCritical
          ? 'border-red-500/40 bg-red-500/10 text-red-700 hover:bg-red-500/15 dark:text-red-300'
          : 'border-amber-500/40 bg-amber-500/10 text-amber-800 hover:bg-amber-500/15 dark:text-amber-200'
      }`}
      title="点击查看宿主机 CPU / 内存 / 磁盘与进程详情"
    >
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="font-semibold">
          {isCritical ? '宿主机资源告警' : '宿主机资源偏高'}
        </div>
        <p className="mt-0.5 line-clamp-2 opacity-90">{headline}</p>
      </div>
    </button>
  );
}
