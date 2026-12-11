import { atom, env, read, type Tone } from 'orca'
import type {
  BackupSummary,
  ConflictPolicy,
  InstallPlanItem,
  InstallResultItem,
  InstalledSkillInfo,
  PluginSettings,
  PreviewSourceResult,
  ReadSkillContentResult,
  SearchSkillResult,
  SkillRef,
  SkillScope,
  SkillsState
} from '../protocol.ts'
import { detectLang, type Lang } from './i18n.ts'

export type Notice = { tone: Tone; text: string }

export type SkillPanelMode = 'view' | 'sync' | 'update' | 'uninstall'

export type SkillPanelState = {
  mode: SkillPanelMode
  /** Exact skill path that owns this panel, disambiguating primary vs secondary roots. */
  skillPath: string
  loading: boolean
  busy: boolean
  error: string | null
  content: ReadSkillContentResult | null
  /** Sync target draft. */
  scope: SkillScope
  agents: string[]
  policy: ConflictPolicy
  /** Drift confirmation for update/uninstall. */
  force: boolean
  /** Optional move: remove the source folder once every target was written. */
  removeSource: boolean
  /** Second confirmation for moving a skill that has local edits. */
  forceRemoveSource: boolean
  results: InstallResultItem[] | null
  /** What happened to the source folder after a sync that asked to remove it. */
  sourceRemoved: boolean
  sourceBackupId: string | null
  sourceRemovalMessage: string | null
  message: string | null
  backupId: string | null
}

export type InstallDraft = {
  loading: boolean
  error: string | null
  preview: PreviewSourceResult | null
  selectedSkills: string[]
  scope: SkillScope
  agents: string[]
  policy: ConflictPolicy
  plan: InstallPlanItem[] | null
  planError: string | null
  planning: boolean
  installing: boolean
  results: InstallResultItem[] | null
  resultsError: string | null
}

export type SearchState = {
  status: 'idle' | 'loading' | 'ready' | 'error'
  query: string
  skills: SearchSkillResult[]
  message: string | null
}

export type BackupPanelMode = 'restore' | 'delete'

export type BackupPanelState = {
  id: string
  mode: BackupPanelMode
  force: boolean
  busy: boolean
  message: string | null
  error: string | null
}

/* Header and lifecycle state. */

export const stateAtom = atom<SkillsState | null>(null)
export const loadErrorAtom = atom<string | null>(null)
export const refreshingAtom = atom<boolean>(false)
export const langOverrideAtom = atom<Lang | null>(null)
/** The last opened tab survives a reload; `src/panel.check.ts` seeds it per scenario. */
export const tabAtom = atom<string>('skills-market.tab.v1', 'installed', { persist: 'plugin' })
export const flashAtom = atom<Notice | null>(null)

/* Installed tab. */

export const installedScopeAtom = atom<'all' | SkillScope>('all')
export const installedQueryAtom = atom<string>('')
export const installedAgentAtom = atom<string | null>(null)
export const openSkillPanelAtom = atom<string | null>(null)
export const skillPanelsAtom = atom<Record<string, SkillPanelState>>({})

/* Discover tab. */

/** The last search text is remembered per workspace so reopening Discover is quick. */
export const discoverQueryAtom = atom<string>('skills-market.query.v1', '', {
  persist: 'workspace'
})
/** The last search results are cached, so Discover opens instantly on what you last found. */
export const searchAtom = atom<SearchState>(
  'skills-market.search.v1',
  {
    status: 'idle',
    query: '',
    skills: [],
    message: null
  },
  { persist: 'plugin' }
)
/** Which in-place install drawer is expanded: a search hit key, or `manual`. */
export const openInstallKeyAtom = atom<string | null>(null)
export const installDraftsAtom = atom<Record<string, InstallDraft>>({})
export const manualInputAtom = atom<string>('')

/* Agents and backups tab. */

export const backupsLoadingAtom = atom<boolean>(false)
export const backupsErrorAtom = atom<string | null>(null)
export const backupPanelAtom = atom<BackupPanelState | null>(null)

/* Default preferences form. */

export const settingsOverridesAtom = atom<Partial<PluginSettings> | null>(null)
export const settingsSavingAtom = atom<boolean>(false)

export function useLang(): Lang {
  return read(langOverrideAtom) ?? detectLang(env.locale)
}

export function skillKey(ref: {
  scope: SkillScope
  agentId: string
  folder: string
}): string {
  return `${ref.scope}:${ref.agentId}:${ref.folder}`
}

export function skillRef(skill: InstalledSkillInfo): SkillRef {
  return { scope: skill.scope, agentId: skill.agentId, folder: skill.folder }
}

export function errText(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = String((error as { message: unknown }).message ?? '')
    if (message) return message
  }
  return String(error)
}

export const MANUAL_INSTALL_KEY = 'manual'
