/**
 * Mock data and mock worker answers for Skills Market.
 *
 * `createMockRequests` stands in for `src/worker.ts`: it answers every
 * `skills.*` request the panel makes with realistic data, and keeps the world
 * mutable so install/uninstall/delete visibly change the next state.
 */
import type { MockRequests } from 'orca/testing'
import type {
  AgentTargetInfo,
  BackupReason,
  BackupSummary,
  ConflictPolicy,
  InstallPlanAction,
  InstallPlanItem,
  InstallResultItem,
  InstallTarget,
  InstalledSkillInfo,
  PluginSettings,
  PreviewSkillItem,
  PreviewSourceResult,
  ReadSkillContentResult,
  SearchSkillResult,
  SkillRef,
  SkillScope,
  SkillsState,
  SourceKind,
  WorkspaceContextInfo
} from './protocol.ts'

export const HOME = 'C:/Users/Admin'
export const WORKSPACE_PATH =
  'C:/Users/Admin/orca/workspaces/orca-plugin-skills-market/skills-market-v1'

export const WORKSPACE_READY: WorkspaceContextInfo = {
  status: 'ready',
  workspaceId: 'ws-skills-market',
  displayName: 'skills-market',
  branch: 'skills-market-v1',
  path: WORKSPACE_PATH,
  hostId: 'local',
  reason: null
}

export const WORKSPACE_NONE: WorkspaceContextInfo = {
  status: 'none',
  workspaceId: null,
  displayName: null,
  branch: null,
  path: null,
  hostId: null,
  reason: 'No workspace is currently focused. Global skills remain available.'
}

export const DEFAULT_SETTINGS: PluginSettings = {
  defaultScope: 'global',
  defaultAgents: ['universal', 'claude'],
  defaultConflictPolicy: 'overwrite',
  maxBackups: 20
}

export function makeAgents(): AgentTargetInfo[] {
  return [
    {
      agentId: 'universal',
      label: 'Shared (.agents)',
      globalRoot: `${HOME}/.agents/skills`,
      globalExists: true,
      globalWritable: true,
      projectRoot: `${WORKSPACE_PATH}/.agents/skills`,
      projectExists: false,
      projectWritable: true,
      secondaryGlobalRoots: []
    },
    {
      agentId: 'codex',
      label: 'Codex',
      globalRoot: `${HOME}/.codex/skills`,
      globalExists: true,
      globalWritable: true,
      projectRoot: `${WORKSPACE_PATH}/.codex/skills`,
      projectExists: true,
      projectWritable: true,
      secondaryGlobalRoots: [
        { path: `${HOME}/.codex/skills/.system`, exists: true, readOnly: true }
      ]
    },
    {
      agentId: 'claude',
      label: 'Claude',
      globalRoot: `${HOME}/.claude/skills`,
      globalExists: false,
      globalWritable: true,
      projectRoot: `${WORKSPACE_PATH}/.claude/skills`,
      projectExists: true,
      projectWritable: true,
      secondaryGlobalRoots: []
    },
    {
      agentId: 'cursor',
      label: 'Cursor',
      globalRoot: `${HOME}/.cursor/skills`,
      globalExists: true,
      globalWritable: true,
      projectRoot: null,
      projectExists: false,
      projectWritable: false,
      secondaryGlobalRoots: [
        { path: `${HOME}/.cursor/skills-cursor`, exists: true, readOnly: true }
      ]
    }
  ]
}

export function skillDoc(name: string, description: string, marker: string): string {
  return [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    '---',
    '',
    `# ${name}`,
    '',
    marker,
    '',
    '## Workflow',
    '',
    '1. Read the target files.',
    '2. Apply the skill playbook.',
    '3. Report the result.',
    ''
  ].join('\n')
}

type SkillSeed = {
  scope: SkillScope
  agentId: string
  agentLabel: string
  folder: string
  name: string
  description: string
  rootPath: string
  origin: InstalledSkillInfo['origin']
  readOnly?: boolean
  source?: string | null
  sourceKind?: SourceKind | null
  sourceSkillId?: string | null
  filesCount: number
  totalBytes: number
  tags?: string[]
  marker: string
}

function frozenAt(index: number): string {
  return `2026-02-${String(10 - index).padStart(2, '0')}T09:15:00.000Z`
}

export function makeSkill(seed: SkillSeed, index: number): InstalledSkillInfo {
  return {
    scope: seed.scope,
    agentId: seed.agentId,
    agentLabel: seed.agentLabel,
    folder: seed.folder,
    name: seed.name,
    description: seed.description,
    rootPath: seed.rootPath,
    skillPath: `${seed.rootPath}/${seed.folder}`,
    origin: seed.origin,
    readOnly: seed.readOnly === true,
    source: seed.source ?? null,
    sourceKind: seed.sourceKind ?? null,
    sourceSkillId: seed.sourceSkillId ?? null,
    contentHash: `hash-${seed.folder}-${index}`,
    installedAt: frozenAt(index),
    updatedAt: frozenAt(index),
    filesCount: seed.filesCount,
    totalBytes: seed.totalBytes,
    frontmatter: { name: seed.name, description: seed.description },
    tags: seed.tags ?? []
  }
}

export const SKILL_MARKERS: Record<string, string> = {
  'pdf-toolkit': 'pdf-toolkit-body-marker',
  'code-review': 'code-review-body-marker',
  '.system': 'system-sandbox-body-marker',
  'frontend-design': 'frontend-design-body-marker',
  'docs-writer': 'docs-writer-body-marker',
  'legacy-helper': 'legacy-helper-body-marker'
}

export function makeInstalledSkills(): InstalledSkillInfo[] {
  return [
    makeSkill(
      {
        scope: 'global',
        agentId: 'universal',
        agentLabel: 'Shared (.agents)',
        folder: 'pdf-toolkit',
        name: 'PDF Toolkit',
        description: 'Extract, merge and annotate PDFs from the command line.',
        rootPath: `${HOME}/.agents/skills`,
        origin: 'managed',
        source: 'anthropics/skills',
        sourceKind: 'github',
        sourceSkillId: 'pdf-toolkit',
        filesCount: 6,
        totalBytes: 18_432,
        marker: SKILL_MARKERS['pdf-toolkit']
      },
      0
    ),
    makeSkill(
      {
        scope: 'global',
        agentId: 'codex',
        agentLabel: 'Codex',
        folder: 'code-review',
        name: 'Code Review',
        description: 'Review diffs for regressions before merging.',
        rootPath: `${HOME}/.codex/skills`,
        origin: 'modified',
        source: 'acme/agent-skills',
        sourceKind: 'github',
        sourceSkillId: 'code-review',
        filesCount: 4,
        totalBytes: 9_216,
        marker: SKILL_MARKERS['code-review']
      },
      1
    ),
    makeSkill(
      {
        scope: 'global',
        agentId: 'codex',
        agentLabel: 'Codex',
        folder: '.system',
        name: 'System Sandbox',
        description: 'Built-in read-only helpers shipped with Codex.',
        rootPath: `${HOME}/.codex/skills/.system`,
        origin: 'system',
        readOnly: true,
        filesCount: 2,
        totalBytes: 1_024,
        tags: ['system'],
        marker: SKILL_MARKERS['.system']
      },
      2
    ),
    makeSkill(
      {
        scope: 'project',
        agentId: 'claude',
        agentLabel: 'Claude',
        folder: 'frontend-design',
        name: 'Frontend Design',
        description: 'Design accessible interfaces with a consistent visual language.',
        rootPath: `${WORKSPACE_PATH}/.claude/skills`,
        origin: 'managed',
        source: 'vercel-labs/agent-skills',
        sourceKind: 'github',
        sourceSkillId: 'frontend-design',
        filesCount: 8,
        totalBytes: 65_536,
        tags: ['project'],
        marker: SKILL_MARKERS['frontend-design']
      },
      3
    ),
    makeSkill(
      {
        scope: 'project',
        agentId: 'universal',
        agentLabel: 'Shared (.agents)',
        folder: 'docs-writer',
        name: 'Docs Writer',
        description: 'Turn rough notes into concise reference documentation.',
        rootPath: `${WORKSPACE_PATH}/.agents/skills`,
        origin: 'external',
        filesCount: 3,
        totalBytes: 4_096,
        tags: ['project'],
        marker: SKILL_MARKERS['docs-writer']
      },
      4
    ),
    makeSkill(
      {
        scope: 'global',
        agentId: 'cursor',
        agentLabel: 'Cursor',
        folder: 'legacy-helper',
        name: 'Legacy Helper',
        description: 'Legacy Cursor helpers kept read-only for reference.',
        rootPath: `${HOME}/.cursor/skills-cursor`,
        origin: 'system',
        readOnly: true,
        filesCount: 2,
        totalBytes: 2_048,
        tags: ['system'],
        marker: SKILL_MARKERS['legacy-helper']
      },
      5
    )
  ]
}

export function makeBackups(): BackupSummary[] {
  return [
    {
      id: 'bk_overwrite_0001',
      createdAt: '2026-02-10T09:15:00.000Z',
      reason: 'overwrite',
      scope: 'global',
      agentId: 'codex',
      folder: 'code-review',
      targetPath: `${HOME}/.codex/skills/code-review`,
      source: 'acme/agent-skills',
      filesCount: 4,
      totalBytes: 9_216
    },
    {
      id: 'bk_uninstall_0002',
      createdAt: '2026-02-08T11:40:00.000Z',
      reason: 'uninstall',
      scope: 'global',
      agentId: 'universal',
      folder: 'pdf-toolkit',
      targetPath: `${HOME}/.agents/skills/pdf-toolkit`,
      source: 'anthropics/skills',
      filesCount: 6,
      totalBytes: 18_432
    },
    {
      id: 'bk_restore_0003',
      createdAt: '2026-02-05T16:05:00.000Z',
      reason: 'restore',
      scope: 'project',
      agentId: 'claude',
      folder: 'frontend-design',
      targetPath: `${WORKSPACE_PATH}/.claude/skills/frontend-design`,
      source: 'vercel-labs/agent-skills',
      filesCount: 8,
      totalBytes: 65_536
    }
  ]
}

export function defaultState(): SkillsState {
  return {
    workspace: { ...WORKSPACE_READY },
    agents: makeAgents(),
    skills: makeInstalledSkills(),
    backups: makeBackups(),
    settings: { ...DEFAULT_SETTINGS, defaultAgents: [...DEFAULT_SETTINGS.defaultAgents] }
  }
}

/** No project workspace: only global skills remain, and the panel must keep working. */
export function globalOnlyState(): SkillsState {
  const base = defaultState()
  return {
    ...base,
    workspace: { ...WORKSPACE_NONE },
    skills: base.skills.filter((skill) => skill.scope === 'global')
  }
}

export function emptyState(): SkillsState {
  return {
    ...defaultState(),
    workspace: { ...WORKSPACE_NONE },
    skills: [],
    backups: []
  }
}

/**
 * One folder deployed in three global agent roots, with one missing and one
 * drifted copy, so cross-agent distribution and alignment can be seen.
 */
export function deployedState(): SkillsState {
  const state = defaultState()
  const source = state.skills.find((skill) => skill.folder === 'pdf-toolkit')
  if (!source) return state
  const identical: InstalledSkillInfo = {
    ...source,
    agentId: 'claude',
    agentLabel: 'Claude',
    rootPath: `${HOME}/.claude/skills`,
    skillPath: `${HOME}/.claude/skills/pdf-toolkit`
  }
  const drifted: InstalledSkillInfo = {
    ...source,
    agentId: 'codex',
    agentLabel: 'Codex',
    rootPath: `${HOME}/.codex/skills`,
    skillPath: `${HOME}/.codex/skills/pdf-toolkit`,
    contentHash: `${source.contentHash}-drift`
  }
  return { ...state, skills: [...state.skills, identical, drifted] }
}

export const SEARCH_HITS: SearchSkillResult[] = [
  {
    id: 'anthropics/skills/pdf-toolkit',
    source: 'anthropics/skills',
    skillId: 'pdf-toolkit',
    name: 'PDF Toolkit',
    installs: 1_900_000,
    installed: true,
    installedScopes: ['global'],
    installedAgents: ['universal']
  },
  {
    id: 'acme/agent-skills/code-review',
    source: 'acme/agent-skills',
    skillId: 'code-review',
    name: 'Code Review',
    installs: 978_600,
    installed: true,
    installedScopes: ['global'],
    installedAgents: ['codex']
  },
  {
    id: 'vercel-labs/agent-skills/frontend-design',
    source: 'vercel-labs/agent-skills',
    skillId: 'frontend-design',
    name: 'Frontend Design',
    installs: 245_300,
    installed: true,
    installedScopes: ['project'],
    installedAgents: ['claude']
  },
  {
    id: 'open.feishu.cn/sheets-sync',
    source: 'open.feishu.cn',
    skillId: 'sheets-sync',
    name: 'Feishu Sheets Sync',
    installs: 42_100,
    installed: false,
    installedScopes: [],
    installedAgents: []
  },
  {
    id: 'obra/superpowers/brainstorming',
    source: 'obra/superpowers',
    skillId: 'brainstorming',
    name: 'Brainstorming',
    installs: 12_800,
    installed: false,
    installedScopes: [],
    installedAgents: []
  }
]

function titleCase(slug: string): string {
  return slug
    .split(/[-_/.]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function sourceKindFor(input: string): SourceKind {
  const trimmed = input.trim()
  if (/^(?:git@|https?:\/\/.+\.git$)/i.test(trimmed)) return 'git'
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) return 'github'
  if (
    trimmed.startsWith('/') ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith('~') ||
    trimmed.includes('\\')
  ) {
    return 'local'
  }
  return 'well-known'
}

function skillFromInput(
  input: string,
  skillId: string | undefined
): PreviewSkillItem[] {
  const trimmed = input.trim()
  const local = sourceKindFor(trimmed) === 'local'
  if (local && !skillId) {
    // A local folder can hold more than one skill; the panel lets you pick.
    const folder = trimmed.split(/[\\/]/).filter(Boolean).pop() ?? 'imported'
    return [
      previewSkill(folder, 'Imported from a local folder.', 3, 6_144),
      previewSkill('helper-skill', 'Helper skill found beside the imported one.', 2, 2_048)
    ]
  }
  const id =
    skillId ??
    (trimmed.split(/[\\/]/).filter(Boolean).pop() ?? 'imported').replace(/\.git$/i, '')
  return [previewSkill(id, `Preview of ${id}.`, 4, 8_192)]
}

function previewSkill(
  skillId: string,
  description: string,
  filesCount: number,
  totalBytes: number
): PreviewSkillItem {
  return {
    skillId,
    name: titleCase(skillId) || skillId,
    description,
    frontmatter: { name: titleCase(skillId) || skillId, description },
    filesCount,
    totalBytes,
    rawSkillMdPreview: skillDoc(
      titleCase(skillId) || skillId,
      description,
      `${skillId}-preview-marker`
    )
  }
}

export function previewFor(input: string, skillId?: string): PreviewSourceResult {
  const trimmed = input.trim()
  const kind = sourceKindFor(trimmed)
  const label =
    kind === 'github' || kind === 'git'
      ? trimmed
      : kind === 'well-known'
        ? trimmed.replace(/^https?:\/\//, '').replace(/\/+$/, '')
        : trimmed
  return {
    previewId: `pv_${(skillId ?? label).replace(/[^A-Za-z0-9_.-]+/g, '_')}`,
    sourceLabel: label,
    sourceKind: kind,
    resolvedSource:
      kind === 'github'
        ? trimmed
        : kind === 'git'
          ? trimmed
          : kind === 'well-known'
            ? `https://${label}/.well-known/skills/index.json`
            : trimmed,
    skills: skillFromInput(trimmed, skillId)
  }
}

function findSkill(
  state: SkillsState,
  ref: SkillRef
): InstalledSkillInfo | undefined {
  return state.skills.find(
    (skill) =>
      skill.scope === ref.scope &&
      skill.agentId === ref.agentId &&
      skill.folder === ref.folder
  )
}

function filesFor(skill: InstalledSkillInfo): Array<{ relPath: string; size: number }> {
  const files = [
    { relPath: 'SKILL.md', size: 480 },
    { relPath: 'README.md', size: 220 }
  ]
  for (let index = 2; index < skill.filesCount; index += 1) {
    files.push({ relPath: `scripts/step-${index}.py`, size: 512 * index })
  }
  return files
}

export function readContentFor(
  state: SkillsState,
  ref: SkillRef
): ReadSkillContentResult {
  const skill = findSkill(state, ref)
  if (!skill) {
    throw new Error(`Skill not found: ${ref.scope}/${ref.agentId}/${ref.folder}`)
  }
  const marker = SKILL_MARKERS[skill.folder] ?? `${skill.folder}-body-marker`
  return {
    scope: skill.scope,
    agentId: skill.agentId,
    folder: skill.folder,
    name: skill.name,
    description: skill.description,
    frontmatter: skill.frontmatter,
    skillMd: skillDoc(skill.name, skill.description, marker),
    files: filesFor(skill),
    origin: skill.origin,
    readOnly: skill.readOnly,
    contentHash: skill.contentHash
  }
}

function targetRoot(
  state: SkillsState,
  target: InstallTarget
): { rootPath: string | null; reason: string | null } {
  const agent = state.agents.find((entry) => entry.agentId === target.agentId)
  if (!agent) {
    return { rootPath: null, reason: `Unknown agent target: ${target.agentId}` }
  }
  if (target.scope === 'global') {
    return { rootPath: agent.globalRoot, reason: null }
  }
  if (state.workspace.status !== 'ready') {
    return {
      rootPath: null,
      reason: state.workspace.reason ?? 'Project scope requires a ready local workspace'
    }
  }
  return { rootPath: agent.projectRoot, reason: null }
}

export function makePlan(
  state: SkillsState,
  options: {
    selectedSkills: readonly string[]
    targets: readonly InstallTarget[]
    conflictPolicy: ConflictPolicy
  }
): InstallPlanItem[] {
  const plans: InstallPlanItem[] = []
  const existing = new Map<string, InstalledSkillInfo>()
  for (const skill of state.skills) {
    const key = `${skill.scope}:${skill.agentId}:${skill.folder}`
    const prev = existing.get(key)
    if (!prev || skill.readOnly || skill.origin === 'system') {
      existing.set(key, skill)
    }
  }
  for (const skillId of options.selectedSkills) {
    for (const target of options.targets) {
      const folder = target.folderName ?? skillId
      const root = targetRoot(state, target)
      const current = existing.get(`${target.scope}:${target.agentId}:${folder}`)
      if (!root.rootPath) {
        plans.push({
          skillId,
          scope: target.scope,
          agentId: target.agentId,
          folder,
          resolvedFolder: folder,
          action: 'blocked' as InstallPlanAction,
          reason: root.reason ?? 'Target is not writable',
          targetPath: null,
          existingOrigin: current?.origin ?? null,
          drift: false,
          backupWillBeCreated: false
        })
        continue
      }
      const targetPath = `${root.rootPath}/${folder}`
      if (current && (current.readOnly || current.origin === 'system')) {
        if (options.conflictPolicy === 'rename') {
          plans.push({
            skillId,
            scope: target.scope,
            agentId: target.agentId,
            folder,
            resolvedFolder: `${folder}-2`,
            action: 'rename',
            reason: `Existing system skill preserved; installing as ${folder}-2`,
            targetPath: `${root.rootPath}/${folder}-2`,
            existingOrigin: current.origin,
            drift: current.origin === 'external',
            backupWillBeCreated: false
          })
        } else {
          plans.push({
            skillId,
            scope: target.scope,
            agentId: target.agentId,
            folder,
            resolvedFolder: folder,
            action: 'blocked',
            reason: 'Target is a read-only system skill',
            targetPath,
            existingOrigin: current.origin,
            drift: current.origin === 'external',
            backupWillBeCreated: false
          })
        }
        continue
      }
      if (!current) {
        plans.push({
          skillId,
          scope: target.scope,
          agentId: target.agentId,
          folder,
          resolvedFolder: folder,
          action: 'install',
          reason: 'New installation',
          targetPath,
          existingOrigin: null,
          drift: false,
          backupWillBeCreated: false
        })
        continue
      }
      const drift = current.origin === 'modified' || current.origin === 'external'
      if (options.conflictPolicy === 'skip') {
        plans.push({
          skillId,
          scope: target.scope,
          agentId: target.agentId,
          folder,
          resolvedFolder: folder,
          action: 'skip',
          reason: 'Target already exists (policy: skip)',
          targetPath,
          existingOrigin: current.origin,
          drift,
          backupWillBeCreated: false
        })
      } else if (options.conflictPolicy === 'rename') {
        plans.push({
          skillId,
          scope: target.scope,
          agentId: target.agentId,
          folder,
          resolvedFolder: `${folder}-2`,
          action: 'rename',
          reason: `Existing folder kept; installing as ${folder}-2`,
          targetPath: `${root.rootPath}/${folder}-2`,
          existingOrigin: current.origin,
          drift,
          backupWillBeCreated: false
        })
      } else {
        plans.push({
          skillId,
          scope: target.scope,
          agentId: target.agentId,
          folder,
          resolvedFolder: folder,
          action: 'overwrite',
          reason: drift
            ? 'Will back up existing local/modified skill and overwrite'
            : 'Will back up existing skill and overwrite',
          targetPath,
          existingOrigin: current.origin,
          drift,
          backupWillBeCreated: true
        })
      }
    }
  }
  return plans
}

function statusFor(action: InstallPlanAction): InstallResultItem['status'] {
  if (action === 'install') return 'installed'
  if (action === 'blocked') return 'blocked'
  if (action === 'skip') return 'skipped'
  if (action === 'rename') return 'renamed'
  return 'overwritten'
}

export type InstallInput = {
  previewId: string
  selectedSkills: string[]
  targets: InstallTarget[]
  conflictPolicy: ConflictPolicy
}

export function resultsFor(state: SkillsState, input: InstallInput): InstallResultItem[] {
  return makePlan(state, input).map((plan) => ({
    skillId: plan.skillId,
    scope: plan.scope,
    agentId: plan.agentId,
    folder: plan.resolvedFolder,
    status: statusFor(plan.action),
    targetPath: plan.targetPath,
    backupId: plan.action === 'overwrite' ? 'bk_overwrite_0009' : null,
    message: plan.reason
  }))
}

export function syncResultsFor(
  state: SkillsState,
  input: { from: SkillRef; targets: InstallTarget[]; conflictPolicy: ConflictPolicy }
): InstallResultItem[] {
  const syncFolder = input.from.folder === '.system' ? 'system-skill' : input.from.folder
  return input.targets.map((target) => {
    const folder = target.folderName ?? syncFolder
    if (
      target.scope === input.from.scope &&
      target.agentId === input.from.agentId &&
      folder === input.from.folder
    ) {
      const root = targetRoot(state, target)
      return {
        skillId: syncFolder,
        scope: target.scope,
        agentId: target.agentId,
        folder,
        status: 'skipped' as const,
        targetPath: root.rootPath ? `${root.rootPath}/${folder}` : null,
        backupId: null,
        message: 'Source and target are identical'
      }
    }
    const plan = makePlan(state, {
      selectedSkills: [syncFolder],
      targets: [target],
      conflictPolicy: input.conflictPolicy
    })[0]!
    return {
      skillId: plan.skillId,
      scope: plan.scope,
      agentId: plan.agentId,
      folder: plan.resolvedFolder,
      status: statusFor(plan.action),
      targetPath: plan.targetPath,
      backupId: plan.action === 'overwrite' ? 'bk_sync_0008' : null,
      message: plan.reason
    }
  })
}

/**
 * Writes the kept sync results into the mock world, exactly as the worker would:
 * each installed/overwritten/renamed target becomes a copy with the source's hash.
 */
function applySyncCopies(
  state: SkillsState,
  from: InstalledSkillInfo,
  results: readonly InstallResultItem[]
): SkillsState {
  const next = [...state.skills]
  for (const result of results) {
    if (
      result.status !== 'installed' &&
      result.status !== 'renamed' &&
      result.status !== 'overwritten'
    ) {
      continue
    }
    const index = next.findIndex(
      (skill) =>
        skill.scope === result.scope &&
        skill.agentId === result.agentId &&
        skill.folder === result.folder
    )
    const agent = state.agents.find((entry) => entry.agentId === result.agentId)
    const entry: InstalledSkillInfo = {
      scope: result.scope,
      agentId: result.agentId,
      agentLabel: agent?.label ?? result.agentId,
      folder: result.folder,
      name: from.name,
      description: from.description,
      rootPath:
        result.scope === 'global' ? agent?.globalRoot ?? '' : agent?.projectRoot ?? '',
      skillPath: result.targetPath ?? '',
      origin: 'managed',
      readOnly: false,
      source: from.source ?? `sync:${from.scope}:${from.agentId}/${from.folder}`,
      sourceKind: from.sourceKind ?? 'local',
      sourceSkillId: from.sourceSkillId ?? from.folder,
      contentHash: from.contentHash,
      installedAt: from.installedAt,
      updatedAt: '2026-02-12T08:00:00.000Z',
      filesCount: from.filesCount,
      totalBytes: from.totalBytes,
      frontmatter: { ...from.frontmatter },
      tags: [...from.tags]
    }
    if (index >= 0) next[index] = entry
    else next.push(entry)
  }
  return { ...state, skills: next }
}

/** A `move` snapshot for the removed source, numbered like the worker's backups. */
function moveBackupFor(state: SkillsState, skill: InstalledSkillInfo): BackupSummary {
  const count = state.backups.filter((backup) => backup.reason === 'move').length + 1
  return {
    id: `bk_move_${String(count).padStart(4, '0')}`,
    createdAt: '2026-02-12T10:00:00.000Z',
    reason: 'move',
    scope: skill.scope,
    agentId: skill.agentId,
    folder: skill.folder,
    targetPath: skill.skillPath,
    source: skill.source,
    filesCount: skill.filesCount,
    totalBytes: skill.totalBytes
  }
}

/* World ------------------------------------------------------------------ */

export type FixtureWorld = {
  state: SkillsState
  hits: SearchSkillResult[]
  /** previewId -> resolved source, so install can label the new skill. */
  installSources: Record<string, string>
}

export function createWorld(overrides?: {
  state?: SkillsState
  hits?: SearchSkillResult[]
}): FixtureWorld {
  return {
    state: overrides?.state ?? defaultState(),
    hits: overrides?.hits ?? SEARCH_HITS,
    installSources: {}
  }
}

function appendInstalled(
  state: SkillsState,
  input: InstallInput,
  results: readonly InstallResultItem[],
  source: string
): SkillsState {
  const next = [...state.skills]
  for (const result of results) {
    if (
      result.status !== 'installed' &&
      result.status !== 'renamed' &&
      result.status !== 'overwritten'
    ) {
      continue
    }
    const index = next.findIndex(
      (skill) =>
        skill.scope === result.scope &&
        skill.agentId === result.agentId &&
        skill.folder === result.folder
    )
    const agent = state.agents.find((entry) => entry.agentId === result.agentId)
    const entry: InstalledSkillInfo = {
      scope: result.scope,
      agentId: result.agentId,
      agentLabel: agent?.label ?? result.agentId,
      folder: result.folder,
      name: titleCase(result.folder),
      description: `Installed from ${source}.`,
      rootPath:
        result.scope === 'global'
          ? agent?.globalRoot ?? ''
          : agent?.projectRoot ?? '',
      skillPath: result.targetPath ?? '',
      origin: 'managed',
      readOnly: false,
      source,
      sourceKind: 'github',
      sourceSkillId: result.skillId,
      contentHash: `hash-${result.folder}`,
      installedAt: '2026-02-12T08:00:00.000Z',
      updatedAt: '2026-02-12T08:00:00.000Z',
      filesCount: 4,
      totalBytes: 8_192,
      frontmatter: {},
      tags: []
    }
    if (index >= 0) next[index] = entry
    else next.push(entry)
  }
  return { ...state, skills: next }
}

export function createMockRequests(world: FixtureWorld): MockRequests {
  const requests: MockRequests = {
    'skills.getState': () => world.state,
    'skills.refresh': () => world.state,
    'skills.search': (input: { query: string; limit?: number }) => ({
      query: input?.query ?? '',
      skills: world.hits.slice(0, input?.limit ?? 20)
    }),
    'skills.previewSource': (input: { input: string; skillId?: string }) => {
      const preview = previewFor(input.input, input.skillId)
      world.installSources[preview.previewId] = preview.resolvedSource
      return preview
    },
    'skills.readContent': (ref: SkillRef) => readContentFor(world.state, ref),
    'skills.planInstall': (input: InstallInput) => ({
      previewId: input.previewId,
      plans: makePlan(world.state, input)
    }),
    'skills.install': (input: InstallInput) => {
      const results = resultsFor(world.state, input)
      const source = world.installSources[input.previewId] ?? 'local'
      world.state = appendInstalled(world.state, input, results, source)
      return { results, state: world.state }
    },
    'skills.sync': (input: {
      from: SkillRef
      targets: InstallTarget[]
      conflictPolicy: ConflictPolicy
      removeSource?: boolean
      forceRemoveSource?: boolean
    }) => {
      const from = findSkill(world.state, input.from)
      if (!from) {
        throw new Error(
          `Source skill not found: ${input.from.scope}/${input.from.agentId}/${input.from.folder}`
        )
      }

      // The worker refuses an impossible move before it touches any target.
      const removeSource = input.removeSource === true
      if (removeSource && (from.readOnly || from.origin === 'system')) {
        throw new Error('Cannot remove read-only or system skill source')
      }
      if (removeSource && from.origin === 'modified' && input.forceRemoveSource !== true) {
        throw new Error(
          'Source skill has local modifications (drift); pass forceRemoveSource: true to remove source'
        )
      }

      const results = syncResultsFor(world.state, input)
      world.state = applySyncCopies(world.state, from, results)

      let sourceRemoved = false
      let sourceBackupId: string | null = null
      let sourceRemovalMessage: string | null = null

      if (removeSource) {
        const includesSourceTarget = input.targets.some(
          (target) =>
            target.scope === input.from.scope &&
            target.agentId === input.from.agentId &&
            (target.folderName ?? input.from.folder) === input.from.folder
        )
        const hasFailed = results.some(
          (result) => result.status === 'failed' || result.status === 'blocked'
        )
        const wroteAny = results.some(
          (result) =>
            result.status === 'installed' ||
            result.status === 'overwritten' ||
            result.status === 'renamed'
        )
        if (includesSourceTarget) {
          sourceRemovalMessage =
            'Source kept because the source location is included in targets'
        } else if (hasFailed) {
          sourceRemovalMessage =
            'Source kept because one or more targets failed or were blocked'
        } else if (!wroteAny) {
          sourceRemovalMessage =
            'Source kept because all targets were skipped (no target was written)'
        } else {
          const backup = moveBackupFor(world.state, from)
          world.state = {
            ...world.state,
            skills: world.state.skills.filter(
              (skill) =>
                !(
                  skill.scope === from.scope &&
                  skill.agentId === from.agentId &&
                  skill.folder === from.folder
                )
            ),
            backups: [backup, ...world.state.backups]
          }
          sourceRemoved = true
          sourceBackupId = backup.id
          sourceRemovalMessage = 'Source backed up and removed'
        }
      }

      return {
        results,
        sourceRemoved,
        sourceBackupId,
        sourceRemovalMessage,
        state: world.state
      }
    },
    'skills.uninstall': (input: SkillRef & { force?: boolean }) => {
      const target = `${input.scope}/${input.agentId}/${input.folder}`
      world.state = {
        ...world.state,
        skills: world.state.skills.filter(
          (skill) =>
            !(
              skill.scope === input.scope &&
              skill.agentId === input.agentId &&
              skill.folder === input.folder
            )
        )
      }
      return {
        removed: true,
        backupId: 'bk_uninstall_0009',
        targetPath: `C:/backup-target/${target}`,
        state: world.state
      }
    },
    'skills.update': (input: SkillRef & { force?: boolean }) => ({
      updated: true,
      changed: true,
      backupId: 'bk_update_0009',
      previousHash: 'hash-previous',
      nextHash: 'hash-next',
      state: world.state
    }),
    'skills.listBackups': () => ({ backups: world.state.backups }),
    'skills.restoreBackup': (input: { backupId: string; force?: boolean }) => ({
      restored: true,
      targetPath: `${WORKSPACE_PATH}/.codex/skills/code-review`,
      preRestoreBackupId: 'bk_pre_restore_0009',
      state: world.state
    }),
    'skills.deleteBackup': (input: { backupId: string }) => {
      world.state = {
        ...world.state,
        backups: world.state.backups.filter((backup) => backup.id !== input.backupId)
      }
      return { deleted: true, backups: world.state.backups }
    },
    'skills.saveSettings': (input: Partial<PluginSettings>) => {
      const settings: PluginSettings = { ...world.state.settings, ...input }
      world.state = { ...world.state, settings }
      return { settings }
    }
  }
  return requests
}

/** A small helper for tests that need the mixed-reason backup colors. */
export const BACKUP_REASONS: BackupReason[] = ['overwrite', 'uninstall', 'restore']
