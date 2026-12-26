import { lazyPanel } from '@/shared/ui/lazyPanel';

export { PluginsProvider, usePlugins } from '@/modules/plugins/context/PluginsContext';
export { default as PluginIcon } from '@/modules/plugins/PluginIcon';
// Most page loads never show these, so their code is fetched when they first render.
export const PluginSettingsTab = lazyPanel(() => import('@/modules/plugins/PluginSettingsTab'));
export const PluginTabContent = lazyPanel(() => import('@/modules/plugins/PluginTabContent'), props => props.pluginName);
