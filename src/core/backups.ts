import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import type { JsonValue, StorageApi } from 'orca'
import type { BackupReason, BackupSummary, SkillScope, SourceKind } from '../protocol.ts'
import { isPluginError, pluginError } from './errors.ts'
import {
  isPrototypeKey,
  validateFolderName,
  validateRelativeFilePath,
  walkSkillEntries
} from './fs-safe.ts'

export const BACKUPS_INDEX_KEY = 'skills.backups.v1'
export const BACKUP_PAYLOAD_PREFIX = 'skills.backup.'
export const DEFAULT_MAX_BACKUPS = 20
export const MAX_BACKUP_TOTAL_BYTES = 8 * 1024 * 1024
export const MAX_BACKUP_JSON_BYTES = 12 * 1024 * 1024
export const BACKUP_CHUNK_BYTES = 192 * 1024

export type BackupFileEntry = {
  relPath: string
  base64: string
}

export type BackupSnapshot = {
  id: string
  createdAt: string
  reason: BackupReason
  scope: SkillScope
  agentId: string
  folder: string
  targetPath: string
  source: string | null
  sourceKind?: SourceKind | null
  skillId?: string | null
  files: BackupFileEntry[]
}

type StoredBackupPayload =
  | BackupSnapshot
  | (Omit<BackupSnapshot, 'files'> & {
      files: []
      chunkCount: number
    })

type StoredBackupsIndex = {
  version: 1
  items: BackupSummary[]
}

const VALID_SCOPES = new Set<string>(['global', 'project'])
const VALID_REASONS = new Set<string>(['overwrite', 'uninstall', 'update', 'sync', 'move', 'restore'])
const VALID_SOURCE_KINDS = new Set<string>(['github', 'git', 'well-known', 'local'])

function payloadKey(id: string): string {
  return `${BACKUP_PAYLOAD_PREFIX}${id}`
}

function chunkKey(id: string, index: number): string {
  return `${BACKUP_PAYLOAD_PREFIX}${id}.chunk.${index}`
}

async function deleteBackupPayloadAndChunks(storage: StorageApi, id: string): Promise<void> {
  const existing = await storage.get(payloadKey(id)).catch(() => null)
  const chunkCount =
    existing &&
    typeof existing === 'object' &&
    !Array.isArray(existing) &&
    typeof (existing as Record<string, unknown>).chunkCount === 'number'
      ? Math.max(0, Math.min(2048, Math.floor((existing as Record<string, unknown>).chunkCount as number)))
      : 0
  await storage.delete(payloadKey(id)).catch(() => {})
  for (let i = 0; i < chunkCount; i++) {
    await storage.delete(chunkKey(id, i)).catch(() => {})
  }
}

function isBackupSummary(val: unknown): val is BackupSummary {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false
  const r = val as Record<string, unknown>
  return (
    typeof r.id === 'string' &&
    typeof r.createdAt === 'string' &&
    typeof r.reason === 'string' &&
    VALID_REASONS.has(r.reason) &&
    typeof r.scope === 'string' &&
    VALID_SCOPES.has(r.scope) &&
    typeof r.agentId === 'string' &&
    typeof r.folder === 'string' &&
    typeof r.targetPath === 'string' &&
    (r.source === null || typeof r.source === 'string') &&
    typeof r.filesCount === 'number' &&
    typeof r.totalBytes === 'number'
  )
}

async function loadBackupsIndex(storage: StorageApi): Promise<BackupSummary[]> {
  const raw = await storage.get(BACKUPS_INDEX_KEY)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  const obj = raw as Partial<StoredBackupsIndex>
  if (obj.version !== 1 || !Array.isArray(obj.items)) return []
  return obj.items.filter(isBackupSummary)
}

async function saveBackupsIndex(storage: StorageApi, items: BackupSummary[]): Promise<void> {
  const payload: JsonValue = {
    version: 1,
    items: items.map((item) => ({ ...item }))
  }
  await storage.set(BACKUPS_INDEX_KEY, payload)
}

export async function listBackups(storage: StorageApi): Promise<BackupSummary[]> {
  return loadBackupsIndex(storage)
}

export async function createBackupSnapshot(
  storage: StorageApi,
  input: {
    reason: BackupReason
    scope: SkillScope
    agentId: string
    folder: string
    targetPath: string
    source: string | null
    sourceKind?: SourceKind | null
    skillId?: string | null
    maxBackups?: number
  }
): Promise<BackupSummary> {
  const entries = await walkSkillEntries(input.targetPath, {
    maxTotalBytes: MAX_BACKUP_TOTAL_BYTES
  })

  const files: BackupFileEntry[] = []
  let totalBytes = 0
  for (const entry of entries) {
    const buf = await fs.readFile(entry.absPath)
    totalBytes += buf.byteLength
    if (totalBytes > MAX_BACKUP_TOTAL_BYTES) {
      throw pluginError(
        'too_large',
        `Backup exceeds maximum size (${MAX_BACKUP_TOTAL_BYTES} bytes)`
      )
    }
    files.push({
      relPath: entry.relPosixPath,
      base64: buf.toString('base64')
    })
  }

  const serializedFiles = JSON.stringify(files)
  if (Buffer.byteLength(serializedFiles, 'utf8') > MAX_BACKUP_JSON_BYTES) {
    throw pluginError(
      'too_large',
      `Backup payload exceeds storage limit (${MAX_BACKUP_JSON_BYTES} bytes)`
    )
  }

  const id = `bk_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`
  const createdAt = new Date().toISOString()

  const baseMeta = {
    id,
    createdAt,
    reason: input.reason,
    scope: input.scope,
    agentId: input.agentId,
    folder: input.folder,
    targetPath: input.targetPath,
    source: input.source,
    sourceKind: input.sourceKind ?? null,
    skillId: input.skillId ?? null
  }

  const summary: BackupSummary = {
    id,
    createdAt,
    reason: input.reason,
    scope: input.scope,
    agentId: input.agentId,
    folder: input.folder,
    targetPath: input.targetPath,
    source: input.source,
    filesCount: files.length,
    totalBytes
  }

  const writtenKeys: string[] = []
  try {
    if (serializedFiles.length <= BACKUP_CHUNK_BYTES) {
      const snapshot: StoredBackupPayload = { ...baseMeta, files }
      await storage.set(payloadKey(id), snapshot as unknown as JsonValue)
      writtenKeys.push(payloadKey(id))
    } else {
      const chunkCount = Math.ceil(serializedFiles.length / BACKUP_CHUNK_BYTES)
      for (let i = 0; i < chunkCount; i++) {
        const part = serializedFiles.slice(i * BACKUP_CHUNK_BYTES, (i + 1) * BACKUP_CHUNK_BYTES)
        const key = chunkKey(id, i)
        await storage.set(key, part)
        writtenKeys.push(key)
      }
      const manifest: StoredBackupPayload = { ...baseMeta, files: [], chunkCount }
      await storage.set(payloadKey(id), manifest as unknown as JsonValue)
      writtenKeys.push(payloadKey(id))
    }

    const maxBackups = Math.max(1, Math.min(100, input.maxBackups ?? DEFAULT_MAX_BACKUPS))
    const existing = await loadBackupsIndex(storage)
    const next = [summary, ...existing]
    const kept = next.slice(0, maxBackups)
    const pruned = next.slice(maxBackups)

    await saveBackupsIndex(storage, kept)
    for (const old of pruned) {
      await deleteBackupPayloadAndChunks(storage, old.id)
    }

    return summary
  } catch (err) {
    for (const key of writtenKeys) {
      await storage.delete(key).catch(() => {})
    }
    if (isPluginError(err)) {
      throw err
    }
    const code = (err as { code?: string } | null)?.code
    if (code === 'too_large') {
      throw pluginError(
        'too_large',
        `Backup is too large for plugin storage (${totalBytes} bytes)`
      )
    }
    throw pluginError(
      'action_failed',
      `Failed to save backup snapshot: ${(err as Error)?.message ?? String(err)}`
    )
  }
}

function parseBackupFiles(rawFiles: unknown, backupId: string): BackupFileEntry[] {
  if (!Array.isArray(rawFiles)) {
    throw pluginError('action_failed', `Corrupted backup snapshot: ${backupId}`)
  }
  const files: BackupFileEntry[] = []
  for (const item of rawFiles) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw pluginError('action_failed', `Corrupted file entry in backup: ${backupId}`)
    }
    const f = item as Record<string, unknown>
    if (typeof f.relPath !== 'string' || typeof f.base64 !== 'string') {
      throw pluginError('action_failed', `Corrupted file entry in backup: ${backupId}`)
    }
    validateRelativeFilePath(f.relPath)
    files.push({ relPath: f.relPath, base64: f.base64 })
  }
  return files
}

export async function getBackupSnapshot(
  storage: StorageApi,
  backupId: string
): Promise<BackupSnapshot> {
  if (typeof backupId !== 'string' || !/^bk_[A-Za-z0-9_-]+$/.test(backupId)) {
    throw pluginError('invalid_params', `Invalid backup id: ${String(backupId)}`)
  }
  const raw = await storage.get(payloadKey(backupId))
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw pluginError('unavailable', `Backup snapshot not found: ${backupId}`)
  }
  const obj = raw as Record<string, unknown>
  if (
    typeof obj.folder !== 'string' ||
    typeof obj.agentId !== 'string' ||
    !obj.agentId ||
    isPrototypeKey(obj.agentId)
  ) {
    throw pluginError('action_failed', `Corrupted backup snapshot: ${backupId}`)
  }
  const safeFolder = validateFolderName(obj.folder)

  let rawFiles: unknown = obj.files
  if (typeof obj.chunkCount === 'number' && Number.isInteger(obj.chunkCount) && obj.chunkCount > 0) {
    if (obj.chunkCount > 2048) {
      throw pluginError('action_failed', `Corrupted chunk count in backup: ${backupId}`)
    }
    const parts: string[] = []
    for (let i = 0; i < obj.chunkCount; i++) {
      const part = await storage.get(chunkKey(backupId, i))
      if (typeof part !== 'string') {
        throw pluginError('action_failed', `Missing backup chunk ${i} for ${backupId}`)
      }
      parts.push(part)
    }
    try {
      rawFiles = JSON.parse(parts.join(''))
    } catch {
      throw pluginError('action_failed', `Corrupted chunked backup data: ${backupId}`)
    }
  }

  const files = parseBackupFiles(rawFiles, backupId)
  const rawSourceKind = typeof obj.sourceKind === 'string' && VALID_SOURCE_KINDS.has(obj.sourceKind)
    ? (obj.sourceKind as SourceKind)
    : null
  const rawSkillId =
    typeof obj.skillId === 'string' && obj.skillId.length > 0 && !isPrototypeKey(obj.skillId)
      ? obj.skillId
      : null

  return {
    id: String(obj.id ?? backupId),
    createdAt: String(obj.createdAt ?? ''),
    reason: (VALID_REASONS.has(String(obj.reason)) ? obj.reason : 'uninstall') as BackupReason,
    scope: (VALID_SCOPES.has(String(obj.scope)) ? obj.scope : 'global') as SkillScope,
    agentId: obj.agentId,
    folder: safeFolder,
    targetPath: String(obj.targetPath ?? ''),
    source: typeof obj.source === 'string' ? obj.source : null,
    sourceKind: rawSourceKind,
    skillId: rawSkillId,
    files
  }
}

export async function deleteBackupSnapshot(
  storage: StorageApi,
  backupId: string
): Promise<{ deleted: boolean; backups: BackupSummary[] }> {
  if (typeof backupId !== 'string' || !/^bk_[A-Za-z0-9_-]+$/.test(backupId)) {
    throw pluginError('invalid_params', `Invalid backup id: ${String(backupId)}`)
  }
  const existing = await loadBackupsIndex(storage)
  const filtered = existing.filter((item) => item.id !== backupId)
  const deleted = filtered.length !== existing.length
  if (deleted) {
    await saveBackupsIndex(storage, filtered)
  }
  await deleteBackupPayloadAndChunks(storage, backupId)
  return { deleted, backups: filtered }
}
