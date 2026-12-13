import { Logger } from '../global/Logger'
import { ProjectManager } from '../project/ProjectManager'
import { editingSettings } from '../ui/EditingSettings'
import { announce } from '../ui/LiveAnnouncer'
import type { TrackListController } from '../ui/timeline/TrackListController'
import { editorHistory } from '../ui/undo/EditorHistory'
import { AgentToolRegistry } from './AgentTool'
import { createProjectTools } from './ProjectTools'
import { registerWebMcpTools } from './WebMcp'

declare global {
  interface Window {
    /** The project tools, for scripts and automation: `await soundetchAgent.callTool('get_project')`. */
    soundetchAgent?: AgentToolRegistry
  }
}

const logger = new Logger('Agent')

/**
 * Exposes the project tools as `window.soundetchAgent`, and to the browser's agent through WebMCP
 * where the browser has it. They edit through the editor's own undo history, as the user does.
 */
export function installSoundEtchAgent(trackListController: TrackListController): void {
  const registry = new AgentToolRegistry(
    createProjectTools({
      getProject: () => ProjectManager.getActiveProject(),
      history: editorHistory,
      canEdit: () => trackListController.canEdit(),
      otherTracks: () => editingSettings.current.otherTracks,
      announce: (message) => announce(message),
    }),
  )
  window.soundetchAgent = registry
  const modelContext = document.modelContext
  if (modelContext) {
    registerWebMcpTools(registry, modelContext).then(
      () => logger.log(`Registered ${registry.listTools().length} WebMCP tools`),
      (error) =>
        logger.log(`Could not register WebMCP tools: ${error instanceof Error ? error.message : String(error)}`),
    )
  }
}
