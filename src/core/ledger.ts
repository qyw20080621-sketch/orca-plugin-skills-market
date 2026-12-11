import type { JsonValue, StorageApi } from 'orca'
import type { SkillScope, SourceKind } from '../protocol.ts'
import { isPrototypeKey } from './fs-safe.ts'

export const LEDGER_STORAGE_KEY = 'skills.ledger.v1'

export type LedgerEntry = {
  scope: SkillScope
  agentId: string
  folder: string
  source: string
  sourceKind: SourceKind
  skillId: string
  contentHash: string
  installedAt: string
  updatedAt: string
}

type StoredLedger = {
  version: 1
  entries: Record<string, LedgerEntry>
}

const VALID_SCOPES = new Set<string>(['global', 'project'])
const VALID_KINDS = new Set<string>(['github', 'git', 'well-known', 'local'])

export function makeLedgerKey(scope: SkillScope, agentId: string, folder: string): string {
  return `${scope}:${agentId}:${folder}`
}

function isLedgerEntry(val: unknown): val is LedgerEntry {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false
  const r = val as Record<string, unknown>
  return (
    typeof r.scope === 'string' &&
    VALID_SCOPES.has(r.scope) &&
    typeof r.agentId === 'string' &&
    r.agentId.length > 0 &&
    !isPrototypeKey(r.agentId) &&
    typeof r.folder === 'string' &&
    r.folder.length > 0 &&
    !isPrototypeKey(r.folder) &&
    typeof r.source === 'string' &&
    typeof r.sourceKind === 'string' &&
    VALID_KINDS.has(r.sourceKind) &&
    typeof r.skillId === 'string' &&
    r.skillId.length > 0 &&
    !isPrototypeKey(r.skillId) &&
    typeof r.contentHash === 'string' &&
    typeof r.installedAt === 'string' &&
    typeof r.updatedAt === 'string'
  )
}

export class LedgerStore {
  private readonly entries = new Map<string, LedgerEntry>()

  constructor(initial?: Record<string, LedgerEntry>) {
    if (initial) {
      for (const [k, v] of Object.entries(initial)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
        if (isLedgerEntry(v)) {
          this.entries.set(makeLedgerKey(v.scope, v.agentId, v.folder), v)
        }
      }
    }
  }

  get(scope: SkillScope, agentId: string, folder: string): LedgerEntry | undefined {
    return this.entries.get(makeLedgerKey(scope, agentId, folder))
  }

  set(entry: LedgerEntry): void {
    this.entries.set(makeLedgerKey(entry.scope, entry.agentId, entry.folder), entry)
  }

  remove(scope: SkillScope, agentId: string, folder: string): boolean {
    return this.entries.delete(makeLedgerKey(scope, agentId, folder))
  }

  all(): LedgerEntry[] {
    return Array.from(this.entries.values())
  }

  toJson(): JsonValue {
    const out: Record<string, JsonValue> = {}
    for (const [k, v] of this.entries.entries()) {
      out[k] = { ...v }
    }
    return {
      version: 1,
      entries: out
    }
  }

  async save(storage: StorageApi): Promise<void> {
    await storage.set(LEDGER_STORAGE_KEY, this.toJson())
  }
}

export async function loadLedger(storage: StorageApi): Promise<LedgerStore> {
  const raw = await storage.get(LEDGER_STORAGE_KEY)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return new LedgerStore()
  }
  const obj = raw as Partial<StoredLedger>
  if (obj.version !== 1 || !obj.entries || typeof obj.entries !== 'object' || Array.isArray(obj.entries)) {
    return new LedgerStore()
  }
  return new LedgerStore(obj.entries as Record<string, LedgerEntry>)
}
