import { lazyPanel } from '@/shared/ui/lazyPanel';

// Shown once per installation, so its code is fetched when it first renders.
export const Onboarding = lazyPanel(() => import('@/modules/onboarding/Onboarding'));
