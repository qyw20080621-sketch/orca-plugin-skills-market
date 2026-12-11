import type { Disposable, OrcaWorkerApi } from 'orca/worker'
// Side-effect-free type import so `orca/worker` and `orca` merge `PluginRequests` & `PluginPanelEvents`.
import './protocol.ts'
import { SkillsEngine, type SkillsEngineDeps } from './core/engine.ts'
import { pluginError } from './core/errors.ts'

let activeEngine: SkillsEngine | null = null
let activeDisposables: Disposable[] = []
let testDepsOverrides: Partial<SkillsEngineDeps> | null = null

export function setWorkerTestDeps(overrides: Partial<SkillsEngineDeps> | null): void {
  testDepsOverrides = overrides
}

export default function activate(orca: OrcaWorkerApi): void {
  const engine = new SkillsEngine({
    storage: orca.storage,
    getWorkspaceContext: () => orca.host.call('workspace.readContext'),
    listWorkspaces: async () => {
      if (!orca.host.has('workspace.list')) {
        return []
      }
      const res = await orca.host.call('workspace.list')
      return res.workspaces
    },
    onChange: (reason) => {
      orca.panels.post('skills.changed', { reason })
    },
    log: (message) => orca.log(message),
    ...testDepsOverrides
  })

  let seenInitialWorkspaceEvent = false
  activeEngine = engine
  activeDisposables = [
    orca.panels.handle('skills.getState', () => engine.getState()),
    orca.panels.handle('skills.refresh', () => engine.refresh()),
    orca.panels.handle('skills.search', (input) => engine.search(input)),
    orca.panels.handle('skills.previewSource', (input) => engine.previewSource(input)),
    orca.panels.handle('skills.readContent', (input) => engine.readContent(input)),
    orca.panels.handle('skills.planInstall', (input) => engine.planInstall(input)),
    orca.panels.handle('skills.install', (input) => engine.install(input)),
    orca.panels.handle('skills.sync', (input) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw pluginError('invalid_params', 'Sync input must be an object')
      }
      const raw = input as Record<string, unknown>
      if (raw.removeSource !== undefined && typeof raw.removeSource !== 'boolean') {
        throw pluginError('invalid_params', 'removeSource must be a boolean')
      }
      if (raw.forceRemoveSource !== undefined && typeof raw.forceRemoveSource !== 'boolean') {
        throw pluginError('invalid_params', 'forceRemoveSource must be a boolean')
      }
      return engine.sync({
        from: input.from,
        targets: input.targets,
        conflictPolicy: input.conflictPolicy,
        removeSource: raw.removeSource,
        forceRemoveSource: raw.forceRemoveSource
      })
    }),
    orca.panels.handle('skills.uninstall', (input) => engine.uninstall(input)),
    orca.panels.handle('skills.update', (input) => engine.update(input)),
    orca.panels.handle('skills.listBackups', () => engine.listBackups()),
    orca.panels.handle('skills.restoreBackup', (input) => engine.restoreBackup(input)),
    orca.panels.handle('skills.deleteBackup', (input) => engine.deleteBackup(input)),
    orca.panels.handle('skills.saveSettings', (input) => engine.saveSettings(input)),
    orca.events.on('workspace.changed', () => {
      if (!seenInitialWorkspaceEvent) {
        seenInitialWorkspaceEvent = true
        return
      }
      engine.notifyWorkspaceChanged()
    })
  ]
}

export async function deactivate(): Promise<void> {
  for (const d of activeDisposables) {
    try {
      d.dispose()
    } catch {
      // Ignore cleanup errors on shutdown
    }
  }
  activeDisposables = []
  if (activeEngine) {
    await activeEngine.dispose()
    activeEngine = null
  }
}
