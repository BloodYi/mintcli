import { useContext } from 'react';

import { AnimatedThemesContext } from '@/modules/animated-themes/context/AnimatedThemesContext';

export function useAnimatedThemes() {
  return useContext(AnimatedThemesContext);
}
