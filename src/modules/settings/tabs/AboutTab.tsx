import { APP_VERSION } from '@/shared/constants';
import { formatAppVersion } from '@/shared/utils';

/** Used by Settings to identify the customized mintcli distribution and its license. */
export default function AboutTab() {
  return <div className="space-y-4">
    <h2 className="text-xl font-semibold">mintcli <span className="text-sm text-muted-foreground">v{formatAppVersion(APP_VERSION)}</span></h2>
    <p className="text-sm text-muted-foreground">Codex、Claude、Cursor、OpenCode、Antigravity 与第三方 API 的统一工作台。</p>
    <p className="text-sm text-muted-foreground">独立维护的修改版，不检查也不接收原项目的更新。</p>
    {/* Appropriate Legal Notices: the AGPL-3.0 §7(b) attribution required by the original project's license must stay visible. */}
    <section aria-label="来源与许可" className="space-y-1 rounded-lg border border-border/60 bg-muted/30 p-3 text-xs text-muted-foreground">
      <p>mintcli 是在 CloudCLI UI (https://github.com/siteboon/claudecodeui) 基础上修改而来的独立版本，并非原项目的官方发行版。</p>
      <p>原始代码 © Siteboon AI B.V. 及贡献者；本项目以 AGPL-3.0-or-later 授权发布，完整条款见源码中的 LICENSE 与 NOTICE。</p>
    </section>
  </div>;
}
