import { useMemo, useState } from 'react';

import { ProviderSkills, WorkspaceSkillsPanel } from '@/modules/skills';
import type { AgentSettingsProject, SkillsProject, SkillsProvider } from '@/shared/types';
import { cn } from '@/shared/utils';

type SkillsSettingsTabProps = {
  projects: AgentSettingsProject[];
};

type SkillsSettingsView = 'overview' | SkillsProvider;

const VIEW_TABS: Array<{ id: SkillsSettingsView; label: string }> = [
  { id: 'overview', label: '全部总览' },
  { id: 'claude', label: 'Claude' },
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'opencode', label: 'OpenCode' },
];

/** Top-level Settings tab for viewing and managing skills across all coding agents. */
export default function SkillsSettingsTab({ projects }: SkillsSettingsTabProps) {
  const [selectedView, setSelectedView] = useState<SkillsSettingsView>('overview');

  const skillsProjects = useMemo<SkillsProject[]>(
    () =>
      projects.map(({ name, displayName, fullPath, path }) => ({
        projectId: name,
        displayName,
        fullPath,
        path,
      })),
    [projects],
  );

  const primaryProject = useMemo(() => {
    const first = projects[0];
    if (!first) return null;
    return {
      projectId: first.name,
      name: first.name,
      displayName: first.displayName,
      path: first.path,
      fullPath: first.fullPath,
    };
  }, [projects]);

  return (
    <div className="flex min-h-[420px] flex-col gap-4">
      <div className="flex flex-wrap items-center gap-1 rounded-xl border border-border/70 bg-muted/40 p-1">
        {VIEW_TABS.map((tab) => {
          const active = selectedView === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSelectedView(tab.id)}
              className={cn(
                'rounded-lg px-3 py-1.5 text-xs font-medium transition-colors',
                active
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {selectedView === 'overview' ? (
        <div className="min-h-[480px] overflow-hidden rounded-xl border border-border/70">
          <WorkspaceSkillsPanel
            selectedProject={primaryProject}
            activeProvider="antigravity"
          />
        </div>
      ) : (
        <ProviderSkills
          selectedProvider={selectedView}
          currentProjects={skillsProjects}
        />
      )}
    </div>
  );
}
