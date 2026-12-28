import { RotateCcw } from 'lucide-react';

import { cn } from '@/shared/utils';
import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import {
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  useSidebarWidth,
} from '@/shared/hooks/useSidebarWidth';
import {
  UI_FONT_SCALE_OPTIONS,
  UI_FONT_WEIGHT_OPTIONS,
  useUiAppearance,
  type UiChatWidth,
  type UiCornerRadius,
  type UiDensity,
  type UiFontScale,
  type UiFontWeight,
  type UiQuotaWidgetMode,
  type UiRightDrawerWidth,
} from '@/shared/hooks/useUiAppearance';

function SegmentedChoice<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  ariaLabel: string;
}) {
  return (
    <div
      className={cn(
        'flex flex-wrap rounded-lg border border-border bg-card p-0.5',
        options.length === 3 && 'grid grid-cols-3 sm:flex',
        options.length === 4 && 'grid grid-cols-2 sm:flex',
      )}
      role="group"
      aria-label={ariaLabel}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className={cn(
            'min-h-10 flex-auto text-balance break-keep rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground aria-pressed:bg-primary/15 aria-pressed:text-primary',
            options.length === 3 && 'px-0.5 sm:px-2',
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** Rendered by Settings for the "ui" tab, controlling layout density, width, typography, quota display, and workspace navigation ergonomics. */
export default function UiAdjustmentSettingsTab() {
  const { settings, update, reset } = useUiAppearance();
  const { width: sidebarWidth, setWidth: setSidebarWidth, resetWidth: resetSidebarWidth } = useSidebarWidth();

  const handleResetAll = () => {
    reset();
    resetSidebarWidth();
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/30 px-4 py-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">UI 布局与显示微调</h3>
          <p className="text-xs text-muted-foreground">
            所有调整均实时生效并自动同步至当前账号，专为 PC 宽屏与多面板协作优化。
          </p>
        </div>
        <button
          type="button"
          onClick={handleResetAll}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          恢复默认 UI
        </button>
      </div>

      <SettingsSection title="聊天外观">
        <SettingsCard>
          <SettingsRow wideControl label="阅读模式" description="标准模式加深聊天底色，极简模式使用纯色并收起快捷键提示。切回个性化即可还原壁纸效果。">
            <SegmentedChoice
              ariaLabel="阅读模式"
              value={settings.readingMode}
              options={[
                { value: 'custom', label: '个性化' },
                { value: 'standard', label: '标准' },
                { value: 'minimal', label: '极简' },
              ] as const}
              onChange={(value) => update('readingMode', value)}
            />
          </SettingsRow>
        </SettingsCard>
        <SettingsCard>
          <SettingsRow
            label="显示消息气泡"
            description="关闭后，你和助手的消息背景完全透明，可以直接看到壁纸。"
          >
            <SettingsToggle
              checked={settings.showMessageBubbles}
              onChange={(value) => update('showMessageBubbles', value)}
              ariaLabel="显示消息气泡"
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="快捷操作">
        <SettingsCard divided>
          {([
            ['compactTools', '精简输入工具栏', '桌面端将用量、权限和快速模式收进更多菜单。手机原本已收纳。'],
            ['sessionTabs', '桌面会话标签', '保留最近打开的八个会话入口。关闭标签不会停止任务。'],
            ['mobileNav', '手机底部导航', '快速进入会话、任务、文件和账号。输入时自动隐藏。'],
            ['taskHome', '手机任务首页', '每次打开工作区首页时优先显示任务中心。直接打开会话不受影响。'],
          ] as const).map(([key, label, description]) => (
            <SettingsRow key={key} label={label} description={description}>
              <SettingsToggle ariaLabel={label} checked={settings[key]} onChange={(value) => update(key, value)} />
            </SettingsRow>
          ))}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="工作区布局（PC / 宽屏适配）">
        <SettingsCard divided>
          <SettingsRow
            wideControl
            label="对话内容最大宽度"
            description="控制聊天记录与输入框的居中阅读宽度，宽屏显示器推荐「宽屏」或「铺满」。"
          >
            <SegmentedChoice<UiChatWidth>
              ariaLabel="对话内容最大宽度"
              value={settings.chatWidth}
              onChange={(value) => update('chatWidth', value)}
              options={[
                { value: 'narrow', label: '窄 (736px)' },
                { value: 'standard', label: '标准 (868px)' },
                { value: 'wide', label: '宽屏 (1152px)' },
                { value: 'full', label: '铺满' },
              ]}
            />
          </SettingsRow>

          <SettingsRow
            wideControl
            label={`左侧边栏宽度（${sidebarWidth}px）`}
            description={`拖动实时调整桌面端项目侧边栏宽度（默认 ${SIDEBAR_WIDTH_DEFAULT}px）。`}
          >
            <div className="flex w-full items-center gap-2 sm:w-56">
              <input
                type="range"
                aria-label="左侧边栏宽度"
                min={SIDEBAR_WIDTH_MIN}
                max={Math.min(SIDEBAR_WIDTH_MAX, 480)}
                step={1}
                value={Math.min(480, sidebarWidth)}
                onChange={(event) => setSidebarWidth(Number(event.target.value), true)}
                className="h-1.5 min-w-0 flex-1 cursor-pointer accent-primary"
              />
              <button
                type="button"
                onClick={resetSidebarWidth}
                className="shrink-0 rounded-md border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                默认
              </button>
            </div>
          </SettingsRow>

          <SettingsRow
            wideControl
            label="右侧辅助抽屉宽度"
            description="控制侧聊窗口与子代理中心在 PC 端展开时的默认宽度。"
          >
            <SegmentedChoice<UiRightDrawerWidth>
              ariaLabel="右侧辅助抽屉宽度"
              value={settings.rightDrawerWidth}
              onChange={(value) => update('rightDrawerWidth', value)}
              options={[
                { value: 'narrow', label: '紧凑 (320px)' },
                { value: 'medium', label: '标准 (368px)' },
                { value: 'wide', label: '宽幅 (480px)' },
              ]}
            />
          </SettingsRow>

          <SettingsRow
            wideControl
            label="账号额度显示方式"
            description="桌面端默认在顶栏用一行显示剩余额度，点击可展开完整卡片。也可以改为一直显示在对话右上角，或完全隐藏。"
          >
            <SegmentedChoice<UiQuotaWidgetMode>
              ariaLabel="账号额度显示方式"
              value={settings.quotaWidgetMode}
              onChange={(value) => update('quotaWidgetMode', value)}
              options={[
                { value: 'auto', label: '顶栏一行' },
                { value: 'compact', label: '只显示最紧一项' },
                { value: 'expanded', label: '对话右上角卡片' },
                { value: 'hidden', label: '隐藏' },
              ]}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="排版与视觉密度">
        <SettingsCard divided>
          <SettingsRow
            wideControl
            label="界面字体缩放"
            description="统一缩放聊天正文、代码块与界面文字比例，适配高分屏或远距阅读。"
          >
            <SegmentedChoice<UiFontScale>
              ariaLabel="界面字体缩放"
              value={settings.fontScale}
              onChange={(value) => update('fontScale', value)}
              options={UI_FONT_SCALE_OPTIONS}
            />
          </SettingsRow>

          <SettingsRow
            wideControl
            label="字体加粗"
            description="提高聊天正文与界面文字粗细，在动态壁纸或高分屏下更清晰易读。"
          >
            <SegmentedChoice<UiFontWeight>
              ariaLabel="字体加粗"
              value={settings.fontWeight}
              onChange={(value) => update('fontWeight', value)}
              options={UI_FONT_WEIGHT_OPTIONS}
            />
          </SettingsRow>

          <SettingsRow
            wideControl
            label="界面间距密度"
            description="调节消息行距与列表紧凑度，一屏查看更多上下文或保留更舒展留白。"
          >
            <SegmentedChoice<UiDensity>
              ariaLabel="界面间距密度"
              value={settings.density}
              onChange={(value) => update('density', value)}
              options={[
                { value: 'compact', label: '紧凑' },
                { value: 'comfortable', label: '标准' },
                { value: 'spacious', label: '宽松' },
              ]}
            />
          </SettingsRow>

          <SettingsRow
            wideControl
            label="组件圆角风格"
            description="统一调整卡片、按钮与输入框的圆角半径。"
          >
            <SegmentedChoice<UiCornerRadius>
              ariaLabel="组件圆角风格"
              value={settings.cornerRadius}
              onChange={(value) => update('cornerRadius', value)}
              options={[
                { value: 'sharp', label: '利落' },
                { value: 'default', label: '标准' },
                { value: 'rounded', label: '圆润' },
              ]}
            />
          </SettingsRow>

          <SettingsRow
            label="减少界面动画"
            description="关闭过渡与弹性动效，提升低功耗设备或远程桌面的响应速度。"
          >
            <SettingsToggle
              checked={settings.reducedMotion}
              onChange={(value) => update('reducedMotion', value)}
              ariaLabel="减少界面动画"
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="对话导航与效率增强">
        <SettingsCard divided>
          <SettingsRow
            label="显示右侧对话时间线 Minimap"
            description="在桌面端长对话右侧显示缩略节点导航条，悬停预览并一键跳转各轮提问与报错。"
          >
            <SettingsToggle
              checked={settings.showTimelineMinimap}
              onChange={(value) => update('showTimelineMinimap', value)}
              ariaLabel="显示右侧对话时间线 Minimap"
            />
          </SettingsRow>

          <SettingsRow
            label="下一句智能提示建议"
            description="回复结束后在空输入框提供上下文相关的快捷后续指令，按 Tab 一键采纳。"
          >
            <SettingsToggle
              checked={settings.enablePromptSuggestions}
              onChange={(value) => update('enablePromptSuggestions', value)}
              ariaLabel="下一句智能提示建议"
            />
          </SettingsRow>

          <SettingsRow
            label="收尾/归档后自动跳转下一条待处理会话"
            description="处理完当前会话时自动切到下一条需要审批或已完成待检视的会话。"
          >
            <SettingsToggle
              checked={settings.autoAdvanceNextThread}
              onChange={(value) => update('autoAdvanceNextThread', value)}
              ariaLabel="收尾或归档后自动跳转下一条待处理会话"
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}
