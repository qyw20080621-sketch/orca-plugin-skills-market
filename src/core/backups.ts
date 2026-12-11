import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import type { JsonValue, StorageApi } from 'orca'
import type { BackupReason, BackupSummary, SkillScope } from '../protocol.ts'
import { pluginError } from './errors.ts'
import { validateRelativeFilePath, walkSkillEntries } from './fs-safe.ts'

export const BACKUPS_INDEX_KEY = 'skills.backups.v1'
export const BACKUP_PAYLOAD_PREFIX = 'skills.backup.'
export const DEFAULT_MAX_BACKUPS = 20
export const MAX_BACKUP_TOTAL_BYTES = 16 * 1024 * 1024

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
  files: BackupFileEntry[]
}

type StoredBackupsIndex = {
  version: 1
  items: BackupSummary[]
}

const VALID_SCOPES = new Set<string>(['global', 'project'])
const VALID_REASONS = new Set<string>(['overwrite', 'uninstall', 'update', 'sync', 'restore'])

function payloadKey(id: string): string {
  return `${BACKUP_PAYLOAD_PREFIX}${id}`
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
    files.push({
      relPath: entry.relPosixPath,
      base64: buf.toString('base64')
    })
  }

  const id = `bk_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`
  const createdAt = new Date().toISOString()

  const snapshot: BackupSnapshot = {
    id,
    createdAt,
    reason: input.reason,
    scope: input.scope,
    agentId: input.agentId,
    folder: input.folder,
    targetPath: input.targetPath,
    source: input.source,
    files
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

  await storage.set(payloadKey(id), snapshot as unknown as JsonValue)

  const maxBackups = Math.max(1, Math.min(100, input.maxBackups ?? DEFAULT_MAX_BACKUPS))
  const existing = await loadBackupsIndex(storage)
  const next = [summary, ...existing]
  const kept = next.slice(0, maxBackups)
  const pruned = next.slice(maxBackups)

  await saveBackupsIndex(storage, kept)
  for (const old of pruned) {
    await storage.delete(payloadKey(old.id)).catch(() => {})
  }

  return summary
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
  if (!Array.isArray(obj.files) || typeof obj.folder !== 'string' || typeof obj.agentId !== 'string') {
    throw pluginError('action_failed', `Corrupted backup snapshot: ${backupId}`)
  }

  const files: BackupFileEntry[] = []
  for (const item of obj.files) {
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

  return {
    id: String(obj.id ?? backupId),
    createdAt: String(obj.createdAt ?? ''),
    reason: (VALID_REASONS.has(String(obj.reason)) ? obj.reason : 'uninstall') as BackupReason,
    scope: (VALID_SCOPES.has(String(obj.scope)) ? obj.scope : 'global') as SkillScope,
    agentId: obj.agentId,
    folder: obj.folder,
    targetPath: String(obj.targetPath ?? ''),
    source: typeof obj.source === 'string' ? obj.source : null,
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
  await storage.delete(payloadKey(backupId)).catch(() => {})
  return { deleted, backups: filtered }
}
