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
  isPrototypeKey,
  isWithinRoot,
  normalizePathForComparison,
  removeDirSafe,
  validateFolderName,
  validateRelativeFilePath
} from './fs-safe.ts'

const execFileAsync = promisify(execFile)

const DEFAULT_TIMEOUT_MS = 20_000
const MAX_SKILL_MD_PREVIEW_CHARS = 32_768
const MAX_WELL_KNOWN_SKILLS = 100
const MAX_WELL_KNOWN_FILES_PER_SKILL = 200
const MAX_WELL_KNOWN_FILE_BYTES = 2 * 1024 * 1024
const MAX_WELL_KNOWN_TOTAL_BYTES = 16 * 1024 * 1024
const MAX_DISCOVER_DEPTH = 5
const CONTROL_OR_SPACE_RE = /[\u0000-\u0020\u007f]/
const DOMAIN_LABEL_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/
const GIT_SCP_RE = /^git@([A-Za-z0-9.-]+):([^\s]+)$/

export type FetchLike = (
  input: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string> }
) => Promise<{
  ok: boolean
  status: number
  statusText: string
  url?: string
  headers?: { get(name: string): string | null }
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
  timeoutMs: number,
  options?: { requirePublicHttps?: boolean }
): Promise<Awaited<ReturnType<FetchLike>>> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchFn(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json, text/plain, */*' }
    })
    if (options?.requirePublicHttps && typeof res.url === 'string' && res.url.length > 0) {
      let finalUrl: URL
      try {
        finalUrl = new URL(res.url)
      } catch {
        throw pluginError('invalid_params', `Blocked invalid redirect URL: ${res.url}`)
      }
      if (finalUrl.protocol !== 'https:') {
        throw pluginError('invalid_params', `Blocked non-HTTPS redirect: ${res.url}`)
      }
      validateSafeHost(finalUrl.host, { requirePublicDomain: true })
    }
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
    const rawInstalls = typeof r.installs === 'number' ? r.installs : Number(r.installs)
    const installs =
      Number.isFinite(rawInstalls) && rawInstalls >= 0 ? Math.floor(rawInstalls) : 0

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
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//

function isPrivateOrLocalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, '')
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.includes(':') ||
    lower.startsWith('[')
  ) {
    return true
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower)
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true
    }
  }
  return false
}

function validateSafeHost(host: string, options?: { requirePublicDomain?: boolean }): string {
  if (!host || CONTROL_OR_SPACE_RE.test(host)) {
    throw pluginError('invalid_params', `Invalid host: ${host}`)
  }
  let hostname = host
  let portStr = ''
  const colonIdx = host.lastIndexOf(':')
  if (colonIdx !== -1 && !host.includes('[')) {
    hostname = host.slice(0, colonIdx)
    portStr = host.slice(colonIdx + 1)
    if (!/^\d{1,5}$/.test(portStr)) {
      throw pluginError('invalid_params', `Invalid port in host: ${host}`)
    }
    const portNum = Number(portStr)
    if (portNum < 1 || portNum > 65535) {
      throw pluginError('invalid_params', `Port out of range in host: ${host}`)
    }
  }
  if (!hostname || hostname.startsWith('-') || hostname.includes('..')) {
    throw pluginError('invalid_params', `Invalid hostname: ${host}`)
  }
  const labels = hostname.split('.')
  const minLabels = options?.requirePublicDomain ? 2 : 1
  if (labels.length < minLabels || labels.some((label) => !DOMAIN_LABEL_RE.test(label))) {
    throw pluginError('invalid_params', `Invalid domain name: ${host}`)
  }
  if (options?.requirePublicDomain && isPrivateOrLocalHost(hostname)) {
    throw pluginError('invalid_params', `Blocked private or local well-known host: ${host}`)
  }
  return portStr ? `${hostname}:${portStr}` : hostname
}

function validateGitScpUrl(raw: string): string {
  if (CONTROL_OR_SPACE_RE.test(raw) || raw.startsWith('-')) {
    throw pluginError('invalid_params', `Invalid Git SSH URL: ${raw}`)
  }
  const match = GIT_SCP_RE.exec(raw)
  if (!match) {
    throw pluginError('invalid_params', `Invalid Git SSH URL: ${raw}`)
  }
  const host = match[1]
  const repoPath = match[2]
  if (!host || host.startsWith('-') || host.includes('..')) {
    throw pluginError('invalid_params', `Invalid Git SSH hostname: ${raw}`)
  }
  const labels = host.split('.')
  if (labels.some((label) => !DOMAIN_LABEL_RE.test(label))) {
    throw pluginError('invalid_params', `Invalid Git SSH hostname: ${raw}`)
  }
  if (
    !repoPath ||
    repoPath.startsWith('-') ||
    repoPath.startsWith('/') ||
    repoPath.includes('..') ||
    repoPath.includes('\\')
  ) {
    throw pluginError('invalid_params', `Invalid Git SSH repository path: ${raw}`)
  }
  return raw
}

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
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw pluginError('invalid_params', 'Source input contains invalid control characters')
  }

  // Block git CLI option injection and unsafe remote-helper prefixes (e.g. ext::, fd::)
  if (trimmed.startsWith('-')) {
    throw pluginError('invalid_params', `Source input must not start with '-': ${trimmed}`)
  }
  if (/^(ext|fd)::/i.test(trimmed)) {
    throw pluginError('invalid_params', `Unsupported Git remote helper syntax: ${trimmed}`)
  }

  if (trimmed.startsWith('git@')) {
    const safeUrl = validateGitScpUrl(trimmed)
    return {
      kind: 'git',
      cloneUrl: safeUrl,
      label: safeUrl
    }
  }

  if (SCHEME_RE.test(trimmed)) {
    if (CONTROL_OR_SPACE_RE.test(trimmed)) {
      throw pluginError('invalid_params', `URL must not contain whitespace: ${trimmed}`)
    }
    let u: URL
    try {
      u = new URL(trimmed)
    } catch {
      throw pluginError('invalid_params', `Invalid URL: ${trimmed}`)
    }

    if (u.protocol === 'https:') {
      if (u.username || u.password) {
        throw pluginError('invalid_params', 'HTTPS source URL must not embed credentials')
      }
      if (u.pathname.toLowerCase() === '/.well-known/skills/index.json') {
        const domain = validateSafeHost(u.host, { requirePublicDomain: true })
        return {
          kind: 'well-known',
          domain,
          indexUrl: `https://${domain}/.well-known/skills/index.json`,
          label: domain
        }
      }
      if ((u.pathname === '/' || u.pathname === '') && !u.search && !u.hash) {
        const domain = validateSafeHost(u.host, { requirePublicDomain: true })
        return {
          kind: 'well-known',
          domain,
          indexUrl: `https://${domain}/.well-known/skills/index.json`,
          label: domain
        }
      }
      validateSafeHost(u.host)
      return {
        kind: 'git',
        cloneUrl: trimmed,
        label: trimmed
      }
    }

    if (u.protocol === 'ssh:') {
      if (u.username.startsWith('-') || u.hostname.startsWith('-')) {
        throw pluginError('invalid_params', `Unsafe SSH URL: ${trimmed}`)
      }
      validateSafeHost(u.host)
      if (!u.pathname || u.pathname === '/' || u.pathname.includes('..')) {
        throw pluginError('invalid_params', `Invalid SSH Git repository path: ${trimmed}`)
      }
      return {
        kind: 'git',
        cloneUrl: trimmed,
        label: trimmed
      }
    }

    throw pluginError(
      'invalid_params',
      `Unsupported URL scheme "${u.protocol}"; use https://, ssh://, git@host:repo, owner/repo, domain, or local path`
    )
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
    const cleanRepo = repo.endsWith('.git') ? repo.slice(0, -4) : repo
    if (
      !owner ||
      !cleanRepo ||
      owner === '.' ||
      owner === '..' ||
      cleanRepo === '.' ||
      cleanRepo === '..' ||
      owner.startsWith('-') ||
      owner.startsWith('.') ||
      owner.endsWith('.') ||
      cleanRepo.startsWith('-') ||
      cleanRepo.startsWith('.') ||
      cleanRepo.endsWith('.') ||
      isPrototypeKey(owner) ||
      isPrototypeKey(cleanRepo)
    ) {
      throw pluginError('invalid_params', `Invalid GitHub repository: ${trimmed}`)
    }
    const slug = `${owner}/${cleanRepo}`
    return {
      kind: 'github',
      repo: slug,
      cloneUrl: `https://github.com/${slug}.git`,
      label: slug
    }
  }

  if (BARE_DOMAIN_RE.test(trimmed) && !trimmed.startsWith('.')) {
    const domain = validateSafeHost(trimmed, { requirePublicDomain: true })
    return {
      kind: 'well-known',
      domain,
      indexUrl: `https://${domain}/.well-known/skills/index.json`,
      label: domain
    }
  }

  return {
    kind: 'local',
    rawPath: trimmed,
    label: trimmed
  }
}

async function hasRegularSkillMd(dir: string): Promise<boolean> {
  const mdPath = path.join(dir, 'SKILL.md')
  try {
    const lst = await fs.lstat(mdPath)
    if (lst.isFile()) return true
    if (lst.isSymbolicLink()) {
      const rootReal = await fs.realpath(dir)
      const mdReal = await fs.realpath(mdPath)
      if (!isWithinRoot(rootReal, mdReal, { allowEqual: false })) return false
      const st = await fs.stat(mdReal)
      return st.isFile()
    }
    return false
  } catch {
    return false
  }
}

async function discoverSkillDirs(
  rootDir: string,
  maxDepth = MAX_DISCOVER_DEPTH
): Promise<Array<{ dir: string; depth: number }>> {
  const found: Array<{ dir: string; depth: number }> = []
  let rootReal: string
  try {
    rootReal = await fs.realpath(rootDir)
  } catch {
    return []
  }
  const visited = new Set<string>([normalizePathForComparison(rootReal)])

  async function walk(currentDir: string, depth: number): Promise<void> {
    if (await hasRegularSkillMd(currentDir)) {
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
      const nextDir = path.join(currentDir, entry.name)
      try {
        const nextReal = await fs.realpath(nextDir)
        if (!isWithinRoot(rootReal, nextReal, { allowEqual: false })) continue
        const key = normalizePathForComparison(nextReal)
        if (visited.has(key)) continue
        visited.add(key)
      } catch {
        continue
      }
      await walk(nextDir, depth + 1)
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
  const skillId = validateFolderName(suggestedSkillId)
  const stagedPath = path.join(stageSkillsRoot, skillId)
  // Validate and copy the skill directory FIRST so escaping symlinks are rejected before reading SKILL.md
  const hashInfo = await copySkillDirectory(sourceDir, stagedPath)
  const rawMd = await fs.readFile(path.join(stagedPath, 'SKILL.md'), 'utf8')
  const parsed = parseSkillMarkdown(rawMd)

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
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: 'https:ssh'
      }
      try {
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
          const seenKey = process.platform === 'win32' ? candidateId.toLowerCase() : candidateId
          if (seenIds.has(seenKey)) continue
          seenIds.add(seenKey)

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
      } finally {
        await removeDirSafe(repoDir).catch(() => {})
      }
    }

    if (classified.kind === 'well-known') {
      const fetchFn = options.fetchFn ?? (globalThis.fetch as unknown as FetchLike)
      if (!fetchFn) {
        throw pluginError('unavailable', 'Fetch API is not available in this runtime')
      }

      const indexRes = await fetchWithTimeout(fetchFn, classified.indexUrl, timeoutMs, {
        requirePublicHttps: true
      })
      const indexContentLen = indexRes.headers?.get('content-length')
      if (indexContentLen) {
        const declaredIndexBytes = Number(indexContentLen)
        if (Number.isFinite(declaredIndexBytes) && declaredIndexBytes > MAX_WELL_KNOWN_FILE_BYTES) {
          throw pluginError('too_large', `Well-known index exceeds size limit: ${classified.indexUrl}`)
        }
      }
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
      if (rawSkills.length > MAX_WELL_KNOWN_SKILLS) {
        throw pluginError(
          'too_large',
          `Well-known index exceeds maximum skill count (${MAX_WELL_KNOWN_SKILLS})`
        )
      }

      const staged: StagedSkill[] = []
      const seenSkillNames = new Set<string>()
      let bundleTotalBytes = 0

      for (const entry of rawSkills) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        const rec = entry as Record<string, unknown>
        if (typeof rec.name !== 'string') continue
        const skillName = validateFolderName(rec.name.trim())
        if (options.skillId && skillName !== options.skillId) continue
        const seenNameKey = process.platform === 'win32' ? skillName.toLowerCase() : skillName
        if (seenSkillNames.has(seenNameKey)) continue
        seenSkillNames.add(seenNameKey)

        const rawFiles = Array.isArray(rec.files)
          ? rec.files.filter((f): f is string => typeof f === 'string')
          : []
        const fileSet = new Set<string>(['SKILL.md'])
        for (const rf of rawFiles) {
          fileSet.add(validateRelativeFilePath(rf))
          if (fileSet.size > MAX_WELL_KNOWN_FILES_PER_SKILL) {
            throw pluginError(
              'too_large',
              `Well-known skill "${skillName}" exceeds maximum file count (${MAX_WELL_KNOWN_FILES_PER_SKILL})`
            )
          }
        }

        const targetSkillDir = path.join(stageSkillsRoot, skillName)
        if (!isWithinRoot(stageSkillsRoot, targetSkillDir, { allowEqual: false })) {
          throw pluginError('invalid_params', `Path escape blocked for ${skillName}`)
        }
        await fs.mkdir(targetSkillDir, { recursive: true })

        let totalFetchedBytes = 0
        for (const relFile of fileSet) {
          const encodedRel = relFile.split('/').map(encodeURIComponent).join('/')
          const fileUrl = `https://${classified.domain}/.well-known/skills/${encodeURIComponent(skillName)}/${encodedRel}`
          const fileRes = await fetchWithTimeout(fetchFn, fileUrl, timeoutMs, {
            requirePublicHttps: true
          })
          const contentLenRaw = fileRes.headers?.get('content-length')
          if (contentLenRaw) {
            const declaredBytes = Number(contentLenRaw)
            if (Number.isFinite(declaredBytes) && declaredBytes > MAX_WELL_KNOWN_FILE_BYTES) {
              throw pluginError('too_large', `Well-known file "${relFile}" exceeds size limit`)
            }
          }
          const buf = Buffer.from(await fileRes.arrayBuffer())
          totalFetchedBytes += buf.byteLength
          bundleTotalBytes += buf.byteLength
          if (
            buf.byteLength > MAX_WELL_KNOWN_FILE_BYTES ||
            totalFetchedBytes > MAX_WELL_KNOWN_TOTAL_BYTES ||
            bundleTotalBytes > MAX_WELL_KNOWN_TOTAL_BYTES
          ) {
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
      const seenKey = process.platform === 'win32' ? candidateId.toLowerCase() : candidateId
      if (seenIds.has(seenKey)) continue
      seenIds.add(seenKey)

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
