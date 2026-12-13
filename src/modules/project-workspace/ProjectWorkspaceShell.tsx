import { memo } from 'react';

import { AgyApiConnectionProvider } from '@/modules/antigravity';
import { AnimatedThemeBackdrop, AnimatedThemesProvider } from '@/modules/animated-themes';
import { FloatingBrowserPreview } from '@/modules/browser-use';
import ProjectEffects from '@/modules/project-workspace/controllers/ProjectEffects';
import type { ProjectWorkspaceShellProps } from '@/shared/types';
import ProjectCommandPalette from '@/modules/project-workspace/ProjectCommandPalette';
import ProjectMainRegion from '@/modules/project-workspace/ProjectMainRegion';
import ProjectQuickSettingsRegion from '@/modules/project-workspace/ProjectQuickSettingsRegion';
import ProjectSidebarRegion from '@/modules/project-workspace/ProjectSidebarRegion';

/** Rendered by ProjectWorkspaceRoute to lay out the workspace sidebar, main region and global overlays. */
function ProjectWorkspaceShell({
  isMobile,
  ws,
  sendMessage,
  navigate,
}: ProjectWorkspaceShellProps) {
  return (
    <AnimatedThemesProvider>
      <AgyApiConnectionProvider>
        <div
          className="project-workspace fixed inset-0 flex bg-background"
          style={{ bottom: 'var(--keyboard-height, 0px)' }}
        >
          <AnimatedThemeBackdrop />
          <ProjectEffects navigate={navigate} />
          <div className="relative z-10 flex min-w-0 flex-1">
            <ProjectSidebarRegion isMobile={isMobile} />

            <div className="flex min-w-0 flex-1 flex-col">
              <ProjectMainRegion
                isMobile={isMobile}
                ws={ws}
                sendMessage={sendMessage}
                navigate={navigate}
              />
            </div>

            <ProjectCommandPalette />
            <FloatingBrowserPreview />
            {/* Last flex child on purpose: when pinned it docks to the right of the main region. */}
            <ProjectQuickSettingsRegion />
          </div>
        </div>
      </AgyApiConnectionProvider>
    </AnimatedThemesProvider>
  );
}

export default memo(ProjectWorkspaceShell);
