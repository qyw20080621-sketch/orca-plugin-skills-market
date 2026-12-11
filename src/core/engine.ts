import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import type { JsonValue, StorageApi } from 'orca'
import type {
  AgentTargetInfo,
  BackupSummary,
  ConflictPolicy,
  InstallPlanItem,
  InstallResultItem,
  InstallTarget,
  InstalledSkillInfo,
  PluginSettings,
  PreviewSourceResult,
  ReadSkillContentResult,
  SearchSkillResult,
  SkillOrigin,
  SkillRef,
  SkillScope,
  SkillsChangeReason,
  SkillsState,
  WorkspaceContextInfo
} from '../protocol.ts'
import {
  classifyWorkspace,
  detectAgentTargets,
  scanAllSkills,
  type FocusedWorkspaceContext,
  type WorkspaceRow
} from './agents.ts'
import {
  createBackupSnapshot,
  DEFAULT_MAX_BACKUPS,
  deleteBackupSnapshot,
  getBackupSnapshot,
  listBackups
} from './backups.ts'
import { pluginError } from './errors.ts'
import { parseSkillMarkdown } from './frontmatter.ts'
import {
  copySkillDirectory,
  hashSkillDirectory,
  isPrototypeKey,
  isWithinRoot,
  normalizePathForComparison,
  pathExists,
  removeDirSafe,
  validateFolderName,
  walkSkillEntries,
  writeSkillFilesAtomically
} from './fs-safe.ts'
import { LedgerStore, loadLedger } from './ledger.ts'
import {
  resolveSource,
  searchSkillsSh,
  type ExecGitLike,
  type FetchLike,
  type StagedSkill
} from './sources.ts'

export const SETTINGS_STORAGE_KEY = 'skills.settings.v1'
const DEFAULT_PREVIEW_TTL_MS = 15 * 60 * 1000

const DEFAULT_SETTINGS: PluginSettings = {
  defaultScope: 'global',
  defaultAgents: ['universal'],
  defaultConflictPolicy: 'overwrite',
  maxBackups: DEFAULT_MAX_BACKUPS
}

type PreviewSession = {
  previewId: string
  sourceLabel: string
  sourceKind: PreviewSourceResult['sourceKind']
  resolvedSource: string
  stageDir: string
  skills: Map<string, StagedSkill>
  timer: ReturnType<typeof setTimeout>
}

export type SkillsEngineDeps = {
  storage: StorageApi
  getWorkspaceContext: () => Promise<FocusedWorkspaceContext | null>
  listWorkspaces: () => Promise<WorkspaceRow[]>
  onChange?: (reason: SkillsChangeReason) => void
  homeDir?: string
  env?: NodeJS.ProcessEnv
  stageParentDir?: string
  fetchFn?: FetchLike
  execGit?: ExecGitLike
  previewTtlMs?: number
  timeoutMs?: number
  log?: (message: string) => void
}

const VALID_CONFLICT_POLICIES = new Set<string>(['skip', 'rename', 'overwrite'])
const SAFE_AGENT_ID_RE = /^[a-z0-9_-]+$/i

function assertValidAgentId(agentId: unknown): string {
  if (
    typeof agentId !== 'string' ||
    !agentId ||
    isPrototypeKey(agentId) ||
    !SAFE_AGENT_ID_RE.test(agentId)
  ) {
    throw pluginError('invalid_params', `Invalid agentId: ${String(agentId)}`)
  }
  return agentId
}

function assertValidConflictPolicy(policy: unknown): ConflictPolicy {
  if (typeof policy !== 'string' || !VALID_CONFLICT_POLICIES.has(policy)) {
    throw pluginError('invalid_params', `Invalid conflictPolicy: ${String(policy)}`)
  }
  return policy as ConflictPolicy
}

function normalizeFolderKey(folder: string): string {
  return process.platform === 'win32' ? folder.toLowerCase() : folder
}

function skillMapKey(scope: SkillScope, agentId: string, folder: string): string {
  return `${scope}:${agentId}:${normalizeFolderKey(folder)}`
}

function sanitizeSettings(raw: unknown): PluginSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_SETTINGS, defaultAgents: [...DEFAULT_SETTINGS.defaultAgents] }
  }
  const r = raw as Record<string, unknown>
  const defaultScope: SkillScope = r.defaultScope === 'project' ? 'project' : 'global'
  const defaultConflictPolicy: ConflictPolicy =
    r.defaultConflictPolicy === 'skip' ||
    r.defaultConflictPolicy === 'rename' ||
    r.defaultConflictPolicy === 'overwrite'
      ? r.defaultConflictPolicy
      : 'overwrite'
  const rawAgents = Array.isArray(r.defaultAgents)
    ? r.defaultAgents
        .filter((a): a is string => typeof a === 'string')
        .map((a) => a.trim())
        .filter((a) => a.length > 0 && !isPrototypeKey(a) && SAFE_AGENT_ID_RE.test(a))
    : [...DEFAULT_SETTINGS.defaultAgents]
  const defaultAgents = Array.from(new Set(rawAgents))
  const rawMax = typeof r.maxBackups === 'number' ? Math.floor(r.maxBackups) : DEFAULT_MAX_BACKUPS
  const maxBackups = Math.max(1, Math.min(100, Number.isFinite(rawMax) ? rawMax : DEFAULT_MAX_BACKUPS))

  return {
    defaultScope,
    defaultAgents: defaultAgents.length > 0 ? defaultAgents : ['universal'],
    defaultConflictPolicy,
    maxBackups
  }
}

export class SkillsEngine {
  private readonly deps: SkillsEngineDeps
  private readonly homeDir: string
  private readonly env: NodeJS.ProcessEnv
  private readonly stageParentDir: string
  private readonly previewTtlMs: number
  private readonly previews = new Map<string, PreviewSession>()
  private writeChain: Promise<void> = Promise.resolve()
  private disposed = false

  constructor(deps: SkillsEngineDeps) {
    this.deps = deps
    this.homeDir = deps.homeDir ?? os.homedir()
    this.env = deps.env ?? process.env
    this.stageParentDir =
      deps.stageParentDir ?? path.join(os.tmpdir(), 'orca-skills-market-stage')
    this.previewTtlMs = deps.previewTtlMs ?? DEFAULT_PREVIEW_TTL_MS
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(() => fn())
    this.writeChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private notify(reason: SkillsChangeReason): void {
    this.deps.onChange?.(reason)
  }

  private async evictPreview(previewId: string): Promise<void> {
    const session = this.previews.get(previewId)
    if (!session) return
    clearTimeout(session.timer)
    this.previews.delete(previewId)
    await removeDirSafe(session.stageDir).catch(() => {})
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.writeChain.catch(() => {})
    const ids = Array.from(this.previews.keys())
    await Promise.all(ids.map((id) => this.evictPreview(id)))
  }

  private async loadSettings(): Promise<PluginSettings> {
    const raw = await this.deps.storage.get(SETTINGS_STORAGE_KEY)
    return sanitizeSettings(raw)
  }

  private async resolveWorkspaceInfo(): Promise<WorkspaceContextInfo> {
    let context: FocusedWorkspaceContext | null = null
    let workspaces: WorkspaceRow[] = []

    try {
      context = await this.deps.getWorkspaceContext()
    } catch {
      context = null
    }

    if (context) {
      try {
        workspaces = await this.deps.listWorkspaces()
      } catch {
        workspaces = []
      }
    }

    return classifyWorkspace(context, workspaces, this.homeDir)
  }

  private async computeState(): Promise<{
    state: SkillsState
    ledger: LedgerStore
  }> {
    const [settings, ledger, backups, workspace] = await Promise.all([
      this.loadSettings(),
      loadLedger(this.deps.storage),
      listBackups(this.deps.storage),
      this.resolveWorkspaceInfo()
    ])

    const agents = await detectAgentTargets({
      homeDir: this.homeDir,
      env: this.env,
      workspace
    })

    const skills = await scanAllSkills({
      homeDir: this.homeDir,
      env: this.env,
      workspace,
      targets: agents,
      ledger
    })

    return {
      state: { workspace, agents, skills, backups, settings },
      ledger
    }
  }

  async getState(): Promise<SkillsState> {
    const { state } = await this.computeState()
    return state
  }

  async refresh(): Promise<SkillsState> {
    return this.getState()
  }

  async saveSettings(partial: Partial<PluginSettings>): Promise<{ settings: PluginSettings }> {
    return this.serialize(async () => {
      const current = await this.loadSettings()
      const safePartial =
        partial && typeof partial === 'object' && !Array.isArray(partial) ? partial : {}
      const merged = sanitizeSettings({ ...current, ...safePartial })
      await this.deps.storage.set(SETTINGS_STORAGE_KEY, merged as unknown as JsonValue)
      this.notify('settings')
      return { settings: merged }
    })
  }

  async search(input: {
    query: string
    limit?: number
  }): Promise<{ query: string; skills: SearchSkillResult[] }> {
    const [{ query, skills: remoteSkills }, state] = await Promise.all([
      searchSkillsSh({
        query: input?.query ?? '',
        limit: input?.limit,
        fetchFn: this.deps.fetchFn,
        timeoutMs: this.deps.timeoutMs
      }),
      this.getState()
    ])

    const results: SearchSkillResult[] = remoteSkills.map((item) => {
      const matching = state.skills.filter(
        (installed) =>
          (installed.sourceSkillId === item.skillId &&
            (!installed.source || installed.source === item.source)) ||
          (installed.origin === 'external' && installed.folder === item.skillId)
      )
      const installedScopes = Array.from(new Set(matching.map((m) => m.scope)))
      const installedAgents = Array.from(new Set(matching.map((m) => m.agentId)))
      return {
        ...item,
        installed: matching.length > 0,
        installedScopes,
        installedAgents
      }
    })

    return { query, skills: results }
  }

  async previewSource(input: {
    input: string
    skillId?: string
  }): Promise<PreviewSourceResult> {
    if (!input || typeof input.input !== 'string' || !input.input.trim()) {
      throw pluginError('invalid_params', 'Source input is required')
    }
    if (input.skillId !== undefined) {
      validateFolderName(input.skillId)
    }

    const workspace = await this.resolveWorkspaceInfo()
    const workspacePath = workspace.status === 'ready' ? workspace.path : null

    const bundle = await resolveSource({
      input: input.input,
      skillId: input.skillId,
      workspacePath,
      homeDir: this.homeDir,
      stageParentDir: this.stageParentDir,
      fetchFn: this.deps.fetchFn,
      execGit: this.deps.execGit,
      timeoutMs: this.deps.timeoutMs
    })

    if (this.disposed) {
      await removeDirSafe(bundle.stageDir).catch(() => {})
      throw pluginError('cancelled', 'Worker is shutting down')
    }

    const previewId = `pv_${crypto.randomUUID()}`
    const skillsMap = new Map<string, StagedSkill>()
    for (const sk of bundle.skills) {
      skillsMap.set(sk.skillId, sk)
    }

    const timer = setTimeout(() => {
      void this.evictPreview(previewId)
    }, this.previewTtlMs)
    timer.unref?.()

    this.previews.set(previewId, {
      previewId,
      sourceLabel: bundle.sourceLabel,
      sourceKind: bundle.sourceKind,
      resolvedSource: bundle.resolvedSource,
      stageDir: bundle.stageDir,
      skills: skillsMap,
      timer
    })

    return {
      previewId,
      sourceLabel: bundle.sourceLabel,
      sourceKind: bundle.sourceKind,
      resolvedSource: bundle.resolvedSource,
      skills: bundle.skills.map((s) => ({
        skillId: s.skillId,
        name: s.name,
        description: s.description,
        frontmatter: s.frontmatter,
        filesCount: s.filesCount,
        totalBytes: s.totalBytes,
        rawSkillMdPreview: s.rawSkillMdPreview
      }))
    }
  }

  async readContent(ref: SkillRef): Promise<ReadSkillContentResult> {
    if (!ref || (ref.scope !== 'global' && ref.scope !== 'project')) {
      throw pluginError('invalid_params', 'Invalid skill scope')
    }
    assertValidAgentId(ref.agentId)
    if (ref.folder !== '.system') {
      validateFolderName(ref.folder)
    }

    const { state } = await this.computeState()
    const match = state.skills.find(
      (s) => s.scope === ref.scope && s.agentId === ref.agentId && s.folder === ref.folder
    )
    if (!match) {
      throw pluginError(
        'unavailable',
        `Skill not found: ${ref.scope}/${ref.agentId}/${ref.folder}`
      )
    }
    if (!isWithinRoot(match.rootPath, match.skillPath, { allowEqual: false })) {
      throw pluginError('invalid_params', 'Skill path escapes agent root')
    }

    const entries = await walkSkillEntries(match.skillPath)
    const skillMdEntry = entries.find((e) => e.relPosixPath === 'SKILL.md')
    if (!skillMdEntry) {
      throw pluginError('unavailable', `SKILL.md not found in ${ref.scope}/${ref.agentId}/${ref.folder}`)
    }
    const skillMd = await fs.readFile(skillMdEntry.absPath, 'utf8')
    const parsed = parseSkillMarkdown(skillMd)

    return {
      scope: match.scope,
      agentId: match.agentId,
      folder: match.folder,
      name: parsed.name ?? match.folder,
      description: parsed.description,
      frontmatter: parsed.frontmatter,
      skillMd,
      files: entries.map((e) => ({ relPath: e.relPosixPath, size: e.size })),
      origin: match.origin,
      readOnly: match.readOnly,
      contentHash: match.contentHash
    }
  }

  private getTargetRoot(
    agents: readonly AgentTargetInfo[],
    workspace: WorkspaceContextInfo,
    target: InstallTarget
  ): { rootPath: string | null; reason: string | null } {
    const agent = agents.find((a) => a.agentId === target.agentId)
    if (!agent) {
      return { rootPath: null, reason: `Unknown agent target: ${target.agentId}` }
    }
    if (target.scope === 'global') {
      if (!agent.globalWritable || !agent.globalRoot) {
        return { rootPath: null, reason: `Agent ${agent.label} does not support global skills` }
      }
      return { rootPath: agent.globalRoot, reason: null }
    }
    if (workspace.status !== 'ready') {
      return {
        rootPath: null,
        reason: workspace.reason ?? 'Project scope requires a ready local workspace'
      }
    }
    if (!agent.projectWritable || !agent.projectRoot) {
      return { rootPath: null, reason: `Agent ${agent.label} does not support project skills` }
    }
    return { rootPath: agent.projectRoot, reason: null }
  }

  private async buildInstallPlan(options: {
    skillItems: ReadonlyArray<{
      skillId: string
      defaultFolder: string
      localOriginPath: string | null
    }>
    targets: readonly InstallTarget[]
    conflictPolicy: ConflictPolicy
    state: SkillsState
    fromRef?: SkillRef
  }): Promise<InstallPlanItem[]> {
    const { skillItems, targets, state, fromRef } = options
    const conflictPolicy = assertValidConflictPolicy(options.conflictPolicy)
    const plans: InstallPlanItem[] = []
    const existingByKey = new Map<string, InstalledSkillInfo>()
    for (const sk of state.skills) {
      const k = skillMapKey(sk.scope, sk.agentId, sk.folder)
      const prev = existingByKey.get(k)
      // Never let a writable entry mask a read-only/system entry under the same key
      if (!prev || sk.readOnly || sk.origin === 'system') {
        existingByKey.set(k, sk)
      }
    }
    const plannedPaths = new Set<string>()

    const findAvailableRename = async (rootPath: string, folder: string): Promise<string> => {
      for (let n = 2; n <= 999; n++) {
        const tryName = `${folder}-${n}`
        const tryPath = path.join(rootPath, tryName)
        const normTry = normalizePathForComparison(tryPath)
        if (!plannedPaths.has(normTry) && !(await pathExists(tryPath))) {
          return tryName
        }
      }
      return ''
    }

    for (const skill of skillItems) {
      for (const target of targets) {
        if (!target || (target.scope !== 'global' && target.scope !== 'project')) {
          throw pluginError('invalid_params', `Invalid target scope: ${String(target?.scope)}`)
        }
        assertValidAgentId(target.agentId)
        const folder = validateFolderName(target.folderName ?? skill.defaultFolder)
        const { rootPath, reason } = this.getTargetRoot(state.agents, state.workspace, target)

        if (!rootPath) {
          plans.push({
            skillId: skill.skillId,
            scope: target.scope,
            agentId: target.agentId,
            folder,
            resolvedFolder: folder,
            action: 'blocked',
            reason: reason ?? 'Target is not writable',
            targetPath: null,
            existingOrigin: null,
            drift: false,
            backupWillBeCreated: false
          })
          continue
        }

        const candidatePath = path.join(rootPath, folder)
        if (!isWithinRoot(rootPath, candidatePath, { allowEqual: false })) {
          throw pluginError('invalid_params', `Invalid target folder path: ${folder}`)
        }
        const normCandidate = normalizePathForComparison(candidatePath)

        if (
          fromRef &&
          fromRef.scope === target.scope &&
          fromRef.agentId === target.agentId &&
          normalizeFolderKey(fromRef.folder) === normalizeFolderKey(folder)
        ) {
          plans.push({
            skillId: skill.skillId,
            scope: target.scope,
            agentId: target.agentId,
            folder,
            resolvedFolder: folder,
            action: 'skip',
            reason: 'Source and target are identical',
            targetPath: candidatePath,
            existingOrigin: existingByKey.get(skillMapKey(target.scope, target.agentId, folder))?.origin ?? null,
            drift: false,
            backupWillBeCreated: false
          })
          continue
        }

        if (
          skill.localOriginPath &&
          (isWithinRoot(skill.localOriginPath, candidatePath, { allowEqual: true }) ||
            isWithinRoot(candidatePath, skill.localOriginPath, { allowEqual: true }))
        ) {
          plans.push({
            skillId: skill.skillId,
            scope: target.scope,
            agentId: target.agentId,
            folder,
            resolvedFolder: folder,
            action: 'blocked',
            reason: 'Target directory overlaps local source directory',
            targetPath: candidatePath,
            existingOrigin: existingByKey.get(skillMapKey(target.scope, target.agentId, folder))?.origin ?? null,
            drift: false,
            backupWillBeCreated: false
          })
          continue
        }

        const existingSkill = existingByKey.get(skillMapKey(target.scope, target.agentId, folder))
        const existsOnDisk = await pathExists(candidatePath)
        const collidesInBatch = plannedPaths.has(normCandidate)

        // Check read-only / system skill protection BEFORE existsOnDisk,
        // because Codex .system and Cursor skills-cursor live in secondary roots.
        if (existingSkill && (existingSkill.readOnly || existingSkill.origin === 'system')) {
          const existingOrigin = existingSkill.origin
          const drift = existingOrigin === 'external'
          if (conflictPolicy === 'rename') {
            const renamed = await findAvailableRename(rootPath, folder)
            if (!renamed) {
              plans.push({
                skillId: skill.skillId,
                scope: target.scope,
                agentId: target.agentId,
                folder,
                resolvedFolder: folder,
                action: 'blocked',
                reason: 'No available rename suffix found',
                targetPath: candidatePath,
                existingOrigin,
                drift,
                backupWillBeCreated: false
              })
            } else {
              const renamedPath = path.join(rootPath, renamed)
              plannedPaths.add(normalizePathForComparison(renamedPath))
              plans.push({
                skillId: skill.skillId,
                scope: target.scope,
                agentId: target.agentId,
                folder,
                resolvedFolder: renamed,
                action: 'rename',
                reason: `Existing system skill preserved; installing as ${renamed}`,
                targetPath: renamedPath,
                existingOrigin,
                drift,
                backupWillBeCreated: false
              })
            }
          } else {
            plans.push({
              skillId: skill.skillId,
              scope: target.scope,
              agentId: target.agentId,
              folder,
              resolvedFolder: folder,
              action: 'blocked',
              reason: 'Target is a read-only system skill',
              targetPath: candidatePath,
              existingOrigin,
              drift,
              backupWillBeCreated: false
            })
          }
          continue
        }

        if (!existsOnDisk && !collidesInBatch) {
          plannedPaths.add(normCandidate)
          plans.push({
            skillId: skill.skillId,
            scope: target.scope,
            agentId: target.agentId,
            folder,
            resolvedFolder: folder,
            action: 'install',
            reason: 'New installation',
            targetPath: candidatePath,
            existingOrigin: null,
            drift: false,
            backupWillBeCreated: false
          })
          continue
        }

        if (collidesInBatch && !existsOnDisk) {
          if (conflictPolicy === 'rename') {
            const renamed = await findAvailableRename(rootPath, folder)
            if (!renamed) {
              plans.push({
                skillId: skill.skillId,
                scope: target.scope,
                agentId: target.agentId,
                folder,
                resolvedFolder: folder,
                action: 'blocked',
                reason: 'Duplicate target folder in batch and no rename suffix available',
                targetPath: candidatePath,
                existingOrigin: null,
                drift: false,
                backupWillBeCreated: false
              })
            } else {
              const renamedPath = path.join(rootPath, renamed)
              plannedPaths.add(normalizePathForComparison(renamedPath))
              plans.push({
                skillId: skill.skillId,
                scope: target.scope,
                agentId: target.agentId,
                folder,
                resolvedFolder: renamed,
                action: 'rename',
                reason: `Duplicate target in batch; installing as ${renamed}`,
                targetPath: renamedPath,
                existingOrigin: null,
                drift: false,
                backupWillBeCreated: false
              })
            }
          } else if (conflictPolicy === 'skip') {
            plans.push({
              skillId: skill.skillId,
              scope: target.scope,
              agentId: target.agentId,
              folder,
              resolvedFolder: folder,
              action: 'skip',
              reason: 'Duplicate target in batch (policy: skip)',
              targetPath: candidatePath,
              existingOrigin: null,
              drift: false,
              backupWillBeCreated: false
            })
          } else {
            plans.push({
              skillId: skill.skillId,
              scope: target.scope,
              agentId: target.agentId,
              folder,
              resolvedFolder: folder,
              action: 'blocked',
              reason: 'Duplicate target folder in the same install batch',
              targetPath: candidatePath,
              existingOrigin: null,
              drift: false,
              backupWillBeCreated: false
            })
          }
          continue
        }

        const existingOrigin: SkillOrigin = existingSkill?.origin ?? 'external'
        const drift = existingOrigin === 'modified' || existingOrigin === 'external'

        if (conflictPolicy === 'skip') {
          plans.push({
            skillId: skill.skillId,
            scope: target.scope,
            agentId: target.agentId,
            folder,
            resolvedFolder: folder,
            action: 'skip',
            reason: 'Target already exists (policy: skip)',
            targetPath: candidatePath,
            existingOrigin,
            drift,
            backupWillBeCreated: false
          })
        } else if (conflictPolicy === 'rename') {
          const renamed = await findAvailableRename(rootPath, folder)
          if (!renamed) {
            plans.push({
              skillId: skill.skillId,
              scope: target.scope,
              agentId: target.agentId,
              folder,
              resolvedFolder: folder,
              action: 'blocked',
              reason: 'No available rename suffix found',
              targetPath: candidatePath,
              existingOrigin,
              drift,
              backupWillBeCreated: false
            })
          } else {
            const renamedPath = path.join(rootPath, renamed)
            plannedPaths.add(normalizePathForComparison(renamedPath))
            plans.push({
              skillId: skill.skillId,
              scope: target.scope,
              agentId: target.agentId,
              folder,
              resolvedFolder: renamed,
              action: 'rename',
              reason: `Existing folder kept; installing as ${renamed}`,
              targetPath: renamedPath,
              existingOrigin,
              drift,
              backupWillBeCreated: false
            })
          }
        } else {
          plannedPaths.add(normCandidate)
          plans.push({
            skillId: skill.skillId,
            scope: target.scope,
            agentId: target.agentId,
            folder,
            resolvedFolder: folder,
            action: 'overwrite',
            reason: drift
              ? 'Will back up existing local/modified skill and overwrite'
              : 'Will back up existing skill and overwrite',
            targetPath: candidatePath,
            existingOrigin,
            drift,
            backupWillBeCreated: true
          })
        }
      }
    }

    return plans
  }

  private getActivePreview(previewId: string): PreviewSession {
    const session = this.previews.get(previewId)
    if (!session) {
      throw pluginError('unavailable', `Preview session not found or expired: ${previewId}`)
    }
    return session
  }

  async planInstall(input: {
    previewId: string
    selectedSkills: string[]
    targets: InstallTarget[]
    conflictPolicy: ConflictPolicy
  }): Promise<{ previewId: string; plans: InstallPlanItem[] }> {
    if (!input || typeof input !== 'object') {
      throw pluginError('invalid_params', 'Install plan input is required')
    }
    const conflictPolicy = assertValidConflictPolicy(input.conflictPolicy)
    const session = this.getActivePreview(input.previewId)
    if (!Array.isArray(input.selectedSkills) || input.selectedSkills.length === 0) {
      throw pluginError('invalid_params', 'Select at least one skill to plan installation')
    }
    if (!Array.isArray(input.targets) || input.targets.length === 0) {
      throw pluginError('invalid_params', 'Select at least one target agent')
    }

    const skillItems = input.selectedSkills.map((id) => {
      const staged = session.skills.get(id)
      if (!staged) {
        throw pluginError('invalid_params', `Skill "${id}" not found in preview ${input.previewId}`)
      }
      return {
        skillId: staged.skillId,
        defaultFolder: staged.skillId,
        localOriginPath: staged.localOriginPath
      }
    })

    const { state } = await this.computeState()
    const plans = await this.buildInstallPlan({
      skillItems,
      targets: input.targets,
      conflictPolicy,
      state
    })

    return { previewId: input.previewId, plans }
  }

  async install(input: {
    previewId: string
    selectedSkills: string[]
    targets: InstallTarget[]
    conflictPolicy: ConflictPolicy
  }): Promise<{ results: InstallResultItem[]; state: SkillsState }> {
    return this.serialize(async () => {
      if (!input || typeof input !== 'object') {
        throw pluginError('invalid_params', 'Install input is required')
      }
      const conflictPolicy = assertValidConflictPolicy(input.conflictPolicy)
      const session = this.getActivePreview(input.previewId)
      if (!Array.isArray(input.selectedSkills) || input.selectedSkills.length === 0) {
        throw pluginError('invalid_params', 'Select at least one skill to install')
      }
      if (!Array.isArray(input.targets) || input.targets.length === 0) {
        throw pluginError('invalid_params', 'Select at least one target agent')
      }

      const skillItems = input.selectedSkills.map((id) => {
        const staged = session.skills.get(id)
        if (!staged) {
          throw pluginError('invalid_params', `Skill "${id}" not found in preview ${input.previewId}`)
        }
        return {
          skillId: staged.skillId,
          defaultFolder: staged.skillId,
          localOriginPath: staged.localOriginPath
        }
      })

      const { state: initialState, ledger } = await this.computeState()
      const plans = await this.buildInstallPlan({
        skillItems,
        targets: input.targets,
        conflictPolicy,
        state: initialState
      })

      const results: InstallResultItem[] = []
      let mutated = false

      for (const plan of plans) {
        const staged = session.skills.get(plan.skillId)!
        if (plan.action === 'blocked' || !plan.targetPath) {
          results.push({
            skillId: plan.skillId,
            scope: plan.scope,
            agentId: plan.agentId,
            folder: plan.resolvedFolder,
            status: 'blocked',
            targetPath: plan.targetPath,
            backupId: null,
            message: plan.reason
          })
          continue
        }
        if (plan.action === 'skip') {
          results.push({
            skillId: plan.skillId,
            scope: plan.scope,
            agentId: plan.agentId,
            folder: plan.resolvedFolder,
            status: 'skipped',
            targetPath: plan.targetPath,
            backupId: null,
            message: plan.reason
          })
          continue
        }

        let backupId: string | null = null
        try {
          if (plan.action === 'overwrite' && (await pathExists(plan.targetPath))) {
            const existingEntry = ledger.get(plan.scope, plan.agentId, plan.resolvedFolder)
            const backup = await createBackupSnapshot(this.deps.storage, {
              reason: 'overwrite',
              scope: plan.scope,
              agentId: plan.agentId,
              folder: plan.resolvedFolder,
              targetPath: plan.targetPath,
              source: existingEntry?.source ?? null,
              sourceKind: existingEntry?.sourceKind ?? null,
              skillId: existingEntry?.skillId ?? null,
              maxBackups: initialState.settings.maxBackups
            })
            backupId = backup.id
          }

          const hashInfo = await copySkillDirectory(staged.stagedPath, plan.targetPath)
          const now = new Date().toISOString()
          const existingEntry = ledger.get(plan.scope, plan.agentId, plan.resolvedFolder)

          ledger.set({
            scope: plan.scope,
            agentId: plan.agentId,
            folder: plan.resolvedFolder,
            source: session.resolvedSource,
            sourceKind: session.sourceKind,
            skillId: staged.skillId,
            contentHash: hashInfo.hash,
            installedAt: existingEntry?.installedAt ?? now,
            updatedAt: now
          })
          mutated = true

          results.push({
            skillId: plan.skillId,
            scope: plan.scope,
            agentId: plan.agentId,
            folder: plan.resolvedFolder,
            status:
              plan.action === 'overwrite'
                ? 'overwritten'
                : plan.action === 'rename'
                  ? 'renamed'
                  : 'installed',
            targetPath: plan.targetPath,
            backupId,
            message: plan.reason
          })
        } catch (err) {
          results.push({
            skillId: plan.skillId,
            scope: plan.scope,
            agentId: plan.agentId,
            folder: plan.resolvedFolder,
            status: 'failed',
            targetPath: plan.targetPath,
            backupId,
            message: err instanceof Error ? err.message : String(err)
          })
        }
      }

      if (mutated) {
        await ledger.save(this.deps.storage)
        this.notify('install')
      }

      const { state } = await this.computeState()
      return { results, state }
    })
  }

  async sync(input: {
    from: SkillRef
    targets: InstallTarget[]
    conflictPolicy: ConflictPolicy
    removeSource?: boolean
    forceRemoveSource?: boolean
  }): Promise<{
    results: InstallResultItem[]
    sourceRemoved: boolean
    sourceBackupId: string | null
    sourceRemovalMessage: string | null
    state: SkillsState
  }> {
    return this.serialize(async () => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw pluginError('invalid_params', 'Sync input is required')
      }
      if (
        !input.from ||
        typeof input.from !== 'object' ||
        Array.isArray(input.from) ||
        (input.from.scope !== 'global' && input.from.scope !== 'project')
      ) {
        throw pluginError('invalid_params', 'Invalid source skill reference')
      }
      assertValidAgentId(input.from.agentId)
      if (input.from.folder !== '.system') {
        validateFolderName(input.from.folder)
      }
      const conflictPolicy = assertValidConflictPolicy(input.conflictPolicy)
      if (input.removeSource !== undefined && typeof input.removeSource !== 'boolean') {
        throw pluginError('invalid_params', 'removeSource must be a boolean')
      }
      if (input.forceRemoveSource !== undefined && typeof input.forceRemoveSource !== 'boolean') {
        throw pluginError('invalid_params', 'forceRemoveSource must be a boolean')
      }
      const removeSource = input.removeSource === true
      const forceRemoveSource = input.forceRemoveSource === true

      if (!Array.isArray(input.targets) || input.targets.length === 0) {
        throw pluginError('invalid_params', 'Select at least one sync target')
      }
      for (const target of input.targets) {
        if (!target || typeof target !== 'object' || Array.isArray(target)) {
          throw pluginError('invalid_params', 'Invalid sync target')
        }
        if (target.scope !== 'global' && target.scope !== 'project') {
          throw pluginError('invalid_params', `Invalid target scope: ${String(target.scope)}`)
        }
        assertValidAgentId(target.agentId)
        if (target.folderName !== undefined) {
          validateFolderName(target.folderName)
        }
      }

      const { state: initialState, ledger } = await this.computeState()
      const sourceSkill = initialState.skills.find(
        (s) =>
          s.scope === input.from.scope &&
          s.agentId === input.from.agentId &&
          s.folder === input.from.folder
      )
      if (!sourceSkill) {
        throw pluginError(
          'unavailable',
          `Source skill not found: ${input.from.scope}/${input.from.agentId}/${input.from.folder}`
        )
      }

      const sanitizedSystemName =
        (sourceSkill.name || '')
          .trim()
          .replace(/[^A-Za-z0-9._-]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'system-skill'
      const defaultSyncFolder =
        input.from.folder === '.system'
          ? validateFolderName(sanitizedSystemName)
          : input.from.folder

      const seenTargets = new Set<string>()
      for (const target of input.targets) {
        const targetFolder = target.folderName ?? defaultSyncFolder
        const key = skillMapKey(target.scope, target.agentId, targetFolder)
        if (seenTargets.has(key)) {
          throw pluginError(
            'invalid_params',
            `Duplicate sync target: ${target.scope}/${target.agentId}/${targetFolder}`
          )
        }
        seenTargets.add(key)
      }

      if (removeSource) {
        if (sourceSkill.readOnly || sourceSkill.origin === 'system') {
          throw pluginError('not_permitted', 'Cannot remove read-only or system skill source')
        }
        const writableRoot = this.getTargetRoot(initialState.agents, initialState.workspace, {
          scope: sourceSkill.scope,
          agentId: sourceSkill.agentId
        }).rootPath
        if (
          !writableRoot ||
          normalizePathForComparison(sourceSkill.rootPath) !==
            normalizePathForComparison(writableRoot) ||
          !isWithinRoot(writableRoot, sourceSkill.skillPath, { allowEqual: false }) ||
          !isWithinRoot(sourceSkill.rootPath, sourceSkill.skillPath, { allowEqual: false })
        ) {
          throw pluginError(
            'not_permitted',
            'Refusing to remove source path outside writable agent skill root'
          )
        }

        const sourceLedgerEntry = ledger.get(
          sourceSkill.scope,
          sourceSkill.agentId,
          sourceSkill.folder
        )
        const liveHash = await hashSkillDirectory(sourceSkill.skillPath)
        const isModified =
          sourceLedgerEntry !== undefined && sourceLedgerEntry.contentHash !== liveHash.hash
        if (isModified && !forceRemoveSource) {
          throw pluginError(
            'conflict',
            'Source skill has local modifications (drift); pass forceRemoveSource: true to remove source'
          )
        }
      }

      const plans = await this.buildInstallPlan({
        skillItems: [
          {
            skillId: defaultSyncFolder,
            defaultFolder: defaultSyncFolder,
            localOriginPath: sourceSkill.skillPath
          }
        ],
        targets: input.targets,
        conflictPolicy,
        state: initialState,
        fromRef: input.from
      })

      const normSourceSkillPath = normalizePathForComparison(sourceSkill.skillPath)
      const includesSourceTarget = plans.some(
        (plan) =>
          (plan.scope === input.from.scope &&
            plan.agentId === input.from.agentId &&
            normalizeFolderKey(plan.resolvedFolder) === normalizeFolderKey(input.from.folder)) ||
          (plan.targetPath !== null &&
            normalizePathForComparison(plan.targetPath) === normSourceSkillPath)
      )

      const sourceEntry = ledger.get(input.from.scope, input.from.agentId, input.from.folder)
      const results: InstallResultItem[] = []
      let mutated = false

      for (const plan of plans) {
        if (plan.action === 'blocked' || !plan.targetPath) {
          results.push({
            skillId: plan.skillId,
            scope: plan.scope,
            agentId: plan.agentId,
            folder: plan.resolvedFolder,
            status: 'blocked',
            targetPath: plan.targetPath,
            backupId: null,
            message: plan.reason
          })
          continue
        }
        if (plan.action === 'skip') {
          results.push({
            skillId: plan.skillId,
            scope: plan.scope,
            agentId: plan.agentId,
            folder: plan.resolvedFolder,
            status: 'skipped',
            targetPath: plan.targetPath,
            backupId: null,
            message: plan.reason
          })
          continue
        }

        let backupId: string | null = null
        try {
          if (plan.action === 'overwrite' && (await pathExists(plan.targetPath))) {
            const existingEntry = ledger.get(plan.scope, plan.agentId, plan.resolvedFolder)
            const backup = await createBackupSnapshot(this.deps.storage, {
              reason: 'sync',
              scope: plan.scope,
              agentId: plan.agentId,
              folder: plan.resolvedFolder,
              targetPath: plan.targetPath,
              source: existingEntry?.source ?? null,
              sourceKind: existingEntry?.sourceKind ?? null,
              skillId: existingEntry?.skillId ?? null,
              maxBackups: initialState.settings.maxBackups
            })
            backupId = backup.id
          }

          const hashInfo = await copySkillDirectory(sourceSkill.skillPath, plan.targetPath)
          const now = new Date().toISOString()
          const existingTargetEntry = ledger.get(plan.scope, plan.agentId, plan.resolvedFolder)

          ledger.set({
            scope: plan.scope,
            agentId: plan.agentId,
            folder: plan.resolvedFolder,
            source:
              sourceEntry?.source ??
              `sync:${input.from.scope}:${input.from.agentId}/${input.from.folder}`,
            sourceKind: sourceEntry?.sourceKind ?? 'local',
            skillId: sourceEntry?.skillId ?? defaultSyncFolder,
            contentHash: hashInfo.hash,
            installedAt: existingTargetEntry?.installedAt ?? now,
            updatedAt: now
          })
          mutated = true

          results.push({
            skillId: plan.skillId,
            scope: plan.scope,
            agentId: plan.agentId,
            folder: plan.resolvedFolder,
            status:
              plan.action === 'overwrite'
                ? 'overwritten'
                : plan.action === 'rename'
                  ? 'renamed'
                  : 'installed',
            targetPath: plan.targetPath,
            backupId,
            message: plan.reason
          })
        } catch (err) {
          results.push({
            skillId: plan.skillId,
            scope: plan.scope,
            agentId: plan.agentId,
            folder: plan.resolvedFolder,
            status: 'failed',
            targetPath: plan.targetPath,
            backupId,
            message: err instanceof Error ? err.message : String(err)
          })
        }
      }

      let sourceRemoved = false
      let sourceBackupId: string | null = null
      let sourceRemovalMessage: string | null = null

      if (removeSource) {
        const hasFailed = results.some((r) => r.status === 'failed')
        const hasBlocked = results.some((r) => r.status === 'blocked')
        const wroteAnyTarget = results.some(
          (r) =>
            r.status === 'installed' ||
            r.status === 'overwritten' ||
            r.status === 'renamed'
        )

        if (includesSourceTarget) {
          sourceRemovalMessage =
            'Source kept because the source location is included in targets'
        } else if (hasFailed || hasBlocked) {
          sourceRemovalMessage =
            'Source kept because one or more targets failed or were blocked'
        } else if (!wroteAnyTarget) {
          sourceRemovalMessage =
            'Source kept because all targets were skipped (no target was written)'
        } else {
          if (mutated) {
            await ledger.save(this.deps.storage)
          }
          try {
            const sourceBackup = await createBackupSnapshot(this.deps.storage, {
              reason: 'move',
              scope: sourceSkill.scope,
              agentId: sourceSkill.agentId,
              folder: sourceSkill.folder,
              targetPath: sourceSkill.skillPath,
              source: sourceSkill.source,
              sourceKind: sourceSkill.sourceKind,
              skillId: sourceSkill.sourceSkillId,
              maxBackups: initialState.settings.maxBackups
            })
            sourceBackupId = sourceBackup.id
            await removeDirSafe(sourceSkill.skillPath)
            ledger.remove(sourceSkill.scope, sourceSkill.agentId, sourceSkill.folder)
            mutated = true
            sourceRemoved = true
            sourceRemovalMessage = 'Source backed up and removed'
          } catch (err) {
            sourceRemoved = false
            sourceRemovalMessage = `Source kept because backup or removal failed: ${
              err instanceof Error ? err.message : String(err)
            }`
          }
        }
      }

      if (mutated) {
        await ledger.save(this.deps.storage)
        this.notify(sourceRemoved ? 'move' : 'sync')
      }

      const { state } = await this.computeState()
      return {
        results,
        sourceRemoved,
        sourceBackupId,
        sourceRemovalMessage,
        state
      }
    })
  }

  async uninstall(input: SkillRef & { force?: boolean }): Promise<{
    removed: boolean
    backupId: string
    targetPath: string
    state: SkillsState
  }> {
    return this.serialize(async () => {
      if (!input || (input.scope !== 'global' && input.scope !== 'project')) {
        throw pluginError('invalid_params', 'Invalid skill scope')
      }
      assertValidAgentId(input.agentId)
      if (input.folder !== '.system') {
        validateFolderName(input.folder)
      }

      const { state: initialState, ledger } = await this.computeState()
      const skill = initialState.skills.find(
        (s) =>
          s.scope === input.scope && s.agentId === input.agentId && s.folder === input.folder
      )
      if (!skill) {
        throw pluginError(
          'unavailable',
          `Skill not found: ${input.scope}/${input.agentId}/${input.folder}`
        )
      }
      if (skill.readOnly || skill.origin === 'system') {
        throw pluginError('not_permitted', 'Cannot uninstall read-only or system skill')
      }
      const writableRoot = this.getTargetRoot(initialState.agents, initialState.workspace, {
        scope: skill.scope,
        agentId: skill.agentId
      }).rootPath
      if (
        !writableRoot ||
        normalizePathForComparison(skill.rootPath) !==
          normalizePathForComparison(writableRoot) ||
        !isWithinRoot(writableRoot, skill.skillPath, { allowEqual: false }) ||
        !isWithinRoot(skill.rootPath, skill.skillPath, { allowEqual: false })
      ) {
        throw pluginError('not_permitted', 'Refusing to delete path outside writable agent skill root')
      }
      if (skill.origin === 'modified' && !input.force) {
        throw pluginError(
          'conflict',
          'Skill has local modifications; confirm with force: true to uninstall'
        )
      }

      const backup = await createBackupSnapshot(this.deps.storage, {
        reason: 'uninstall',
        scope: skill.scope,
        agentId: skill.agentId,
        folder: skill.folder,
        targetPath: skill.skillPath,
        source: skill.source,
        sourceKind: skill.sourceKind,
        skillId: skill.sourceSkillId,
        maxBackups: initialState.settings.maxBackups
      })

      await removeDirSafe(skill.skillPath)
      ledger.remove(skill.scope, skill.agentId, skill.folder)
      await ledger.save(this.deps.storage)
      this.notify('uninstall')

      const { state } = await this.computeState()
      return {
        removed: true,
        backupId: backup.id,
        targetPath: skill.skillPath,
        state
      }
    })
  }

  async update(input: SkillRef & { force?: boolean }): Promise<{
    updated: boolean
    changed: boolean
    backupId: string | null
    previousHash: string
    nextHash: string
    state: SkillsState
  }> {
    return this.serialize(async () => {
      if (!input || (input.scope !== 'global' && input.scope !== 'project')) {
        throw pluginError('invalid_params', 'Invalid skill scope')
      }
      assertValidAgentId(input.agentId)
      if (input.folder !== '.system') {
        validateFolderName(input.folder)
      }

      const { state: initialState, ledger } = await this.computeState()
      const skill = initialState.skills.find(
        (s) =>
          s.scope === input.scope && s.agentId === input.agentId && s.folder === input.folder
      )
      if (!skill) {
        throw pluginError(
          'unavailable',
          `Skill not found: ${input.scope}/${input.agentId}/${input.folder}`
        )
      }
      if (skill.readOnly || skill.origin === 'system') {
        throw pluginError('not_permitted', 'Cannot update read-only or system skill')
      }
      const writableRoot = this.getTargetRoot(initialState.agents, initialState.workspace, {
        scope: skill.scope,
        agentId: skill.agentId
      }).rootPath
      if (
        !writableRoot ||
        normalizePathForComparison(skill.rootPath) !==
          normalizePathForComparison(writableRoot) ||
        !isWithinRoot(writableRoot, skill.skillPath, { allowEqual: false }) ||
        !isWithinRoot(skill.rootPath, skill.skillPath, { allowEqual: false })
      ) {
        throw pluginError('not_permitted', 'Refusing to update path outside writable agent skill root')
      }

      const entry = ledger.get(skill.scope, skill.agentId, skill.folder)
      if (!entry || !entry.source) {
        throw pluginError(
          'invalid_params',
          'This skill has no recorded source to update from'
        )
      }
      if (skill.origin === 'modified' && !input.force) {
        throw pluginError(
          'conflict',
          'Skill has local modifications; pass force: true to overwrite with upstream'
        )
      }

      if (entry.source.startsWith('backup:')) {
        throw pluginError(
          'invalid_params',
          'This restored skill has no upstream source to update from'
        )
      }

      let resolvedSourceInput = entry.source
      let resolvedSkillId = entry.skillId
      if (entry.source.startsWith('sync:')) {
        const syncMatch = /^sync:(global|project):([^/]+)\/(.+)$/.exec(entry.source)
        if (!syncMatch) {
          throw pluginError('invalid_params', 'Invalid sync source metadata')
        }
        const [, syncScope, syncAgentId, syncFolder] = syncMatch
        const originSkill = initialState.skills.find(
          (s) => s.scope === syncScope && s.agentId === syncAgentId && s.folder === syncFolder
        )
        if (!originSkill) {
          throw pluginError(
            'unavailable',
            `Original synced skill not found: ${syncScope}/${syncAgentId}/${syncFolder}`
          )
        }
        resolvedSourceInput = originSkill.skillPath
        resolvedSkillId = path.basename(originSkill.skillPath)
      }

      const workspacePath =
        initialState.workspace.status === 'ready' ? initialState.workspace.path : null

      const bundle = await resolveSource({
        input: resolvedSourceInput,
        skillId: resolvedSkillId,
        workspacePath,
        homeDir: this.homeDir,
        stageParentDir: this.stageParentDir,
        fetchFn: this.deps.fetchFn,
        execGit: this.deps.execGit,
        timeoutMs: this.deps.timeoutMs
      })

      try {
        const upstream = bundle.skills.find((s) => s.skillId === resolvedSkillId) ?? bundle.skills[0]
        if (!upstream) {
          throw pluginError('unavailable', `Upstream skill "${resolvedSkillId}" not found`)
        }

        const previousHash = skill.contentHash
        const nextHash = upstream.contentHash

        if (previousHash === nextHash) {
          return {
            updated: false,
            changed: false,
            backupId: null,
            previousHash,
            nextHash,
            state: initialState
          }
        }

        const backup = await createBackupSnapshot(this.deps.storage, {
          reason: 'update',
          scope: skill.scope,
          agentId: skill.agentId,
          folder: skill.folder,
          targetPath: skill.skillPath,
          source: entry.source,
          sourceKind: entry.sourceKind,
          skillId: entry.skillId,
          maxBackups: initialState.settings.maxBackups
        })

        await copySkillDirectory(upstream.stagedPath, skill.skillPath)
        ledger.set({
          ...entry,
          contentHash: nextHash,
          updatedAt: new Date().toISOString()
        })
        await ledger.save(this.deps.storage)
        this.notify('update')

        const { state } = await this.computeState()
        return {
          updated: true,
          changed: true,
          backupId: backup.id,
          previousHash,
          nextHash,
          state
        }
      } finally {
        await removeDirSafe(bundle.stageDir).catch(() => {})
      }
    })
  }

  async listBackups(): Promise<{ backups: BackupSummary[] }> {
    return { backups: await listBackups(this.deps.storage) }
  }

  async restoreBackup(input: { backupId: string; force?: boolean }): Promise<{
    restored: boolean
    targetPath: string
    preRestoreBackupId: string | null
    state: SkillsState
  }> {
    return this.serialize(async () => {
      if (!input || typeof input !== 'object') {
        throw pluginError('invalid_params', 'Restore input is required')
      }
      const snapshot = await getBackupSnapshot(this.deps.storage, input.backupId)
      assertValidAgentId(snapshot.agentId)
      const folder = validateFolderName(snapshot.folder)

      const { state: initialState, ledger } = await this.computeState()
      const { rootPath, reason } = this.getTargetRoot(
        initialState.agents,
        initialState.workspace,
        { scope: snapshot.scope, agentId: snapshot.agentId }
      )
      if (!rootPath) {
        throw pluginError('unavailable', reason ?? 'Target agent root is not available')
      }

      const destDir = path.join(rootPath, folder)
      if (!isWithinRoot(rootPath, destDir, { allowEqual: false })) {
        throw pluginError('invalid_params', 'Backup target escapes agent root')
      }

      const matchingSkills = initialState.skills.filter(
        (s) =>
          s.scope === snapshot.scope &&
          s.agentId === snapshot.agentId &&
          normalizeFolderKey(s.folder) === normalizeFolderKey(folder)
      )
      if (matchingSkills.some((s) => s.readOnly || s.origin === 'system')) {
        throw pluginError('not_permitted', 'Cannot overwrite read-only or system skill')
      }
      const existingSkill = matchingSkills[0]

      let preRestoreBackupId: string | null = null
      if (await pathExists(destDir)) {
        if (
          (existingSkill?.origin === 'modified' || existingSkill?.origin === 'external' || !existingSkill) &&
          !input.force
        ) {
          throw pluginError(
            'conflict',
            'Target directory already exists; pass force: true to overwrite during restore'
          )
        }
        const preBackup = await createBackupSnapshot(this.deps.storage, {
          reason: 'restore',
          scope: snapshot.scope,
          agentId: snapshot.agentId,
          folder,
          targetPath: destDir,
          source: existingSkill?.source ?? null,
          sourceKind: existingSkill?.sourceKind ?? null,
          skillId: existingSkill?.sourceSkillId ?? null,
          maxBackups: initialState.settings.maxBackups
        })
        preRestoreBackupId = preBackup.id
      }

      const files = snapshot.files.map((f) => ({
        relPath: f.relPath,
        data: Buffer.from(f.base64, 'base64')
      }))
      const hashInfo = await writeSkillFilesAtomically(destDir, files)

      const now = new Date().toISOString()
      const prevEntry = ledger.get(snapshot.scope, snapshot.agentId, folder)
      if (snapshot.source || prevEntry) {
        ledger.set({
          scope: snapshot.scope,
          agentId: snapshot.agentId,
          folder,
          source: snapshot.source ?? prevEntry?.source ?? `backup:${snapshot.id}`,
          sourceKind: snapshot.sourceKind ?? prevEntry?.sourceKind ?? 'local',
          skillId: snapshot.skillId ?? prevEntry?.skillId ?? folder,
          contentHash: hashInfo.hash,
          installedAt: prevEntry?.installedAt ?? now,
          updatedAt: now
        })
        await ledger.save(this.deps.storage)
      }

      this.notify('restore')
      const { state } = await this.computeState()
      return {
        restored: true,
        targetPath: destDir,
        preRestoreBackupId,
        state
      }
    })
  }

  async deleteBackup(input: {
    backupId: string
  }): Promise<{ deleted: boolean; backups: BackupSummary[] }> {
    return this.serialize(() => {
      if (!input || typeof input !== 'object') {
        throw pluginError('invalid_params', 'Backup id is required')
      }
      return deleteBackupSnapshot(this.deps.storage, input.backupId)
    })
  }

  notifyWorkspaceChanged(): void {
    this.notify('workspace')
  }
}
