import { lazyPanel } from '@/shared/ui/lazyPanel';

// Most page loads never open the settings, so their code is fetched when they first render.
export const Settings = lazyPanel(() => import('@/modules/settings/Settings'));
