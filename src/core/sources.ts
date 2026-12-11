import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { JsonValue } from 'orca'
import type { PreviewSkillItem, SourceKind } from '../protocol.ts'
import { pluginError } from './errors.ts'
import { parseSkillMarkdown } from './frontmatter.ts'
import {
  copySkillDirectory,
  hashSkillDirectory,
  isWithinRoot,
  pathExists,
  removeDirSafe,
  validateFolderName,
  validateRelativeFilePath
} from './fs-safe.ts'

const execFileAsync = promisify(execFile)

const DEFAULT_TIMEOUT_MS = 20_000
const MAX_SKILL_MD_PREVIEW_CHARS = 32_768
const MAX_WELL_KNOWN_FILE_BYTES = 2 * 1024 * 1024
const MAX_DISCOVER_DEPTH = 5

export type FetchLike = (
  input: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string> }
) => Promise<{
  ok: boolean
  status: number
  statusText: string
  json(): Promise<unknown>
  arrayBuffer(): Promise<ArrayBuffer>
}>

export type ExecGitLike = (
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number }
) => Promise<{ stdout: string; stderr: string }>

export type SearchSkillsShEntry = {
  id: string
  source: string
  skillId: string
  name: string
  installs: number
}

export type StagedSkill = PreviewSkillItem & {
  stagedPath: string
  contentHash: string
  localOriginPath: string | null
}

export type ResolvedSourceBundle = {
  sourceLabel: string
  sourceKind: SourceKind
  resolvedSource: string
  stageDir: string
  skills: StagedSkill[]
}

export async function defaultExecGit(
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number }
): Promise<{ stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync('git', args, {
      env: options.env,
      timeout: options.timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true
    })
    return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') }
  } catch (err) {
    const e = err as { killed?: boolean; code?: string | number; stderr?: string; message?: string }
    if (e.killed || e.code === 'ETIMEDOUT') {
      throw pluginError('timeout', 'Git clone timed out', true)
    }
    const detail = (e.stderr || e.message || 'Git operation failed').trim()
    throw pluginError('unavailable', `Git failed: ${detail}`)
  }
}

async function fetchWithTimeout(
  fetchFn: FetchLike,
  url: string,
  timeoutMs: number
): Promise<Awaited<ReturnType<FetchLike>>> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchFn(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json, text/plain, */*' }
    })
    if (!res.ok) {
      throw pluginError(
        res.status === 429 ? 'rate_limited' : 'unavailable',
        `HTTP ${res.status} ${res.statusText} from ${url}`,
        res.status >= 500 || res.status === 429
      )
    }
    return res
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') {
      throw pluginError('timeout', `Request timed out for ${url}`, true)
    }
    if ((err as { code?: string })?.code) {
      throw err
    }
    throw pluginError('unavailable', `Network request failed for ${url}: ${(err as Error).message}`)
  } finally {
    clearTimeout(timer)
  }
}

export async function searchSkillsSh(options: {
  query: string
  limit?: number
  fetchFn?: FetchLike
  timeoutMs?: number
}): Promise<{ query: string; skills: SearchSkillsShEntry[] }> {
  const query = options.query.trim()
  if (!query) {
    return { query: '', skills: [] }
  }

  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)))
  const fetchFn = options.fetchFn ?? (globalThis.fetch as unknown as FetchLike)
  if (!fetchFn) {
    throw pluginError('unavailable', 'Fetch API is not available in this runtime')
  }

  const url = `https://skills.sh/api/search?q=${encodeURIComponent(query)}&limit=${limit}`
  const res = await fetchWithTimeout(fetchFn, url, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)

  let data: unknown
  try {
    data = await res.json()
  } catch {
    throw pluginError('action_failed', 'Invalid JSON response from skills.sh search API')
  }

  const rawList =
    data && typeof data === 'object' && Array.isArray((data as { skills?: unknown[] }).skills)
      ? (data as { skills: unknown[] }).skills
      : []

  const normalized: SearchSkillsShEntry[] = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const r = item as Record<string, unknown>
    const source = typeof r.source === 'string' ? r.source.trim() : ''
    const skillId = typeof r.skillId === 'string' ? r.skillId.trim() : ''
    const name = typeof r.name === 'string' ? r.name.trim() : skillId
    const id = typeof r.id === 'string' ? r.id.trim() : `${source}/${skillId}`
    const installs =
      typeof r.installs === 'number' && Number.isFinite(r.installs) ? r.installs : Number(r.installs) || 0

    if (!source || !skillId) continue
    normalized.push({
      id,
      source,
      skillId,
      name: name || skillId,
      installs
    })
  }

  normalized.sort((a, b) => {
    if (b.installs !== a.installs) return b.installs - a.installs
    const nameCmp = a.name.localeCompare(b.name)
    if (nameCmp !== 0) return nameCmp
    return a.id.localeCompare(b.id)
  })

  return { query, skills: normalized }
}

const GITHUB_SHORTHAND_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const BARE_DOMAIN_RE = /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?::\d{1,5})?$/
const WELL_KNOWN_URL_RE = /^https?:\/\/([^/]+)\/\.well-known\/skills\/index\.json(?:\?.*)?$/i

export type ClassifiedSourceInput =
  | { kind: 'github'; repo: string; cloneUrl: string; label: string }
  | { kind: 'git'; cloneUrl: string; label: string }
  | { kind: 'well-known'; domain: string; indexUrl: string; label: string }
  | { kind: 'local'; rawPath: string; label: string }

export function classifySourceInput(rawInput: string): ClassifiedSourceInput {
  const trimmed = rawInput.trim()
  if (!trimmed) {
    throw pluginError('invalid_params', 'Source input must not be empty')
  }

  const wkMatch = WELL_KNOWN_URL_RE.exec(trimmed)
  if (wkMatch) {
    const domain = wkMatch[1]
    return {
      kind: 'well-known',
      domain,
      indexUrl: `https://${domain}/.well-known/skills/index.json`,
      label: domain
    }
  }

  if (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('ssh://') ||
    trimmed.startsWith('git://') ||
    trimmed.startsWith('git@')
  ) {
    // Check if an https://domain or https://domain/ URL with no path is actually a well-known domain
    if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
      try {
        const u = new URL(trimmed)
        if ((u.pathname === '/' || u.pathname === '') && !u.search && !u.hash) {
          return {
            kind: 'well-known',
            domain: u.host,
            indexUrl: `https://${u.host}/.well-known/skills/index.json`,
            label: u.host
          }
        }
      } catch {
        throw pluginError('invalid_params', `Invalid URL: ${trimmed}`)
      }
    }
    return {
      kind: 'git',
      cloneUrl: trimmed,
      label: trimmed
    }
  }

  // Local path indicators take precedence over shorthand/domain matching
  if (
    trimmed === '~' ||
    trimmed.startsWith('~/') ||
    trimmed.startsWith('~\\') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('.\\') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('..\\') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return {
      kind: 'local',
      rawPath: trimmed,
      label: trimmed
    }
  }

  if (GITHUB_SHORTHAND_RE.test(trimmed)) {
    const [owner, repo] = trimmed.split('/')
    if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
      throw pluginError('invalid_params', `Invalid GitHub repository: ${trimmed}`)
    }
    const cleanRepo = repo.endsWith('.git') ? repo.slice(0, -4) : repo
    const slug = `${owner}/${cleanRepo}`
    return {
      kind: 'github',
      repo: slug,
      cloneUrl: `https://github.com/${slug}.git`,
      label: slug
    }
  }

  if (BARE_DOMAIN_RE.test(trimmed) && !trimmed.startsWith('.')) {
    return {
      kind: 'well-known',
      domain: trimmed,
      indexUrl: `https://${trimmed}/.well-known/skills/index.json`,
      label: trimmed
    }
  }

  return {
    kind: 'local',
    rawPath: trimmed,
    label: trimmed
  }
}

async function discoverSkillDirs(
  rootDir: string,
  maxDepth = MAX_DISCOVER_DEPTH
): Promise<Array<{ dir: string; depth: number }>> {
  const found: Array<{ dir: string; depth: number }> = []

  async function walk(currentDir: string, depth: number): Promise<void> {
    if (await pathExists(path.join(currentDir, 'SKILL.md'))) {
      found.push({ dir: currentDir, depth })
      return
    }
    if (depth >= maxDepth) return

    let entries: import('node:fs').Dirent[]
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.system') {
        continue
      }
      await walk(path.join(currentDir, entry.name), depth + 1)
    }
  }

  await walk(rootDir, 0)
  return found
}

function inferRepoBaseName(cloneUrl: string): string {
  const cleaned = cloneUrl.replace(/[\\/]+$/, '').replace(/\.git$/i, '')
  const lastSlash = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf(':'))
  const base = lastSlash >= 0 ? cleaned.slice(lastSlash + 1) : cleaned
  return base || 'skill'
}

async function stageDiscoveredSkill(options: {
  sourceDir: string
  suggestedSkillId: string
  stageSkillsRoot: string
  localOriginPath: string | null
}): Promise<StagedSkill> {
  const { sourceDir, suggestedSkillId, stageSkillsRoot, localOriginPath } = options
  const rawMd = await fs.readFile(path.join(sourceDir, 'SKILL.md'), 'utf8')
  const parsed = parseSkillMarkdown(rawMd)

  const candidateId = suggestedSkillId
  const skillId = validateFolderName(candidateId)
  const stagedPath = path.join(stageSkillsRoot, skillId)
  const hashInfo = await copySkillDirectory(sourceDir, stagedPath)

  const rawSkillMdPreview =
    rawMd.length > MAX_SKILL_MD_PREVIEW_CHARS
      ? `${rawMd.slice(0, MAX_SKILL_MD_PREVIEW_CHARS)}\n... [truncated]`
      : rawMd

  return {
    skillId,
    name: parsed.name ?? skillId,
    description: parsed.description,
    frontmatter: parsed.frontmatter as Record<string, JsonValue>,
    filesCount: hashInfo.filesCount,
    totalBytes: hashInfo.totalBytes,
    rawSkillMdPreview,
    stagedPath,
    contentHash: hashInfo.hash,
    localOriginPath
  }
}

export async function resolveSource(options: {
  input: string
  skillId?: string
  workspacePath: string | null
  homeDir: string
  stageParentDir: string
  fetchFn?: FetchLike
  execGit?: ExecGitLike
  timeoutMs?: number
}): Promise<ResolvedSourceBundle> {
  const classified = classifySourceInput(options.input)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const stageDir = path.join(options.stageParentDir, `preview_${crypto.randomUUID()}`)
  const stageSkillsRoot = path.join(stageDir, 'skills')
  await fs.mkdir(stageSkillsRoot, { recursive: true })

  try {
    if (classified.kind === 'github' || classified.kind === 'git') {
      const execGit = options.execGit ?? defaultExecGit
      const repoDir = path.join(stageDir, 'repo')
      const gitEnv: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0'
      }
      await execGit(['clone', '--depth', '1', '--', classified.cloneUrl, repoDir], {
        env: gitEnv,
        timeoutMs
      })

      const discovered = await discoverSkillDirs(repoDir)
      if (discovered.length === 0) {
        throw pluginError('invalid_params', `No skills (SKILL.md) found in ${classified.label}`)
      }

      const fallbackRootId = inferRepoBaseName(classified.cloneUrl)
      const staged: StagedSkill[] = []
      const seenIds = new Set<string>()

      for (const item of discovered) {
        const candidateId = item.depth === 0 ? fallbackRootId : path.basename(item.dir)
        if (options.skillId && candidateId !== options.skillId) continue
        if (seenIds.has(candidateId)) continue
        seenIds.add(candidateId)

        staged.push(
          await stageDiscoveredSkill({
            sourceDir: item.dir,
            suggestedSkillId: candidateId,
            stageSkillsRoot,
            localOriginPath: null
          })
        )
      }

      if (staged.length === 0) {
        throw pluginError(
          'invalid_params',
          options.skillId
            ? `Skill "${options.skillId}" not found in ${classified.label}`
            : `No valid skills found in ${classified.label}`
        )
      }

      return {
        sourceLabel: classified.label,
        sourceKind: classified.kind,
        resolvedSource: classified.kind === 'github' ? classified.repo : classified.cloneUrl,
        stageDir,
        skills: staged
      }
    }

    if (classified.kind === 'well-known') {
      const fetchFn = options.fetchFn ?? (globalThis.fetch as unknown as FetchLike)
      if (!fetchFn) {
        throw pluginError('unavailable', 'Fetch API is not available in this runtime')
      }

      const indexRes = await fetchWithTimeout(fetchFn, classified.indexUrl, timeoutMs)
      let indexJson: unknown
      try {
        indexJson = await indexRes.json()
      } catch {
        throw pluginError('action_failed', `Invalid JSON in ${classified.indexUrl}`)
      }

      const rawSkills =
        indexJson &&
        typeof indexJson === 'object' &&
        Array.isArray((indexJson as { skills?: unknown[] }).skills)
          ? (indexJson as { skills: unknown[] }).skills
          : null

      if (!rawSkills || rawSkills.length === 0) {
        throw pluginError('invalid_params', `No skills listed in ${classified.indexUrl}`)
      }

      const staged: StagedSkill[] = []
      for (const entry of rawSkills) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        const rec = entry as Record<string, unknown>
        if (typeof rec.name !== 'string') continue
        const skillName = validateFolderName(rec.name.trim())
        if (options.skillId && skillName !== options.skillId) continue

        const rawFiles = Array.isArray(rec.files)
          ? rec.files.filter((f): f is string => typeof f === 'string')
          : []
        const fileSet = new Set<string>(['SKILL.md'])
        for (const rf of rawFiles) {
          fileSet.add(validateRelativeFilePath(rf))
        }

        const targetSkillDir = path.join(stageSkillsRoot, skillName)
        await fs.mkdir(targetSkillDir, { recursive: true })

        let totalFetchedBytes = 0
        for (const relFile of fileSet) {
          const encodedRel = relFile.split('/').map(encodeURIComponent).join('/')
          const fileUrl = `https://${classified.domain}/.well-known/skills/${encodeURIComponent(skillName)}/${encodedRel}`
          const fileRes = await fetchWithTimeout(fetchFn, fileUrl, timeoutMs)
          const buf = Buffer.from(await fileRes.arrayBuffer())
          totalFetchedBytes += buf.byteLength
          if (totalFetchedBytes > MAX_WELL_KNOWN_FILE_BYTES * 8 || buf.byteLength > MAX_WELL_KNOWN_FILE_BYTES) {
            throw pluginError('too_large', `Well-known skill "${skillName}" exceeds size limit`)
          }

          const destFile = path.resolve(targetSkillDir, ...relFile.split('/'))
          if (!isWithinRoot(targetSkillDir, destFile, { allowEqual: false })) {
            throw pluginError('invalid_params', `Path escape blocked for ${relFile}`)
          }
          await fs.mkdir(path.dirname(destFile), { recursive: true })
          await fs.writeFile(destFile, buf)
        }

        const rawMd = await fs.readFile(path.join(targetSkillDir, 'SKILL.md'), 'utf8')
        const parsed = parseSkillMarkdown(rawMd)
        const hashInfo = await hashSkillDirectory(targetSkillDir)
        const rawSkillMdPreview =
          rawMd.length > MAX_SKILL_MD_PREVIEW_CHARS
            ? `${rawMd.slice(0, MAX_SKILL_MD_PREVIEW_CHARS)}\n... [truncated]`
            : rawMd

        staged.push({
          skillId: skillName,
          name: parsed.name ?? skillName,
          description: parsed.description || (typeof rec.description === 'string' ? rec.description : ''),
          frontmatter: parsed.frontmatter as Record<string, JsonValue>,
          filesCount: hashInfo.filesCount,
          totalBytes: hashInfo.totalBytes,
          rawSkillMdPreview,
          stagedPath: targetSkillDir,
          contentHash: hashInfo.hash,
          localOriginPath: null
        })
      }

      if (staged.length === 0) {
        throw pluginError(
          'invalid_params',
          options.skillId
            ? `Skill "${options.skillId}" not found in ${classified.indexUrl}`
            : `No valid skills found in ${classified.indexUrl}`
        )
      }

      return {
        sourceLabel: classified.label,
        sourceKind: 'well-known',
        resolvedSource: classified.domain,
        stageDir,
        skills: staged
      }
    }

    // Local path
    let resolvedLocal: string
    const rawPath = classified.rawPath
    if (rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
      const rest = rawPath.slice(1).replace(/^[\\/]+/, '')
      resolvedLocal = rest ? path.join(options.homeDir, rest) : options.homeDir
    } else if (path.isAbsolute(rawPath)) {
      resolvedLocal = path.resolve(rawPath)
    } else {
      if (!options.workspacePath) {
        throw pluginError(
          'invalid_params',
          'Relative local paths require an active local workspace'
        )
      }
      resolvedLocal = path.resolve(options.workspacePath, rawPath)
    }

    let st: import('node:fs').Stats
    try {
      st = await fs.stat(resolvedLocal)
    } catch {
      throw pluginError('unavailable', `Local skill path does not exist: ${resolvedLocal}`)
    }
    if (!st.isDirectory()) {
      throw pluginError('invalid_params', `Local skill path is not a directory: ${resolvedLocal}`)
    }

    const discovered = await discoverSkillDirs(resolvedLocal)
    if (discovered.length === 0) {
      throw pluginError('invalid_params', `No SKILL.md found in ${resolvedLocal}`)
    }

    const staged: StagedSkill[] = []
    const seenIds = new Set<string>()

    for (const item of discovered) {
      const candidateId = path.basename(item.dir)
      if (options.skillId && candidateId !== options.skillId) continue
      if (seenIds.has(candidateId)) continue
      seenIds.add(candidateId)

      staged.push(
        await stageDiscoveredSkill({
          sourceDir: item.dir,
          suggestedSkillId: candidateId,
          stageSkillsRoot,
          localOriginPath: path.resolve(item.dir)
        })
      )
    }

    if (staged.length === 0) {
      throw pluginError(
        'invalid_params',
        options.skillId
          ? `Skill "${options.skillId}" not found in ${resolvedLocal}`
          : `No valid skills found in ${resolvedLocal}`
      )
    }

    return {
      sourceLabel: resolvedLocal,
      sourceKind: 'local',
      resolvedSource: resolvedLocal,
      stageDir,
      skills: staged
    }
  } catch (err) {
    await removeDirSafe(stageDir).catch(() => {})
    throw err
  }
}
