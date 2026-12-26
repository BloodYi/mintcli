import { CircleCheck, Folder } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useProjectEffectsState } from '@/modules/project-workspace/context/ProjectsStateContext';
import { readDraftText, writeDraftText } from '@/shared/chatDrafts';
import { ActionMenu } from '@/shared/ui';

/** Takes the text typed for a new chat along to another project, unless that project has an unsent text of its own. */
const moveNewChatDraft = (fromProjectId: string, toProjectId: string): void => {
  const from = `project:${fromProjectId}`;
  const to = `project:${toProjectId}`;
  const text = readDraftText(from);
  if (!text || readDraftText(to)) {
    return;
  }
  writeDraftText(to, text);
  writeDraftText(from, '');
};

/** Handed by WorkspaceMain to the chat's new-chat page: names the project the chat will run in and switches it in place. */
export default function NewChatProjectPicker() {
  const { t } = useTranslation();
  const { projects, selectedProject, handleProjectSelect } = useProjectEffectsState();

  if (!selectedProject) {
    return null;
  }

  return (
    <ActionMenu
      label={selectedProject.displayName}
      ariaLabel={`${t('mainContent.switchProject')}: ${selectedProject.displayName}`}
      triggerContent={(
        <>
          <Folder className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 truncate">{selectedProject.displayName}</span>
        </>
      )}
      items={projects.map((project) => {
        const isCurrent = project.projectId === selectedProject.projectId;
        return {
          key: project.projectId,
          label: project.displayName,
          description: project.fullPath,
          icon: isCurrent ? CircleCheck : Folder,
          selected: isCurrent,
          onSelect: () => {
            moveNewChatDraft(selectedProject.projectId, project.projectId);
            handleProjectSelect(project);
          },
        };
      })}
      portal
      align="left"
      maxHeight={360}
      className="max-w-full"
      triggerClassName="h-8 min-w-0 max-w-full gap-1.5 rounded-full border-border/60 bg-card/80 px-3 text-[13px] font-medium text-foreground shadow-sm"
      menuClassName="w-[260px]"
    />
  );
}
