import { env, plugin, read, set, update } from 'orca'
import type {
  AgentTargetInfo,
  ConflictPolicy,
  InstalledSkillInfo,
  PluginSettings,
  SkillScope,
  SkillsState
} from '../protocol.ts'
import {
  MANUAL_INSTALL_KEY,
  backupPanelAtom,
  backupsErrorAtom,
  backupsLoadingAtom,
  discoverQueryAtom,
  flashAtom,
  installDraftsAtom,
  installedAgentAtom,
  langOverrideAtom,
  openInstallKeyAtom,
  openSkillPanelAtom,
  refreshingAtom,
  searchAtom,
  settingsOverridesAtom,
  settingsSavingAtom,
  skillPanelsAtom,
  skillRef,
  skillKey,
  stateAtom,
  loadErrorAtom,
  errText,
  type BackupPanelMode,
  type InstallDraft,
  type SkillPanelMode,
  type SkillPanelState
} from './state.ts'
import { sortByInstalls } from './format.ts'
import { detectLang, tr, type Lang } from './i18n.ts'

let stateSeq = 0
let refreshInFlight = 0
let searchSeq = 0
let backupsSeq = 0
const previewSeqByKey = new Map<string, number>()
const planSeqByKey = new Map<string, number>()
const contentSeqByKey = new Map<string, number>()

function currentLang(): Lang {
  return read(langOverrideAtom) ?? detectLang(env.locale)
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function bumpSeq(map: Map<string, number>, key: string): number {
  const next = (map.get(key) ?? 0) + 1
  map.set(key, next)
  return next
}

function applyState(next: SkillsState, options?: { bumpSeq?: boolean }): void {
  if (options?.bumpSeq !== false) {
    stateSeq += 1
  }
  const prev = read(stateAtom)
  set(stateAtom, next)

  const nextSkillsByKey = new Map<string, InstalledSkillInfo>()
  for (const sk of next.skills) {
    const k = skillKey(sk)
    const existing = nextSkillsByKey.get(k)
    if (!existing || (existing.readOnly && !sk.readOnly)) {
      nextSkillsByKey.set(k, sk)
    }
  }
  const prevHashByPath = new Map<string, string>()
  if (prev) {
    for (const sk of prev.skills) {
      prevHashByPath.set(sk.skillPath, sk.contentHash)
    }
  }

  const projectReady = next.workspace.status === 'ready'

  // Prune removed skills from cached panels and invalidate stale content/project scope
  const currentPanels = read(skillPanelsAtom)
  let panelsChanged = false
  const nextPanels: Record<string, SkillPanelState> = {}
  for (const [k, panel] of Object.entries(currentPanels)) {
    const sk = next.skills.find(
      (s) => skillKey(s) === k && s.skillPath === panel.skillPath
    )
    if (!sk) {
      panelsChanged = true
      continue
    }
    let updated = panel
    if (prev && prevHashByPath.get(sk.skillPath) !== sk.contentHash && updated.content) {
      updated = { ...updated, content: null }
      panelsChanged = true
    }
    if (!projectReady && updated.scope === 'project') {
      updated = {
        ...updated,
        scope: 'global',
        agents: defaultSyncAgents(next, sk, 'global'),
        removeSource: false,
        forceRemoveSource: false,
        ...syncReset()
      }
      panelsChanged = true
    } else {
      const validAgents = updated.agents.filter((agentId) =>
        isValidSyncTarget(next, sk, updated.scope, agentId)
      )
      if (validAgents.length !== updated.agents.length) {
        updated = { ...updated, agents: validAgents }
        panelsChanged = true
      }
    }
    nextPanels[k] = updated
  }
  if (panelsChanged) {
    set(skillPanelsAtom, nextPanels)
  }

  const openSkillKey = read(openSkillPanelAtom)
  if (openSkillKey && !hasOwn(nextPanels, openSkillKey)) {
    set(openSkillPanelAtom, null)
  }

  // Fallback open install drafts from project -> global if workspace ceased to be ready
  if (!projectReady) {
    const currentDrafts = read(installDraftsAtom)
    let draftsChanged = false
    const nextDrafts: Record<string, InstallDraft> = {}
    for (const [k, draft] of Object.entries(currentDrafts)) {
      if (draft.scope === 'project') {
        bumpSeq(planSeqByKey, k)
        nextDrafts[k] = {
          ...draft,
          scope: 'global',
          agents: defaultAgentsFor(next, 'global'),
          plan: null,
          planError: null,
          results: null,
          resultsError: null
        }
        draftsChanged = true
      } else {
        nextDrafts[k] = draft
      }
    }
    if (draftsChanged) {
      set(installDraftsAtom, nextDrafts)
    }
  }

  // Close stale backup confirmation if backup was deleted/pruned
  const openBackup = read(backupPanelAtom)
  if (openBackup && !next.backups.some((b) => b.id === openBackup.id)) {
    set(backupPanelAtom, null)
  }

  // Clear stale agent filter if that agent disappeared (e.g. project skills/ root removed)
  const activeAgentFilter = read(installedAgentAtom)
  if (activeAgentFilter && !next.agents.some((a) => a.agentId === activeAgentFilter)) {
    set(installedAgentAtom, null)
  }

  // Keep cached Discover installed badges synchronized on initial load and after mutations/refreshes
  const currentSearch = read(searchAtom)
  if (currentSearch.status === 'ready' && currentSearch.skills.length > 0) {
    const syncedHits = currentSearch.skills.map((item) => {
      const matching = next.skills.filter(
        (installed) =>
          (installed.sourceSkillId === item.skillId &&
            (!installed.source || installed.source === item.source)) ||
          (installed.origin === 'external' && installed.folder === item.skillId)
      )
      return {
        ...item,
        installed: matching.length > 0,
        installedScopes: Array.from(new Set(matching.map((m) => m.scope))),
        installedAgents: Array.from(new Set(matching.map((m) => m.agentId)))
      }
    })
    set(searchAtom, { ...currentSearch, skills: syncedHits })
  }
}

export async function loadInitialState(signal?: AbortSignal): Promise<void> {
  const seq = ++stateSeq
  try {
    const next = await plugin.request('skills.getState')
    if (signal?.aborted || seq !== stateSeq) return
    applyState(next, { bumpSeq: false })
    set(loadErrorAtom, null)
  } catch (error) {
    if (signal?.aborted || seq !== stateSeq) return
    set(loadErrorAtom, errText(error))
  }
}

export async function refreshState(signal?: AbortSignal): Promise<void> {
  const seq = ++stateSeq
  refreshInFlight += 1
  set(refreshingAtom, true)
  set(loadErrorAtom, null)
  try {
    const next = await plugin.request('skills.refresh')
    if (signal?.aborted || seq !== stateSeq) return
    applyState(next, { bumpSeq: false })
  } catch (error) {
    if (signal?.aborted || seq !== stateSeq) return
    set(loadErrorAtom, errText(error))
  } finally {
    refreshInFlight = Math.max(0, refreshInFlight - 1)
    if (refreshInFlight === 0 && !signal?.aborted) {
      set(refreshingAtom, false)
    }
  }
}

export async function runSearch(query: string): Promise<void> {
  const seq = ++searchSeq
  const trimmed = query.trim()
  set(discoverQueryAtom, trimmed)
  if (!trimmed) {
    set(searchAtom, { status: 'idle', query: '', skills: [], message: null })
    return
  }
  set(searchAtom, { status: 'loading', query: trimmed, skills: [], message: null })
  try {
    const result = await plugin.request('skills.search', { query: trimmed, limit: 20 })
    if (seq !== searchSeq) return
    set(searchAtom, {
      status: 'ready',
      query: result.query,
      skills: sortByInstalls(result.skills),
      message: null
    })
  } catch (error) {
    if (seq !== searchSeq) return
    set(searchAtom, {
      status: 'error',
      query: trimmed,
      skills: [],
      message: errText(error)
    })
  }
}

export async function loadBackups(): Promise<void> {
  const seq = ++backupsSeq
  set(backupsLoadingAtom, true)
  set(backupsErrorAtom, null)
  try {
    const result = await plugin.request('skills.listBackups')
    if (seq !== backupsSeq) return
    update(stateAtom, (prev) => (prev ? { ...prev, backups: result.backups } : prev))
  } catch (error) {
    if (seq !== backupsSeq) return
    set(backupsErrorAtom, errText(error))
  } finally {
    if (seq === backupsSeq) {
      set(backupsLoadingAtom, false)
    }
  }
}

export async function saveSettings(
  settings: PluginSettings,
  lang: Lang
): Promise<void> {
  set(settingsSavingAtom, true)
  try {
    const result = await plugin.request('skills.saveSettings', settings)
    update(stateAtom, (prev) => (prev ? { ...prev, settings: result.settings } : prev))
    set(settingsOverridesAtom, null)
    set(flashAtom, { tone: 'success', text: tr(lang, 'settingsSaved') })
  } catch (error) {
    set(flashAtom, { tone: 'danger', text: errText(error) })
  } finally {
    set(settingsSavingAtom, false)
  }
}

/* Install drawer (Discover search hits and the Manual Add section). */

export function agentSupportsScope(agent: AgentTargetInfo, scope: SkillScope): boolean {
  return scope === 'global'
    ? Boolean(agent.globalRoot) && agent.globalWritable
    : Boolean(agent.projectRoot) && agent.projectWritable
}

export function resolveDefaultScope(state: SkillsState | null): SkillScope {
  if (!state) return 'global'
  return state.settings.defaultScope === 'project' && state.workspace.status !== 'ready'
    ? 'global'
    : state.settings.defaultScope
}

export function defaultAgentsFor(
  state: SkillsState | null,
  scope: SkillScope
): string[] {
  if (!state) return []
  const supported = state.agents.filter((agent) => agentSupportsScope(agent, scope))
  const preferred = state.settings.defaultAgents.filter((agentId) =>
    supported.some((agent) => agent.agentId === agentId)
  )
  return preferred.length > 0
    ? preferred
    : supported.map((agent) => agent.agentId)
}

function patchDraft(key: string, patch: Partial<InstallDraft>): void {
  update(installDraftsAtom, (prev) => {
    if (!hasOwn(prev, key)) return prev
    const current = prev[key]
    if (!current) return prev
    return { ...prev, [key]: { ...current, ...patch } }
  })
}

export async function startPreview(
  key: string,
  input: string,
  skillId?: string
): Promise<void> {
  const seq = bumpSeq(previewSeqByKey, key)
  bumpSeq(planSeqByKey, key)
  const state = read(stateAtom)
  const scope = resolveDefaultScope(state)
  const policy: ConflictPolicy = state?.settings.defaultConflictPolicy ?? 'overwrite'
  const agents = defaultAgentsFor(state, scope)
  const draft: InstallDraft = {
    loading: true,
    error: null,
    preview: null,
    selectedSkills: [],
    scope,
    agents,
    policy,
    plan: null,
    planError: null,
    planning: false,
    installing: false,
    results: null,
    resultsError: null
  }
  update(installDraftsAtom, (prev) => ({ ...prev, [key]: draft }))

  const trimmed = input.trim()
  if (!trimmed) {
    patchDraft(key, { loading: false, error: tr(currentLang(), 'sourceRequired') })
    return
  }

  try {
    const preview = await plugin.request(
      'skills.previewSource',
      skillId ? { input: trimmed, skillId } : { input: trimmed }
    )
    if (previewSeqByKey.get(key) !== seq) return
    patchDraft(key, {
      loading: false,
      preview,
      selectedSkills: preview.skills.map((skill) => skill.skillId)
    })
  } catch (error) {
    if (previewSeqByKey.get(key) !== seq) return
    patchDraft(key, { loading: false, error: errText(error) })
  }
}

export function toggleInstallDrawer(
  key: string,
  input: string,
  skillId?: string
): void {
  const openKey = read(openInstallKeyAtom)
  const drafts = read(installDraftsAtom)
  if (openKey === key && hasOwn(drafts, key) && drafts[key]) {
    set(openInstallKeyAtom, null)
    return
  }
  set(openInstallKeyAtom, key)
  void startPreview(key, input, skillId)
}

export function closeInstallDrawer(): void {
  set(openInstallKeyAtom, null)
}

export function previewManualSource(input: string): void {
  set(openInstallKeyAtom, MANUAL_INSTALL_KEY)
  void startPreview(MANUAL_INSTALL_KEY, input)
}

export function setInstallScope(key: string, scope: SkillScope): void {
  const state = read(stateAtom)
  bumpSeq(planSeqByKey, key)
  update(installDraftsAtom, (prev) => {
    if (!hasOwn(prev, key)) return prev
    const current = prev[key]
    if (!current || !state) return prev
    const supported = new Set(
      state.agents
        .filter((agent) => agentSupportsScope(agent, scope))
        .map((agent) => agent.agentId)
    )
    const kept = current.agents.filter((agentId) => supported.has(agentId))
    return {
      ...prev,
      [key]: {
        ...current,
        scope,
        agents: kept.length > 0 ? kept : defaultAgentsFor(state, scope),
        plan: null,
        planError: null,
        planning: false,
        results: null,
        resultsError: null
      }
    }
  })
}

export function toggleInstallAgent(key: string, agentId: string): void {
  bumpSeq(planSeqByKey, key)
  update(installDraftsAtom, (prev) => {
    if (!hasOwn(prev, key)) return prev
    const current = prev[key]
    if (!current) return prev
    const agents = current.agents.includes(agentId)
      ? current.agents.filter((id) => id !== agentId)
      : [...current.agents, agentId]
    return {
      ...prev,
      [key]: {
        ...current,
        agents,
        plan: null,
        planError: null,
        planning: false,
        results: null,
        resultsError: null
      }
    }
  })
}

export function toggleInstallSkill(key: string, skillId: string): void {
  bumpSeq(planSeqByKey, key)
  update(installDraftsAtom, (prev) => {
    if (!hasOwn(prev, key)) return prev
    const current = prev[key]
    if (!current) return prev
    const selectedSkills = current.selectedSkills.includes(skillId)
      ? current.selectedSkills.filter((id) => id !== skillId)
      : [...current.selectedSkills, skillId]
    return {
      ...prev,
      [key]: {
        ...current,
        selectedSkills,
        plan: null,
        planError: null,
        planning: false,
        results: null,
        resultsError: null
      }
    }
  })
}

export function setInstallPolicy(key: string, policy: ConflictPolicy): void {
  bumpSeq(planSeqByKey, key)
  patchDraft(key, {
    policy,
    plan: null,
    planError: null,
    planning: false,
    results: null,
    resultsError: null
  })
}

function installTargets(draft: InstallDraft): Array<{ scope: SkillScope; agentId: string }> {
  return draft.agents.map((agentId) => ({ scope: draft.scope, agentId }))
}

export async function runPlan(key: string, lang: Lang): Promise<void> {
  const drafts = read(installDraftsAtom)
  const draft = hasOwn(drafts, key) ? drafts[key] : undefined
  if (!draft || !draft.preview) return
  if (draft.selectedSkills.length === 0) {
    patchDraft(key, { planError: tr(lang, 'noSkillsSelected') })
    return
  }
  const targets = installTargets(draft)
  if (targets.length === 0) {
    patchDraft(key, { planError: tr(lang, 'noAgentsSelected') })
    return
  }
  const seq = bumpSeq(planSeqByKey, key)
  const previewId = draft.preview.previewId
  patchDraft(key, { planning: true, planError: null, results: null, resultsError: null })
  try {
    const result = await plugin.request('skills.planInstall', {
      previewId,
      selectedSkills: draft.selectedSkills,
      targets,
      conflictPolicy: draft.policy
    })
    const latestMap = read(installDraftsAtom)
    const latest = hasOwn(latestMap, key) ? latestMap[key] : undefined
    if (planSeqByKey.get(key) !== seq || latest?.preview?.previewId !== previewId) return
    patchDraft(key, { planning: false, plan: result.plans })
  } catch (error) {
    if (planSeqByKey.get(key) !== seq) return
    patchDraft(key, { planning: false, planError: errText(error) })
  }
}

export async function runInstall(key: string, lang: Lang): Promise<void> {
  const drafts = read(installDraftsAtom)
  const draft = hasOwn(drafts, key) ? drafts[key] : undefined
  if (!draft || !draft.preview) return
  if (draft.selectedSkills.length === 0) {
    patchDraft(key, { resultsError: tr(lang, 'noSkillsSelected') })
    return
  }
  const targets = installTargets(draft)
  if (targets.length === 0) {
    patchDraft(key, { resultsError: tr(lang, 'noAgentsSelected') })
    return
  }
  const previewId = draft.preview.previewId
  bumpSeq(planSeqByKey, key)
  patchDraft(key, { installing: true, planning: false, resultsError: null })
  try {
    const result = await plugin.request('skills.install', {
      previewId,
      selectedSkills: draft.selectedSkills,
      targets,
      conflictPolicy: draft.policy
    })
    applyState(result.state)
    const latestMap = read(installDraftsAtom)
    const latest = hasOwn(latestMap, key) ? latestMap[key] : undefined
    if (latest?.preview?.previewId === previewId) {
      patchDraft(key, { installing: false, results: result.results, plan: null })
    }
  } catch (error) {
    const latestMap = read(installDraftsAtom)
    const latest = hasOwn(latestMap, key) ? latestMap[key] : undefined
    if (latest?.preview?.previewId === previewId) {
      patchDraft(key, { installing: false, resultsError: errText(error) })
    }
  }
}

/* Installed skill panels. */

function patchPanel(key: string, patch: Partial<SkillPanelState>): void {
  update(skillPanelsAtom, (prev) => {
    if (!hasOwn(prev, key)) return prev
    const current = prev[key]
    if (!current) return prev
    return { ...prev, [key]: { ...current, ...patch } }
  })
}

/** Clears the previous sync answer, so a changed draft never shows stale results. */
function syncReset(): Pick<
  SkillPanelState,
  'results' | 'sourceRemoved' | 'sourceBackupId' | 'sourceRemovalMessage' | 'error'
> {
  return {
    results: null,
    sourceRemoved: false,
    sourceBackupId: null,
    sourceRemovalMessage: null,
    error: null
  }
}

export function hasReadOnlyCopy(
  state: SkillsState | null,
  scope: SkillScope,
  agentId: string,
  folder: string
): boolean {
  if (!state) return false
  return state.skills.some(
    (candidate) =>
      candidate.scope === scope &&
      candidate.agentId === agentId &&
      candidate.folder === folder &&
      (candidate.readOnly || candidate.origin === 'system')
  )
}

export function isValidSyncTarget(
  state: SkillsState | null,
  skill: InstalledSkillInfo,
  scope: SkillScope,
  agentId: string
): boolean {
  if (!state) return false
  const agent = state.agents.find((entry) => entry.agentId === agentId)
  if (!agent || !agentSupportsScope(agent, scope)) return false
  if (scope === skill.scope && agentId === skill.agentId) return false
  if (hasReadOnlyCopy(state, scope, agentId, skill.folder)) return false
  return true
}

function defaultSyncAgents(
  state: SkillsState | null,
  skill: InstalledSkillInfo,
  scopeOverride?: SkillScope
): string[] {
  const scope = scopeOverride ?? resolveDefaultScope(state)
  return defaultAgentsFor(state, scope).filter((agentId) =>
    isValidSyncTarget(state, skill, scope, agentId)
  )
}

export function openSkillPanel(
  skill: InstalledSkillInfo,
  mode: SkillPanelMode
): void {
  const key = skillKey(skill)
  const openKey = read(openSkillPanelAtom)
  const panels = read(skillPanelsAtom)
  const existing = hasOwn(panels, key) ? panels[key] : undefined
  if (openKey === key && existing?.mode === mode && existing.skillPath === skill.skillPath) {
    set(openSkillPanelAtom, null)
    return
  }
  const state = read(stateAtom)
  const projectReady = state?.workspace.status === 'ready'
  const fallbackScope = resolveDefaultScope(state)
  const samePath = existing?.skillPath === skill.skillPath
  const reusedScope: SkillScope =
    samePath && existing && (existing.scope !== 'project' || projectReady)
      ? existing.scope
      : fallbackScope
  const reusedAgents =
    samePath && existing && reusedScope === existing.scope
      ? existing.agents.filter((agentId) =>
          isValidSyncTarget(state, skill, reusedScope, agentId)
        )
      : defaultSyncAgents(state, skill, reusedScope)

  const next: SkillPanelState =
    samePath && existing
      ? {
          ...existing,
          mode,
          skillPath: skill.skillPath,
          busy: false,
          error: null,
          message: null,
          results: null,
          force: false,
          removeSource: false,
          forceRemoveSource: false,
          sourceRemoved: false,
          sourceBackupId: null,
          sourceRemovalMessage: null,
          scope: reusedScope,
          agents: reusedAgents
        }
      : {
          mode,
          skillPath: skill.skillPath,
          loading: false,
          busy: false,
          error: null,
          content: null,
          scope: fallbackScope,
          agents: defaultSyncAgents(state, skill, fallbackScope),
          policy: state?.settings.defaultConflictPolicy ?? 'overwrite',
          force: false,
          removeSource: false,
          forceRemoveSource: false,
          sourceRemoved: false,
          sourceBackupId: null,
          sourceRemovalMessage: null,
          results: null,
          message: null,
          backupId: null
        }
  update(skillPanelsAtom, (prev) => ({ ...prev, [key]: next }))
  set(openSkillPanelAtom, key)
  if (mode === 'view') {
    void loadSkillContent(skill)
  }
}

export function closeSkillPanel(): void {
  set(openSkillPanelAtom, null)
}

export async function loadSkillContent(skill: InstalledSkillInfo): Promise<void> {
  const key = skillKey(skill)
  const seq = bumpSeq(contentSeqByKey, key)
  patchPanel(key, { loading: true, error: null })
  try {
    const content = await plugin.request('skills.readContent', skillRef(skill))
    if (contentSeqByKey.get(key) !== seq) return
    patchPanel(key, { loading: false, content })
  } catch (error) {
    if (contentSeqByKey.get(key) !== seq) return
    const panelsMap = read(skillPanelsAtom)
    const current = hasOwn(panelsMap, key) ? panelsMap[key] : undefined
    if (current?.mode === 'view') {
      patchPanel(key, { loading: false, error: errText(error) })
    } else {
      patchPanel(key, { loading: false })
    }
  }
}

export function setSkillScope(skill: InstalledSkillInfo, scope: SkillScope): void {
  const key = skillKey(skill)
  const state = read(stateAtom)
  update(skillPanelsAtom, (prev) => {
    if (!hasOwn(prev, key)) return prev
    const current = prev[key]
    if (!current) return prev
    const kept = current.agents.filter((agentId) =>
      isValidSyncTarget(state, skill, scope, agentId)
    )
    return {
      ...prev,
      [key]: {
        ...current,
        scope,
        agents: kept.length > 0 ? kept : defaultSyncAgents(state, skill, scope),
        removeSource: false,
        forceRemoveSource: false,
        ...syncReset()
      }
    }
  })
}

export function toggleSkillAgent(skill: InstalledSkillInfo, agentId: string): void {
  const key = skillKey(skill)
  update(skillPanelsAtom, (prev) => {
    if (!hasOwn(prev, key)) return prev
    const current = prev[key]
    if (!current) return prev
    const agents = current.agents.includes(agentId)
      ? current.agents.filter((id) => id !== agentId)
      : [...current.agents, agentId]
    return { ...prev, [key]: { ...current, agents, ...syncReset() } }
  })
}

export function setSkillPolicy(skill: InstalledSkillInfo, policy: ConflictPolicy): void {
  patchPanel(skillKey(skill), { policy, ...syncReset() })
}

export function setSkillForce(skill: InstalledSkillInfo, force: boolean): void {
  patchPanel(skillKey(skill), { force, error: null })
}

export function setSkillRemoveSource(
  skill: InstalledSkillInfo,
  removeSource: boolean
): void {
  const key = skillKey(skill)
  update(skillPanelsAtom, (prev) => {
    if (!hasOwn(prev, key)) return prev
    const current = prev[key]
    if (!current) return prev
    return {
      ...prev,
      [key]: {
        ...current,
        removeSource,
        forceRemoveSource: removeSource ? current.forceRemoveSource : false,
        ...syncReset()
      }
    }
  })
}

export function setSkillForceRemoveSource(
  skill: InstalledSkillInfo,
  forceRemoveSource: boolean
): void {
  patchPanel(skillKey(skill), { forceRemoveSource, ...syncReset() })
}

/* Convert presets: shape the sync draft from what is already on disk. */

export function writableAgentIds(
  state: SkillsState | null,
  scope: SkillScope
): string[] {
  return (state?.agents ?? [])
    .filter((agent) => agentSupportsScope(agent, scope))
    .map((agent) => agent.agentId)
}

/** Every writable agent for `scope`, minus the source itself and read-only/system targets. */
function syncTargetsExcept(
  state: SkillsState | null,
  skill: InstalledSkillInfo,
  scope: SkillScope
): string[] {
  return writableAgentIds(state, scope).filter((agentId) =>
    isValidSyncTarget(state, skill, scope, agentId)
  )
}

export type DiffCopies = { scope: SkillScope; agents: string[] }

/**
 * Writable targets that already hold `skill.folder` with a different `contentHash`,
 * searched in the panel's current scope first and then in the other available scope.
 */
export function differingCopies(
  state: SkillsState | null,
  skill: InstalledSkillInfo,
  panelScope: SkillScope
): DiffCopies | null {
  if (!state) return null
  const projectReady = state.workspace.status === 'ready'
  const scopes: SkillScope[] =
    panelScope === 'project'
      ? projectReady
        ? ['project', 'global']
        : ['global']
      : projectReady
        ? ['global', 'project']
        : ['global']
  for (const scope of scopes) {
    const agents: string[] = []
    for (const copy of state.skills) {
      if (copy.folder !== skill.folder || copy.scope !== scope) continue
      if (copy.readOnly || copy.origin === 'system') continue
      if (copy.contentHash === skill.contentHash) continue
      if (!isValidSyncTarget(state, skill, scope, copy.agentId)) continue
      if (!agents.includes(copy.agentId)) agents.push(copy.agentId)
    }
    if (agents.length > 0) return { scope, agents }
  }
  return null
}

export function hasDifferingCopies(
  state: SkillsState | null,
  skill: InstalledSkillInfo,
  panelScope: SkillScope
): boolean {
  return differingCopies(state, skill, panelScope) !== null
}

function applyPreset(
  skill: InstalledSkillInfo,
  patch: Partial<Pick<SkillPanelState, 'scope' | 'agents' | 'policy'>>
): void {
  const key = skillKey(skill)
  update(skillPanelsAtom, (prev) => {
    if (!hasOwn(prev, key)) return prev
    const current = prev[key]
    if (!current) return prev
    return { ...prev, [key]: { ...current, ...patch, ...syncReset() } }
  })
}

/** `All Global Agents`: global scope, every writable agent except the source itself. */
export function presetGlobalAgents(skill: InstalledSkillInfo): void {
  const state = read(stateAtom)
  applyPreset(skill, { scope: 'global', agents: syncTargetsExcept(state, skill, 'global') })
}

/** `Shared .agents only`: global scope, the shared `universal` root only. */
export function presetSharedGlobal(skill: InstalledSkillInfo): void {
  const state = read(stateAtom)
  const shared = isValidSyncTarget(state, skill, 'global', 'universal')
  applyPreset(skill, { scope: 'global', agents: shared ? ['universal'] : [] })
}

/** `Align differing copies`: overwrite the other copies that drifted from this one. */
export function presetAlignDifferences(skill: InstalledSkillInfo): void {
  const state = read(stateAtom)
  const panels = read(skillPanelsAtom)
  const key = skillKey(skill)
  const panelScope = (hasOwn(panels, key) ? panels[key]?.scope : undefined) ?? 'global'
  const diff = differingCopies(state, skill, panelScope)
  applyPreset(skill, {
    scope: diff?.scope ?? 'global',
    agents: diff?.agents ?? [],
    policy: 'overwrite'
  })
}

export function presetClearAgents(skill: InstalledSkillInfo): void {
  applyPreset(skill, { agents: [] })
}

export async function runSync(skill: InstalledSkillInfo, lang: Lang): Promise<void> {
  const key = skillKey(skill)
  const panels = read(skillPanelsAtom)
  const panel = hasOwn(panels, key) ? panels[key] : undefined
  if (!panel) return
  const targets = panel.agents.map((agentId) => ({ scope: panel.scope, agentId }))
  if (targets.length === 0) {
    patchPanel(key, { error: tr(lang, 'noTargetAgents') })
    return
  }
  const removeSource = panel.removeSource
  const forceRemoveSource = removeSource && panel.forceRemoveSource
  if (removeSource && skill.origin === 'modified' && !forceRemoveSource) {
    patchPanel(key, { error: tr(lang, 'forceMoveRequired') })
    return
  }
  patchPanel(key, { busy: true, ...syncReset() })
  try {
    const result = await plugin.request('skills.sync', {
      from: skillRef(skill),
      targets,
      conflictPolicy: panel.policy,
      removeSource,
      forceRemoveSource
    })
    applyState(result.state)
    patchPanel(key, {
      busy: false,
      results: result.results,
      sourceRemoved: result.sourceRemoved,
      sourceBackupId: result.sourceBackupId,
      sourceRemovalMessage: result.sourceRemovalMessage
    })
    if (result.sourceRemoved) {
      // The card itself is gone now, so the move is reported at panel level.
      set(flashAtom, {
        tone: 'success',
        text: result.sourceBackupId
          ? tr(lang, 'syncMovedDone', { backup: result.sourceBackupId })
          : tr(lang, 'syncMovedDoneNoBackup')
      })
    }
  } catch (error) {
    patchPanel(key, { busy: false, error: errText(error) })
  }
}

export async function performUpdate(
  skill: InstalledSkillInfo,
  force: boolean,
  lang: Lang
): Promise<void> {
  const key = skillKey(skill)
  set(flashAtom, { tone: 'accent', text: tr(lang, 'updating') })
  patchPanel(key, { busy: true, error: null })
  try {
    const result = await plugin.request('skills.update', {
      ...skillRef(skill),
      force
    })
    applyState(result.state)
    patchPanel(key, { busy: false, force: false, error: null, content: null })
    const text = result.changed
      ? result.backupId
        ? tr(lang, 'updateDone', { backup: result.backupId })
        : tr(lang, 'updateDoneNoBackup')
      : tr(lang, 'updateUpToDate')
    set(flashAtom, { tone: result.changed ? 'success' : 'neutral', text })
    set(openSkillPanelAtom, null)
  } catch (error) {
    const message = errText(error)
    set(flashAtom, { tone: 'danger', text: message })
    patchPanel(key, { busy: false, error: message })
  }
}

export async function performUninstall(
  skill: InstalledSkillInfo,
  force: boolean,
  lang: Lang
): Promise<void> {
  const key = skillKey(skill)
  patchPanel(key, { busy: true, error: null })
  try {
    const result = await plugin.request('skills.uninstall', {
      ...skillRef(skill),
      force
    })
    applyState(result.state)
    update(skillPanelsAtom, (prev) => {
      if (!hasOwn(prev, key)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    set(flashAtom, {
      tone: 'success',
      text: tr(lang, 'uninstalled', { backup: result.backupId })
    })
    set(openSkillPanelAtom, null)
  } catch (error) {
    patchPanel(key, { busy: false, error: errText(error) })
  }
}

/* Backups. */

export function toggleBackupPanel(id: string, mode: BackupPanelMode): void {
  const current = read(backupPanelAtom)
  if (current?.id === id && current.mode === mode) {
    set(backupPanelAtom, null)
    return
  }
  set(backupPanelAtom, { id, mode, force: false, busy: false, message: null, error: null })
}

export function closeBackupPanel(): void {
  set(backupPanelAtom, null)
}

export function setBackupForce(force: boolean): void {
  update(backupPanelAtom, (prev) => (prev ? { ...prev, force, error: null } : prev))
}

function patchBackupPanel(patch: {
  busy?: boolean
  message?: string | null
  error?: string | null
}): void {
  update(backupPanelAtom, (prev) => (prev ? { ...prev, ...patch } : prev))
}

export async function confirmRestoreBackup(lang: Lang): Promise<void> {
  const panel = read(backupPanelAtom)
  if (!panel) return
  const targetId = panel.id
  patchBackupPanel({ busy: true, error: null, message: null })
  try {
    const result = await plugin.request('skills.restoreBackup', {
      backupId: targetId,
      force: panel.force
    })
    applyState(result.state)
    const baseMsg = tr(lang, 'restoreDone', { path: result.targetPath })
    const message = result.preRestoreBackupId
      ? `${baseMsg} · ${tr(lang, 'restorePreBackup', { backup: result.preRestoreBackupId })}`
      : baseMsg
    if (read(backupPanelAtom)?.id === targetId) {
      patchBackupPanel({ busy: false, message })
    }
    set(flashAtom, { tone: 'success', text: message })
  } catch (error) {
    if (read(backupPanelAtom)?.id === targetId) {
      patchBackupPanel({ busy: false, error: errText(error) })
    }
  }
}

export async function confirmDeleteBackup(lang: Lang): Promise<void> {
  const panel = read(backupPanelAtom)
  if (!panel) return
  const targetId = panel.id
  patchBackupPanel({ busy: true, error: null })
  try {
    const result = await plugin.request('skills.deleteBackup', { backupId: targetId })
    update(stateAtom, (prev) => (prev ? { ...prev, backups: result.backups } : prev))
    if (read(backupPanelAtom)?.id === targetId) {
      set(backupPanelAtom, null)
    }
    set(flashAtom, { tone: 'success', text: tr(lang, 'deleteDone') })
  } catch (error) {
    if (read(backupPanelAtom)?.id === targetId) {
      patchBackupPanel({ busy: false, error: errText(error) })
    }
  }
}

export function rememberSearchQuery(query: string): void {
  set(discoverQueryAtom, query)
}

export function dismissFlash(): void {
  set(flashAtom, null)
}

export { skillKey, skillRef }
