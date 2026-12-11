import { plugin, read, set, update } from 'orca'
import type {
  AgentTargetInfo,
  ConflictPolicy,
  InstalledSkillInfo,
  PluginSettings,
  SkillRef,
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
import { tr, type Lang } from './i18n.ts'

function applyState(next: SkillsState): void {
  set(stateAtom, next)
}

export async function refreshState(): Promise<void> {
  set(refreshingAtom, true)
  set(loadErrorAtom, null)
  try {
    const next = await plugin.request('skills.refresh')
    set(stateAtom, next)
  } catch (error) {
    set(loadErrorAtom, errText(error))
  } finally {
    set(refreshingAtom, false)
  }
}

export async function runSearch(query: string): Promise<void> {
  const trimmed = query.trim()
  set(discoverQueryAtom, trimmed)
  if (!trimmed) {
    set(searchAtom, { status: 'idle', query: '', skills: [], message: null })
    return
  }
  set(searchAtom, { status: 'loading', query: trimmed, skills: [], message: null })
  try {
    const result = await plugin.request('skills.search', { query: trimmed, limit: 20 })
    set(searchAtom, {
      status: 'ready',
      query: result.query,
      skills: sortByInstalls(result.skills),
      message: null
    })
  } catch (error) {
    set(searchAtom, {
      status: 'error',
      query: trimmed,
      skills: [],
      message: errText(error)
    })
  }
}

export async function loadBackups(): Promise<void> {
  set(backupsLoadingAtom, true)
  set(backupsErrorAtom, null)
  try {
    const result = await plugin.request('skills.listBackups')
    update(stateAtom, (prev) => (prev ? { ...prev, backups: result.backups } : prev))
  } catch (error) {
    set(backupsErrorAtom, errText(error))
  } finally {
    set(backupsLoadingAtom, false)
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
    patchDraft(key, { loading: false, error: tr('en', 'sourceRequired') })
    return
  }

  try {
    const preview = await plugin.request(
      'skills.previewSource',
      skillId ? { input: trimmed, skillId } : { input: trimmed }
    )
    patchDraft(key, {
      loading: false,
      preview,
      selectedSkills: preview.skills.map((skill) => skill.skillId)
    })
  } catch (error) {
    patchDraft(key, { loading: false, error: errText(error) })
  }
}

export function toggleInstallDrawer(
  key: string,
  input: string,
  skillId?: string
): void {
  const openKey = read(openInstallKeyAtom)
  if (openKey === key && read(installDraftsAtom)[key]) {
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
  update(installDraftsAtom, (prev) => {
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
        agents: kept.length > 0 ? kept : defaultAgentsFor(state, scope)
      }
    }
  })
}

export function toggleInstallAgent(key: string, agentId: string): void {
  update(installDraftsAtom, (prev) => {
    const current = prev[key]
    if (!current) return prev
    const agents = current.agents.includes(agentId)
      ? current.agents.filter((id) => id !== agentId)
      : [...current.agents, agentId]
    return { ...prev, [key]: { ...current, agents } }
  })
}

export function toggleInstallSkill(key: string, skillId: string): void {
  update(installDraftsAtom, (prev) => {
    const current = prev[key]
    if (!current) return prev
    const selectedSkills = current.selectedSkills.includes(skillId)
      ? current.selectedSkills.filter((id) => id !== skillId)
      : [...current.selectedSkills, skillId]
    return { ...prev, [key]: { ...current, selectedSkills } }
  })
}

export function setInstallPolicy(key: string, policy: ConflictPolicy): void {
  patchDraft(key, { policy, plan: null, results: null })
}

function installTargets(draft: InstallDraft): Array<{ scope: SkillScope; agentId: string }> {
  return draft.agents.map((agentId) => ({ scope: draft.scope, agentId }))
}

export async function runPlan(key: string, lang: Lang): Promise<void> {
  const draft = read(installDraftsAtom)[key]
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
  patchDraft(key, { planning: true, planError: null, results: null, resultsError: null })
  try {
    const result = await plugin.request('skills.planInstall', {
      previewId: draft.preview.previewId,
      selectedSkills: draft.selectedSkills,
      targets,
      conflictPolicy: draft.policy
    })
    patchDraft(key, { planning: false, plan: result.plans })
  } catch (error) {
    patchDraft(key, { planning: false, planError: errText(error) })
  }
}

export async function runInstall(key: string, lang: Lang): Promise<void> {
  const draft = read(installDraftsAtom)[key]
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
  patchDraft(key, { installing: true, resultsError: null })
  try {
    const result = await plugin.request('skills.install', {
      previewId: draft.preview.previewId,
      selectedSkills: draft.selectedSkills,
      targets,
      conflictPolicy: draft.policy
    })
    applyState(result.state)
    patchDraft(key, { installing: false, results: result.results, plan: null })
  } catch (error) {
    patchDraft(key, { installing: false, resultsError: errText(error) })
  }
}

/* Installed skill panels. */

function patchPanel(key: string, patch: Partial<SkillPanelState>): void {
  update(skillPanelsAtom, (prev) => {
    const current = prev[key]
    if (!current) return prev
    return { ...prev, [key]: { ...current, ...patch } }
  })
}

function defaultSyncAgents(state: SkillsState | null, skill: InstalledSkillInfo): string[] {
  const scope = resolveDefaultScope(state)
  const agents = defaultAgentsFor(state, scope)
  const filtered = agents.filter(
    (agentId) => !(scope === skill.scope && agentId === skill.agentId)
  )
  return filtered.length > 0 ? filtered : agents
}

export function openSkillPanel(
  skill: InstalledSkillInfo,
  mode: SkillPanelMode
): void {
  const key = skillKey(skill)
  const openKey = read(openSkillPanelAtom)
  const existing = read(skillPanelsAtom)[key]
  if (openKey === key && existing?.mode === mode) {
    set(openSkillPanelAtom, null)
    return
  }
  const state = read(stateAtom)
  const next: SkillPanelState = existing
    ? { ...existing, mode, error: null, message: null, force: false }
    : {
        mode,
        loading: false,
        busy: false,
        error: null,
        content: null,
        scope: resolveDefaultScope(state),
        agents: defaultSyncAgents(state, skill),
        policy: state?.settings.defaultConflictPolicy ?? 'overwrite',
        force: false,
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
  patchPanel(key, { loading: true, error: null })
  try {
    const content = await plugin.request('skills.readContent', skillRef(skill))
    patchPanel(key, { loading: false, content })
  } catch (error) {
    patchPanel(key, { loading: false, error: errText(error) })
  }
}

export function setSkillScope(skill: InstalledSkillInfo, scope: SkillScope): void {
  const key = skillKey(skill)
  const state = read(stateAtom)
  update(skillPanelsAtom, (prev) => {
    const current = prev[key]
    if (!current) return prev
    const supported = new Set(
      (state?.agents ?? [])
        .filter((agent) => agentSupportsScope(agent, scope))
        .map((agent) => agent.agentId)
    )
    const kept = current.agents.filter((agentId) => supported.has(agentId))
    return {
      ...prev,
      [key]: {
        ...current,
        scope,
        agents: kept.length > 0 ? kept : defaultSyncAgents(state, skill)
      }
    }
  })
}

export function toggleSkillAgent(skill: InstalledSkillInfo, agentId: string): void {
  const key = skillKey(skill)
  update(skillPanelsAtom, (prev) => {
    const current = prev[key]
    if (!current) return prev
    const agents = current.agents.includes(agentId)
      ? current.agents.filter((id) => id !== agentId)
      : [...current.agents, agentId]
    return { ...prev, [key]: { ...current, agents, results: null } }
  })
}

export function setSkillPolicy(skill: InstalledSkillInfo, policy: ConflictPolicy): void {
  patchPanel(skillKey(skill), { policy, results: null })
}

export function setSkillForce(skill: InstalledSkillInfo, force: boolean): void {
  patchPanel(skillKey(skill), { force, error: null })
}

export async function runSync(skill: InstalledSkillInfo, lang: Lang): Promise<void> {
  const key = skillKey(skill)
  const panel = read(skillPanelsAtom)[key]
  if (!panel) return
  const targets = panel.agents.map((agentId) => ({ scope: panel.scope, agentId }))
  if (targets.length === 0) {
    patchPanel(key, { error: tr(lang, 'noTargetAgents') })
    return
  }
  patchPanel(key, { busy: true, error: null, results: null })
  try {
    const result = await plugin.request('skills.sync', {
      from: skillRef(skill),
      targets,
      conflictPolicy: panel.policy
    })
    applyState(result.state)
    patchPanel(key, { busy: false, results: result.results })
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
  update(backupPanelAtom, (prev) => (prev ? { ...prev, force } : prev))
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
  patchBackupPanel({ busy: true, error: null, message: null })
  try {
    const result = await plugin.request('skills.restoreBackup', {
      backupId: panel.id,
      force: panel.force
    })
    applyState(result.state)
    const message = tr(lang, 'restoreDone', { path: result.targetPath })
    patchBackupPanel({ busy: false, message })
    set(flashAtom, { tone: 'success', text: message })
  } catch (error) {
    patchBackupPanel({ busy: false, error: errText(error) })
  }
}

export async function confirmDeleteBackup(lang: Lang): Promise<void> {
  const panel = read(backupPanelAtom)
  if (!panel) return
  patchBackupPanel({ busy: true, error: null })
  try {
    const result = await plugin.request('skills.deleteBackup', { backupId: panel.id })
    update(stateAtom, (prev) => (prev ? { ...prev, backups: result.backups } : prev))
    set(backupPanelAtom, null)
    set(flashAtom, { tone: 'success', text: tr(lang, 'deleteDone') })
  } catch (error) {
    patchBackupPanel({ busy: false, error: errText(error) })
  }
}

export function rememberSearchQuery(query: string): void {
  set(discoverQueryAtom, query)
}

export function dismissFlash(): void {
  set(flashAtom, null)
}

export { skillKey, skillRef }
