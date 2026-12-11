import type { JsonValue } from 'orca'

export type SkillScope = 'global' | 'project'
export type ConflictPolicy = 'skip' | 'rename' | 'overwrite'
export type SkillOrigin = 'managed' | 'modified' | 'external' | 'system'
export type SourceKind = 'github' | 'git' | 'well-known' | 'local'
export type WorkspaceStatus = 'ready' | 'none' | 'home' | 'remote' | 'wsl'

export type WorkspaceContextInfo = {
  status: WorkspaceStatus
  workspaceId: string | null
  displayName: string | null
  branch: string | null
  path: string | null
  hostId: string | null
  reason: string | null
}

export type SecondaryRootInfo = {
  path: string
  exists: boolean
  readOnly: boolean
}

export type AgentTargetInfo = {
  agentId: string
  label: string
  globalRoot: string
  globalExists: boolean
  globalWritable: boolean
  projectRoot: string | null
  projectExists: boolean
  projectWritable: boolean
  secondaryGlobalRoots: SecondaryRootInfo[]
}

export type InstalledSkillInfo = {
  scope: SkillScope
  agentId: string
  agentLabel: string
  folder: string
  name: string
  description: string
  rootPath: string
  skillPath: string
  origin: SkillOrigin
  readOnly: boolean
  source: string | null
  sourceKind: SourceKind | null
  sourceSkillId: string | null
  contentHash: string
  installedAt: string | null
  updatedAt: string | null
  filesCount: number
  totalBytes: number
  frontmatter: Record<string, JsonValue>
  tags: string[]
}

export type BackupReason = 'overwrite' | 'uninstall' | 'update' | 'sync' | 'move' | 'restore'

export type BackupSummary = {
  id: string
  createdAt: string
  reason: BackupReason
  scope: SkillScope
  agentId: string
  folder: string
  targetPath: string
  source: string | null
  filesCount: number
  totalBytes: number
}

export type PluginSettings = {
  defaultScope: SkillScope
  defaultAgents: string[]
  defaultConflictPolicy: ConflictPolicy
  maxBackups: number
}

export type SkillsState = {
  workspace: WorkspaceContextInfo
  agents: AgentTargetInfo[]
  skills: InstalledSkillInfo[]
  backups: BackupSummary[]
  settings: PluginSettings
}

export type SearchSkillResult = {
  id: string
  source: string
  skillId: string
  name: string
  installs: number
  installed: boolean
  installedScopes: SkillScope[]
  installedAgents: string[]
}

export type PreviewSkillItem = {
  skillId: string
  name: string
  description: string
  frontmatter: Record<string, JsonValue>
  filesCount: number
  totalBytes: number
  rawSkillMdPreview: string
}

export type PreviewSourceResult = {
  previewId: string
  sourceLabel: string
  sourceKind: SourceKind
  resolvedSource: string
  skills: PreviewSkillItem[]
}

export type SkillRef = {
  scope: SkillScope
  agentId: string
  folder: string
}

export type ReadSkillContentResult = {
  scope: SkillScope
  agentId: string
  folder: string
  name: string
  description: string
  frontmatter: Record<string, JsonValue>
  skillMd: string
  files: Array<{ relPath: string; size: number }>
  origin: SkillOrigin
  readOnly: boolean
  contentHash: string
}

export type InstallTarget = {
  scope: SkillScope
  agentId: string
  folderName?: string
}

export type InstallPlanAction = 'install' | 'skip' | 'rename' | 'overwrite' | 'blocked'

export type InstallPlanItem = {
  skillId: string
  scope: SkillScope
  agentId: string
  folder: string
  resolvedFolder: string
  action: InstallPlanAction
  reason: string
  targetPath: string | null
  existingOrigin: SkillOrigin | null
  drift: boolean
  backupWillBeCreated: boolean
}

export type InstallResultStatus =
  | 'installed'
  | 'skipped'
  | 'renamed'
  | 'overwritten'
  | 'blocked'
  | 'failed'

export type InstallResultItem = {
  skillId: string
  scope: SkillScope
  agentId: string
  folder: string
  status: InstallResultStatus
  targetPath: string | null
  backupId: string | null
  message: string
}

export type SkillsChangeReason =
  | 'install'
  | 'uninstall'
  | 'update'
  | 'sync'
  | 'move'
  | 'restore'
  | 'workspace'
  | 'settings'

declare module 'orca' {
  interface PluginRequests {
    'skills.getState': {
      output: SkillsState
    }
    'skills.refresh': {
      output: SkillsState
    }
    'skills.search': {
      input: { query: string; limit?: number }
      output: { query: string; skills: SearchSkillResult[] }
    }
    'skills.previewSource': {
      input: { input: string; skillId?: string }
      output: PreviewSourceResult
    }
    'skills.readContent': {
      input: SkillRef
      output: ReadSkillContentResult
    }
    'skills.planInstall': {
      input: {
        previewId: string
        selectedSkills: string[]
        targets: InstallTarget[]
        conflictPolicy: ConflictPolicy
      }
      output: { previewId: string; plans: InstallPlanItem[] }
    }
    'skills.install': {
      input: {
        previewId: string
        selectedSkills: string[]
        targets: InstallTarget[]
        conflictPolicy: ConflictPolicy
      }
      output: { results: InstallResultItem[]; state: SkillsState }
    }
    'skills.sync': {
      input: {
        from: SkillRef
        targets: InstallTarget[]
        conflictPolicy: ConflictPolicy
        removeSource?: boolean
        forceRemoveSource?: boolean
      }
      output: {
        results: InstallResultItem[]
        sourceRemoved: boolean
        sourceBackupId: string | null
        sourceRemovalMessage: string | null
        state: SkillsState
      }
    }
    'skills.uninstall': {
      input: SkillRef & { force?: boolean }
      output: {
        removed: boolean
        backupId: string
        targetPath: string
        state: SkillsState
      }
    }
    'skills.update': {
      input: SkillRef & { force?: boolean }
      output: {
        updated: boolean
        changed: boolean
        backupId: string | null
        previousHash: string
        nextHash: string
        state: SkillsState
      }
    }
    'skills.listBackups': {
      output: { backups: BackupSummary[] }
    }
    'skills.restoreBackup': {
      input: { backupId: string; force?: boolean }
      output: {
        restored: boolean
        targetPath: string
        preRestoreBackupId: string | null
        state: SkillsState
      }
    }
    'skills.deleteBackup': {
      input: { backupId: string }
      output: { deleted: boolean; backups: BackupSummary[] }
    }
    'skills.saveSettings': {
      input: Partial<PluginSettings>
      output: { settings: PluginSettings }
    }
  }

  interface PluginPanelEvents {
    'skills.changed': { reason: SkillsChangeReason }
  }
}
