import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { pluginError } from './errors.ts'

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
const WINDOWS_ILLEGAL_CHARS_RE = /[<>:"|?*]/
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

export function isPrototypeKey(value: string): boolean {
  return PROTOTYPE_KEYS.has(value)
}

export type SkillFileEntry = {
  relPosixPath: string
  absPath: string
  size: number
}

export type SkillDirectoryHash = {
  hash: string
  filesCount: number
  totalBytes: number
  files: SkillFileEntry[]
}

export function validateFolderName(name: string): string {
  if (typeof name !== 'string' || name.length === 0) {
    throw pluginError('invalid_params', 'Skill folder name must be a non-empty string')
  }
  if (name !== name.trim()) {
    throw pluginError('invalid_params', 'Skill folder name must not have leading or trailing whitespace')
  }
  if (name === '.' || name === '..' || name === '.system') {
    throw pluginError('invalid_params', `Forbidden skill folder name: ${name}`)
  }
  if (PROTOTYPE_KEYS.has(name)) {
    throw pluginError('invalid_params', `Forbidden prototype key folder name: ${name}`)
  }
  if (name.includes('/') || name.includes('\\') || name.includes(':')) {
    throw pluginError('invalid_params', `Skill folder name must not contain path separators: ${name}`)
  }
  if (WINDOWS_ILLEGAL_CHARS_RE.test(name)) {
    throw pluginError('invalid_params', `Skill folder name contains illegal characters: ${name}`)
  }
  if (CONTROL_CHAR_RE.test(name)) {
    throw pluginError('invalid_params', 'Skill folder name contains invalid control characters')
  }
  if (name.endsWith('.') || name.endsWith(' ')) {
    throw pluginError('invalid_params', `Skill folder name must not end with a dot or space: ${name}`)
  }
  if (WINDOWS_RESERVED_RE.test(name)) {
    throw pluginError('invalid_params', `Skill folder name uses a reserved system name: ${name}`)
  }
  if (path.basename(name) !== name) {
    throw pluginError('invalid_params', `Invalid skill folder name: ${name}`)
  }
  return name
}

export function validateRelativeFilePath(relPath: string): string {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw pluginError('invalid_params', 'Relative file path must be non-empty')
  }
  if (relPath.includes('\\') || relPath.includes(':') || CONTROL_CHAR_RE.test(relPath)) {
    throw pluginError('invalid_params', `Invalid characters in relative file path: ${relPath}`)
  }
  if (relPath.startsWith('/') || relPath.endsWith('/')) {
    throw pluginError('invalid_params', `Relative file path must not start or end with '/': ${relPath}`)
  }
  const segments = relPath.split('/')
  for (const seg of segments) {
    if (
      seg.length === 0 ||
      seg === '.' ||
      seg === '..' ||
      seg === '.git' ||
      PROTOTYPE_KEYS.has(seg) ||
      WINDOWS_ILLEGAL_CHARS_RE.test(seg) ||
      WINDOWS_RESERVED_RE.test(seg) ||
      seg.endsWith('.') ||
      seg.endsWith(' ')
    ) {
      throw pluginError('invalid_params', `Unsafe segment in relative file path: ${relPath}`)
    }
  }
  return relPath
}

export function normalizePathForComparison(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function isWithinRoot(
  rootPath: string,
  candidatePath: string,
  options?: { allowEqual?: boolean }
): boolean {
  const root = normalizePathForComparison(rootPath)
  const candidate = normalizePathForComparison(candidatePath)
  if (root === candidate) {
    return options?.allowEqual ?? false
  }
  const rel = path.relative(root, candidate)
  return (
    rel.length > 0 &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith('../') &&
    !path.isAbsolute(rel)
  )
}

export async function withWinRetry<T>(fn: () => Promise<T>, maxAttempts = 5): Promise<T> {
  let lastErr: unknown
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn()
    } catch (err) {
      lastErr = err
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (
        process.platform !== 'win32' ||
        !code ||
        !RETRYABLE_FS_CODES.has(code) ||
        attempt === maxAttempts - 1
      ) {
        throw err
      }
      const delayMs = 25 * (attempt + 1)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
  throw lastErr
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath)
    return true
  } catch {
    return false
  }
}

export async function removeDirSafe(dirPath: string): Promise<void> {
  await withWinRetry(() => fs.rm(dirPath, { recursive: true, force: true }))
}

export async function walkSkillEntries(
  skillDir: string,
  limits?: { maxFiles?: number; maxTotalBytes?: number }
): Promise<SkillFileEntry[]> {
  const maxFiles = limits?.maxFiles ?? 2000
  const maxTotalBytes = limits?.maxTotalBytes ?? 64 * 1024 * 1024

  let rootReal: string
  try {
    rootReal = await fs.realpath(skillDir)
  } catch (err) {
    throw pluginError('unavailable', `Cannot access skill directory ${skillDir}: ${(err as Error).message}`)
  }

  const rootStat = await fs.stat(rootReal)
  if (!rootStat.isDirectory()) {
    throw pluginError('invalid_params', `Skill path is not a directory: ${skillDir}`)
  }

  const visitedDirs = new Set<string>([normalizePathForComparison(rootReal)])
  const entries: SkillFileEntry[] = []
  let totalBytes = 0

  async function walk(currentDir: string, currentRelPosix: string): Promise<void> {
    const dirItems = await fs.readdir(currentDir)
    for (const itemName of dirItems) {
      if (itemName === '.git') continue
      if (PROTOTYPE_KEYS.has(itemName)) {
        throw pluginError('invalid_params', `Unsafe entry name in skill directory: ${itemName}`)
      }

      const fullPath = path.join(currentDir, itemName)
      const relPosixPath = currentRelPosix ? `${currentRelPosix}/${itemName}` : itemName
      const lstat = await fs.lstat(fullPath)

      let targetPath = fullPath
      let targetStat = lstat

      if (lstat.isSymbolicLink()) {
        let realTarget: string
        try {
          realTarget = await fs.realpath(fullPath)
        } catch {
          throw pluginError('invalid_params', `Broken symlink in skill directory: ${relPosixPath}`)
        }
        if (!isWithinRoot(rootReal, realTarget, { allowEqual: false })) {
          throw pluginError(
            'invalid_params',
            `Symlink escapes skill root: ${relPosixPath}`
          )
        }
        targetPath = realTarget
        targetStat = await fs.stat(realTarget)
      }

      if (targetStat.isDirectory()) {
        const realDir = await fs.realpath(targetPath)
        const dirKey = normalizePathForComparison(realDir)
        if (visitedDirs.has(dirKey)) {
          throw pluginError('invalid_params', `Symlink loop detected in skill directory: ${relPosixPath}`)
        }
        visitedDirs.add(dirKey)
        await walk(realDir, relPosixPath)
      } else if (targetStat.isFile()) {
        if (entries.length >= maxFiles) {
          throw pluginError('too_large', `Skill exceeds maximum file count (${maxFiles})`)
        }
        totalBytes += targetStat.size
        if (totalBytes > maxTotalBytes) {
          throw pluginError('too_large', `Skill exceeds maximum size (${maxTotalBytes} bytes)`)
        }
        entries.push({
          relPosixPath,
          absPath: targetPath,
          size: targetStat.size
        })
      }
    }
  }

  await walk(rootReal, '')
  entries.sort((a, b) =>
    a.relPosixPath < b.relPosixPath ? -1 : a.relPosixPath > b.relPosixPath ? 1 : 0
  )
  return entries
}

export async function hashSkillDirectory(skillDir: string): Promise<SkillDirectoryHash> {
  const files = await walkSkillEntries(skillDir)
  const hash = crypto.createHash('sha256')
  let totalBytes = 0

  for (const file of files) {
    const content = await fs.readFile(file.absPath)
    totalBytes += content.byteLength
    hash.update(file.relPosixPath)
    hash.update('\0')
    hash.update(String(content.byteLength))
    hash.update('\0')
    hash.update(content)
    hash.update('\0')
  }

  return {
    hash: hash.digest('hex'),
    filesCount: files.length,
    totalBytes,
    files
  }
}

async function atomicSwapStagingDir(stagingDir: string, destDir: string): Promise<void> {
  const parentDir = path.dirname(destDir)
  const backupAside = path.join(parentDir, `.__orca_prev_${crypto.randomUUID()}`)
  let movedOld = false

  try {
    if (await pathExists(destDir)) {
      await withWinRetry(() => fs.rename(destDir, backupAside))
      movedOld = true
    }
    await withWinRetry(() => fs.rename(stagingDir, destDir))
    if (movedOld) {
      await removeDirSafe(backupAside).catch(() => {})
    }
  } catch (err) {
    if (movedOld && !(await pathExists(destDir)) && (await pathExists(backupAside))) {
      await withWinRetry(() => fs.rename(backupAside, destDir)).catch(() => {})
    }
    throw err
  }
}

export async function copySkillDirectory(srcDir: string, destDir: string): Promise<SkillDirectoryHash> {
  const info = await hashSkillDirectory(srcDir)
  const parentDir = path.dirname(destDir)
  await fs.mkdir(parentDir, { recursive: true })

  const stagingDir = path.join(parentDir, `.__orca_stage_${crypto.randomUUID()}`)
  try {
    await fs.mkdir(stagingDir, { recursive: true })
    for (const file of info.files) {
      const safeRel = validateRelativeFilePath(file.relPosixPath)
      const destFile = path.join(stagingDir, ...safeRel.split('/'))
      await fs.mkdir(path.dirname(destFile), { recursive: true })
      const data = await fs.readFile(file.absPath)
      await fs.writeFile(destFile, data)
    }
    await atomicSwapStagingDir(stagingDir, destDir)
    return info
  } catch (err) {
    await removeDirSafe(stagingDir).catch(() => {})
    throw err
  }
}

export async function writeSkillFilesAtomically(
  destDir: string,
  files: ReadonlyArray<{ relPath: string; data: Buffer }>
): Promise<SkillDirectoryHash> {
  const parentDir = path.dirname(destDir)
  await fs.mkdir(parentDir, { recursive: true })

  const stagingDir = path.join(parentDir, `.__orca_stage_${crypto.randomUUID()}`)
  try {
    await fs.mkdir(stagingDir, { recursive: true })
    for (const file of files) {
      const safeRel = validateRelativeFilePath(file.relPath)
      const destFile = path.join(stagingDir, ...safeRel.split('/'))
      await fs.mkdir(path.dirname(destFile), { recursive: true })
      await fs.writeFile(destFile, file.data)
    }
    const info = await hashSkillDirectory(stagingDir)
    await atomicSwapStagingDir(stagingDir, destDir)
    return info
  } catch (err) {
    await removeDirSafe(stagingDir).catch(() => {})
    throw err
  }
}
