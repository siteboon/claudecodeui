import { memo, useCallback } from 'react';

import { usePaletteOps } from '@/modules/command-palette';
import { QuickSettingsPanel } from '@/modules/quick-settings-panel';
import { useProjectCommandState } from '@/modules/project-workspace/context/ProjectsStateContext';
import type { SlashCommand } from '@/shared/types';

/** Rendered by ProjectWorkspaceShell to bind this module's project state and the chat composer to the quick-settings-panel module. */
function ProjectQuickSettingsRegion() {
  const { selectedProject, showView } = useProjectCommandState();
  const paletteOps = usePaletteOps();

  // A picked command belongs in the chat composer, which only accepts focus
  // while the chat is in view.
  const handleInsertCommand = useCallback((command: SlashCommand) => {
    showView('chat');
    paletteOps.insertComposerText(`${command.name} `);
  }, [paletteOps, showView]);

  return (
    <QuickSettingsPanel
      selectedProject={selectedProject}
      onInsertCommand={handleInsertCommand}
    />
  );
}

export default memo(ProjectQuickSettingsRegion);
