import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  AgentTargetInfo,
  InstalledSkillInfo,
  SkillOrigin,
  SkillScope,
  WorkspaceContextInfo
} from '../protocol.ts'
import { parseSkillMarkdown } from './frontmatter.ts'
import { hashSkillDirectory, pathExists, validateFolderName } from './fs-safe.ts'
import type { LedgerStore } from './ledger.ts'

export type AgentDefinition = {
  agentId: string
  label: string
  getGlobalRoot: (homeDir: string, env: NodeJS.ProcessEnv) => string
  getSecondaryGlobalRoots?: (
    homeDir: string,
    env: NodeJS.ProcessEnv
  ) => Array<{ path: string; readOnly: boolean; isSystem: boolean; tags: string[] }>
  getProjectRoot?: (workspacePath: string) => string
}

export type WorkspaceRow = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  path: string
  branch: string | null
  hostId: string | null
}

export type FocusedWorkspaceContext = {
  workspaceId?: string
  branch: string
  displayName: string
}

export const AGENT_DEFINITIONS: readonly AgentDefinition[] = [
  {
    agentId: 'universal',
    label: 'Shared (.agents)',
    getGlobalRoot: (home) => path.join(home, '.agents', 'skills'),
    getProjectRoot: (ws) => path.join(ws, '.agents', 'skills')
  },
  {
    agentId: 'antigravity',
    label: 'Antigravity',
    getGlobalRoot: (home) => path.join(home, '.gemini', 'config', 'skills'),
    getSecondaryGlobalRoots: (home) => [
      {
        path: path.join(home, '.gemini', 'antigravity', 'skills'),
        readOnly: true,
        isSystem: false,
        tags: ['secondary', 'legacy-antigravity']
      }
    ]
  },
  {
    agentId: 'codex',
    label: 'Codex',
    getGlobalRoot: (home, env) =>
      path.join(env.CODEX_HOME?.trim() || path.join(home, '.codex'), 'skills'),
    getSecondaryGlobalRoots: (home, env) => [
      {
        path: path.join(env.CODEX_HOME?.trim() || path.join(home, '.codex'), 'skills', '.system'),
        readOnly: true,
        isSystem: true,
        tags: ['system']
      }
    ],
    getProjectRoot: (ws) => path.join(ws, '.codex', 'skills')
  },
  {
    agentId: 'codebuddy',
    label: 'CodeBuddy',
    getGlobalRoot: (home) => path.join(home, '.codebuddy', 'skills'),
    getProjectRoot: (ws) => path.join(ws, '.codebuddy', 'skills')
  },
  {
    agentId: 'copilot',
    label: 'GitHub Copilot',
    getGlobalRoot: (home) => path.join(home, '.copilot', 'skills'),
    getProjectRoot: (ws) => path.join(ws, '.copilot', 'skills')
  },
  {
    agentId: 'grok',
    label: 'Grok',
    getGlobalRoot: (home) => path.join(home, '.grok', 'skills'),
    getProjectRoot: (ws) => path.join(ws, '.grok', 'skills')
  },
  {
    agentId: 'dsh',
    label: 'DeepSeek Harness',
    getGlobalRoot: (home) => path.join(home, '.dsh', 'skills'),
    getProjectRoot: (ws) => path.join(ws, '.dsh', 'skills')
  },
  {
    agentId: 'claude',
    label: 'Claude',
    getGlobalRoot: (home, env) =>
      path.join(env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude'), 'skills'),
    getProjectRoot: (ws) => path.join(ws, '.claude', 'skills')
  },
  {
    agentId: 'cursor',
    label: 'Cursor',
    getGlobalRoot: (home) => path.join(home, '.cursor', 'skills'),
    getSecondaryGlobalRoots: (home) => [
      {
        path: path.join(home, '.cursor', 'skills-cursor'),
        readOnly: true,
        isSystem: true,
        tags: ['system']
      }
    ],
    getProjectRoot: (ws) => path.join(ws, '.cursor', 'skills')
  },
  {
    agentId: 'opencode',
    label: 'OpenCode',
    getGlobalRoot: (home, env) =>
      path.join(env.XDG_CONFIG_HOME?.trim() || path.join(home, '.config'), 'opencode', 'skills'),
    getProjectRoot: (ws) => path.join(ws, '.config', 'opencode', 'skills')
  }
]

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function classifyWorkspace(
  context: FocusedWorkspaceContext | null,
  workspaces: readonly WorkspaceRow[],
  homeDir: string
): WorkspaceContextInfo {
  if (!context) {
    return {
      status: 'none',
      workspaceId: null,
      displayName: null,
      branch: null,
      path: null,
      hostId: null,
      reason: 'No workspace is currently focused. Global skills remain available.'
    }
  }

  let matched: WorkspaceRow | undefined
  if (context.workspaceId) {
    matched = workspaces.find((ws) => ws.id === context.workspaceId)
  }
  if (!matched) {
    const byName = workspaces.filter((ws) => ws.name === context.displayName)
    if (byName.length === 1) {
      matched = byName[0]
    }
  }

  if (!matched || !matched.path) {
    return {
      status: 'none',
      workspaceId: context.workspaceId ?? null,
      displayName: context.displayName ?? null,
      branch: context.branch ?? null,
      path: null,
      hostId: null,
      reason: 'Focused workspace path is unavailable. Global skills remain available.'
    }
  }

  if (matched.hostId && matched.hostId !== 'local') {
    const isWslHost = matched.hostId.toLowerCase().startsWith('wsl')
    return {
      status: isWslHost ? 'wsl' : 'remote',
      workspaceId: matched.id,
      displayName: context.displayName ?? matched.name ?? null,
      branch: matched.branch ?? context.branch ?? null,
      path: matched.path,
      hostId: matched.hostId,
      reason: isWslHost
        ? 'WSL workspace focused; project filesystem scanning is disabled. Global skills remain available.'
        : 'Remote workspace focused; project filesystem scanning is disabled. Global skills remain available.'
    }
  }

  if (/^(\\\\|\/\/)wsl(\.localhost|\$)?(\\|\/)/i.test(matched.path)) {
    return {
      status: 'wsl',
      workspaceId: matched.id,
      displayName: context.displayName ?? matched.name ?? null,
      branch: matched.branch ?? context.branch ?? null,
      path: matched.path,
      hostId: matched.hostId ?? null,
      reason: 'WSL path detected; project filesystem scanning is disabled. Global skills remain available.'
    }
  }

  if (normalizePathForCompare(matched.path) === normalizePathForCompare(homeDir)) {
    return {
      status: 'home',
      workspaceId: matched.id,
      displayName: context.displayName ?? matched.name ?? null,
      branch: matched.branch ?? context.branch ?? null,
      path: matched.path,
      hostId: matched.hostId ?? null,
      reason: 'Home directory workspace focused; project scope disabled to avoid duplicate scanning. Global skills remain available.'
    }
  }

  return {
    status: 'ready',
    workspaceId: matched.id,
    displayName: context.displayName ?? matched.name ?? null,
    branch: matched.branch ?? context.branch ?? null,
    path: matched.path,
    hostId: matched.hostId ?? 'local',
    reason: null
  }
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const st = await fs.stat(dirPath)
    return st.isDirectory()
  } catch {
    return false
  }
}

export async function detectAgentTargets(options: {
  homeDir: string
  env: NodeJS.ProcessEnv
  workspace: WorkspaceContextInfo
}): Promise<AgentTargetInfo[]> {
  const { homeDir, env, workspace } = options
  const projectReadyPath = workspace.status === 'ready' && workspace.path ? workspace.path : null

  const targets: AgentTargetInfo[] = []
  for (const def of AGENT_DEFINITIONS) {
    const globalRoot = def.getGlobalRoot(homeDir, env)
    const globalExists = await isDirectory(globalRoot)
    const projectRoot = projectReadyPath && def.getProjectRoot ? def.getProjectRoot(projectReadyPath) : null
    const projectExists = projectRoot ? await isDirectory(projectRoot) : false

    const secondaryGlobalRoots: AgentTargetInfo['secondaryGlobalRoots'] = []
    if (def.getSecondaryGlobalRoots) {
      for (const sec of def.getSecondaryGlobalRoots(homeDir, env)) {
        const exists = await isDirectory(sec.path)
        if (exists) {
          secondaryGlobalRoots.push({
            path: sec.path,
            exists,
            readOnly: sec.readOnly
          })
        }
      }
    }

    targets.push({
      agentId: def.agentId,
      label: def.label,
      globalRoot,
      globalExists,
      globalWritable: true,
      projectRoot,
      projectExists,
      projectWritable: projectRoot !== null,
      secondaryGlobalRoots
    })
  }

  if (projectReadyPath) {
    const extraProjectSkillsDir = path.join(projectReadyPath, 'skills')
    if (await isDirectory(extraProjectSkillsDir)) {
      const hasBotMarker =
        (await pathExists(path.join(projectReadyPath, 'AGENTS.md'))) ||
        (await pathExists(path.join(projectReadyPath, 'bot.json')))
      targets.push({
        agentId: 'project',
        label: hasBotMarker ? 'Bot / Project (skills/)' : 'Project (skills/)',
        globalRoot: '',
        globalExists: false,
        globalWritable: false,
        projectRoot: extraProjectSkillsDir,
        projectExists: true,
        projectWritable: true,
        secondaryGlobalRoots: []
      })
    }
  }

  return targets
}

async function scanSkillRoot(options: {
  scope: SkillScope
  agentId: string
  agentLabel: string
  rootPath: string
  isSystemRoot: boolean
  readOnlyRoot: boolean
  baseTags: string[]
  ledger: LedgerStore
}): Promise<InstalledSkillInfo[]> {
  const { scope, agentId, agentLabel, rootPath, isSystemRoot, readOnlyRoot, baseTags, ledger } =
    options
  if (!(await isDirectory(rootPath))) {
    return []
  }

  const results: InstalledSkillInfo[] = []
  let dirEntries: import('node:fs').Dirent[]
  try {
    dirEntries = await fs.readdir(rootPath, { withFileTypes: true })
  } catch {
    return []
  }
  dirEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  for (const entry of dirEntries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue

    // Codex .system is scanned via its secondary system root; skip it in the writable root scan.
    if (agentId === 'codex' && entry.name === '.system' && !isSystemRoot) {
      continue
    }

    try {
      validateFolderName(entry.name)
    } catch {
      continue
    }

    const skillPath = path.join(rootPath, entry.name)
    if (!(await isDirectory(skillPath))) continue

    const skillMdPath = path.join(skillPath, 'SKILL.md')
    if (!(await pathExists(skillMdPath))) continue

    // Validate & hash the directory FIRST so escaping symlinks (including SKILL.md) are rejected before reading.
    let hashInfo: Awaited<ReturnType<typeof hashSkillDirectory>>
    try {
      hashInfo = await hashSkillDirectory(skillPath)
    } catch {
      continue
    }

    const skillMdFile = hashInfo.files.find((f) => f.relPosixPath === 'SKILL.md')
    if (!skillMdFile) continue

    let rawMd = ''
    try {
      rawMd = await fs.readFile(skillMdFile.absPath, 'utf8')
    } catch {
      continue
    }

    const parsed = parseSkillMarkdown(rawMd)
    const ledgerEntry =
      isSystemRoot || readOnlyRoot ? undefined : ledger.get(scope, agentId, entry.name)

    let origin: SkillOrigin
    let readOnly = readOnlyRoot
    if (isSystemRoot) {
      origin = 'system'
      readOnly = true
    } else if (readOnlyRoot) {
      origin = 'external'
      readOnly = true
    } else if (!ledgerEntry) {
      origin = 'external'
    } else if (ledgerEntry.contentHash === hashInfo.hash) {
      origin = 'managed'
    } else {
      origin = 'modified'
    }

    results.push({
      scope,
      agentId,
      agentLabel,
      folder: entry.name,
      name: parsed.name ?? entry.name,
      description: parsed.description,
      rootPath,
      skillPath,
      origin,
      readOnly,
      source: ledgerEntry?.source ?? null,
      sourceKind: ledgerEntry?.sourceKind ?? null,
      sourceSkillId: ledgerEntry?.skillId ?? null,
      contentHash: hashInfo.hash,
      installedAt: ledgerEntry?.installedAt ?? null,
      updatedAt: ledgerEntry?.updatedAt ?? null,
      filesCount: hashInfo.filesCount,
      totalBytes: hashInfo.totalBytes,
      frontmatter: parsed.frontmatter,
      tags: [...baseTags]
    })
  }

  return results
}

export async function scanAllSkills(options: {
  homeDir: string
  env: NodeJS.ProcessEnv
  workspace: WorkspaceContextInfo
  targets: readonly AgentTargetInfo[]
  ledger: LedgerStore
}): Promise<InstalledSkillInfo[]> {
  const { homeDir, env, workspace, targets, ledger } = options
  const skills: InstalledSkillInfo[] = []

  const defById = new Map(AGENT_DEFINITIONS.map((d) => [d.agentId, d]))

  for (const target of targets) {
    const def = defById.get(target.agentId)

    // Global root
    if (target.globalRoot && target.globalExists) {
      skills.push(
        ...(await scanSkillRoot({
          scope: 'global',
          agentId: target.agentId,
          agentLabel: target.label,
          rootPath: target.globalRoot,
          isSystemRoot: false,
          readOnlyRoot: false,
          baseTags: [],
          ledger
        }))
      )
    }

    // Secondary global roots (e.g. Codex .system, Cursor skills-cursor, legacy Antigravity)
    if (def?.getSecondaryGlobalRoots) {
      for (const sec of def.getSecondaryGlobalRoots(homeDir, env)) {
        if (await isDirectory(sec.path)) {
          skills.push(
            ...(await scanSkillRoot({
              scope: 'global',
              agentId: target.agentId,
              agentLabel: target.label,
              rootPath: sec.path,
              isSystemRoot: sec.isSystem,
              readOnlyRoot: sec.readOnly,
              baseTags: sec.tags,
              ledger
            }))
          )
        }
      }
    }

    // Project root
    if (workspace.status === 'ready' && target.projectRoot && target.projectExists) {
      const tags: string[] = []
      if (target.agentId === 'project' && workspace.path) {
        const hasBotMarker =
          (await pathExists(path.join(workspace.path, 'AGENTS.md'))) ||
          (await pathExists(path.join(workspace.path, 'bot.json')))
        tags.push(...(hasBotMarker ? ['bot-skills', 'project'] : ['project']))
      }
      skills.push(
        ...(await scanSkillRoot({
          scope: 'project',
          agentId: target.agentId,
          agentLabel: target.label,
          rootPath: target.projectRoot,
          isSystemRoot: false,
          readOnlyRoot: false,
          baseTags: tags,
          ledger
        }))
      )
    }
  }

  return skills
}
