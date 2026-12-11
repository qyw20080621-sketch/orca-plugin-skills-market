import {
  Badge,
  Box,
  Button,
  Callout,
  Checkbox,
  CodeView,
  EmptyState,
  Input,
  List,
  ListItem,
  RadioGroup,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Text
} from 'orca'
import type { InstalledSkillInfo, SkillScope, SkillsState } from '../protocol.ts'
import {
  closeSkillPanel,
  openSkillPanel,
  performUninstall,
  performUpdate,
  presetAlignDifferences,
  presetClearAgents,
  presetGlobalAgents,
  presetSharedGlobal,
  hasDifferingCopies,
  hasReadOnlyCopy,
  runSync,
  setSkillForce,
  setSkillForceRemoveSource,
  setSkillPolicy,
  setSkillRemoveSource,
  setSkillScope,
  toggleSkillAgent
} from './actions.ts'
import {
  AgentPicker,
  FilesAndBytes,
  OriginBadge,
  PolicySelect,
  ResultsList,
  ScopeBadge,
  ScopePicker,
  type AgentHint
} from './common.tsx'
import { formatBytes } from './format.ts'
import { tr, type Lang } from './i18n.ts'
import {
  installedAgentAtom,
  installedQueryAtom,
  installedScopeAtom,
  openSkillPanelAtom,
  skillKey,
  skillPanelsAtom,
  stateAtom,
  useLang,
  type SkillPanelState
} from './state.ts'

export function InstalledTab() {
  const lang = useLang()
  const state = read(stateAtom)
  if (!state) return null

  const scopeFilter = read(installedScopeAtom)
  const query = read(installedQueryAtom)
  const agentFilter = read(installedAgentAtom)
  const needle = query.trim().toLowerCase()

  const filtered = state.skills
    .filter((skill) => scopeFilter === 'all' || skill.scope === scopeFilter)
    .filter((skill) => agentFilter === null || skill.agentId === agentFilter)
    .filter(
      (skill) =>
        needle.length === 0 ||
        skill.name.toLowerCase().includes(needle) ||
        skill.folder.toLowerCase().includes(needle) ||
        skill.description.toLowerCase().includes(needle)
    )

  const groupOrder: string[] = []
  const groups = new Map<string, InstalledSkillInfo[]>()
  for (const skill of filtered) {
    const existing = groups.get(skill.agentId)
    if (existing) {
      existing.push(skill)
    } else {
      groups.set(skill.agentId, [skill])
      groupOrder.push(skill.agentId)
    }
  }

  return (
    <Stack gap="md">
      <Stack gap="xs">
        <RadioGroup
          label={tr(lang, 'scopeLabel')}
          orientation="horizontal"
          value={scopeFilter}
          options={[
            { value: 'all', label: tr(lang, 'all') },
            { value: 'global', label: tr(lang, 'global') },
            { value: 'project', label: tr(lang, 'project') }
          ]}
          onChange={(next) => {
            if (next === 'all' || next === 'global' || next === 'project') {
              set(installedScopeAtom, next)
            }
          }}
        />
        <Input
          label={tr(lang, 'filterSkills')}
          type="search"
          placeholder={tr(lang, 'filterPlaceholder')}
          value={query}
          onChange={(value) => set(installedQueryAtom, value)}
        />
        <Row gap="xs" wrap align="center">
          <Button
            size="xs"
            variant={agentFilter === null ? 'solid' : 'outline'}
            tone={agentFilter === null ? 'accent' : 'neutral'}
            onPress={() => set(installedAgentAtom, null)}
          >
            {tr(lang, 'allAgents')}
          </Button>
          {state.agents.map((agent) => (
            <Button
              key={`chip-${agent.agentId}`}
              size="xs"
              variant={agentFilter === agent.agentId ? 'solid' : 'outline'}
              tone={agentFilter === agent.agentId ? 'accent' : 'neutral'}
              onPress={() =>
                set(
                  installedAgentAtom,
                  agentFilter === agent.agentId ? null : agent.agentId
                )
              }
            >
              {agent.label}
            </Button>
          ))}
        </Row>
      </Stack>

      {state.skills.length === 0 ? (
        <EmptyState
          title={tr(lang, 'noInstalledTitle')}
          description={tr(lang, 'noInstalledBody')}
          icon="package"
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          title={tr(lang, 'noMatchesTitle')}
          description={tr(lang, 'noMatchesBody')}
          icon="search"
        />
      ) : (
        <Stack gap="md">
          {groupOrder.map((agentId) => {
            const agentSkills = groups.get(agentId) ?? []
            const agentLabel = agentSkills[0]?.agentLabel ?? agentId
            const scopes: SkillScope[] = []
            for (const skill of agentSkills) {
              if (!scopes.includes(skill.scope)) scopes.push(skill.scope)
            }
            return (
              <Stack key={`group-${agentId}`} gap="xs">
                <Row justify="between" align="center" wrap gap="sm">
                  <Text weight="semibold">{agentLabel}</Text>
                  <Text size="xs" muted>
                    {tr(lang, 'groupCount', { n: agentSkills.length })}
                  </Text>
                </Row>
                {scopes.map((scope) => {
                  const scopeSkills = agentSkills.filter((skill) => skill.scope === scope)
                  const rootPath = scopeSkills[0]?.rootPath ?? ''
                  return (
                    <Stack key={`scope-${agentId}-${scope}`} gap="xs">
                      <Row gap="xs" align="center" wrap>
                        <ScopeBadge scope={scope} />
                        <Text size="xs" muted truncate>
                          {rootPath}
                        </Text>
                      </Row>
                      {(() => {
                        const seenKeys = new Map<string, number>()
                        return scopeSkills.map((skill) => {
                          const baseKey = `skill-${skillKey(skill)}`
                          const count = seenKeys.get(baseKey) ?? 0
                          seenKeys.set(baseKey, count + 1)
                          const cardKey = count === 0 ? baseKey : `${baseKey}#${count}`
                          return <SkillCard key={cardKey} skill={skill} state={state} />
                        })
                      })()}
                    </Stack>
                  )
                })}
              </Stack>
            )
          })}
        </Stack>
      )}
    </Stack>
  )
}

/**
 * A compact cross-agent summary for writable cards whose folder is deployed in two or
 * more writable locations, built only from `state.skills` by folder and contentHash.
 * Read-only / system secondary roots are excluded so they are never conflated with writable copies.
 */
function deploymentSummary(
  state: SkillsState,
  skill: InstalledSkillInfo,
  lang: Lang
): string | null {
  if (skill.readOnly || skill.origin === 'system') return null
  const locations = new Map<string, InstalledSkillInfo>()
  const scopesByAgent = new Map<string, Set<SkillScope>>()
  let differs = false
  for (const copy of state.skills) {
    if (copy.folder !== skill.folder) continue
    if (copy.readOnly || copy.origin === 'system') continue
    if (copy.contentHash !== skill.contentHash) differs = true
    const location = `${copy.scope}:${copy.agentId}`
    if (!locations.has(location)) locations.set(location, copy)
    let scopes = scopesByAgent.get(copy.agentId)
    if (!scopes) {
      scopes = new Set()
      scopesByAgent.set(copy.agentId, scopes)
    }
    scopes.add(copy.scope)
  }
  if (locations.size < 2) return null
  const labels: string[] = []
  for (const copy of locations.values()) {
    const multiScope = (scopesByAgent.get(copy.agentId)?.size ?? 0) > 1
    const label = multiScope
      ? `${copy.agentLabel} (${tr(lang, copy.scope === 'global' ? 'global' : 'project')})`
      : copy.agentLabel
    if (!labels.includes(label)) labels.push(label)
  }
  const suffix = differs ? ` ${tr(lang, 'deployDiffers')}` : ''
  return `${tr(lang, 'deploySummary')}: ${labels.join(', ')}${suffix}`
}

function SkillCard(props: { skill: InstalledSkillInfo; state: SkillsState }) {
  const lang = useLang()
  const skill = props.skill
  const key = skillKey(skill)
  const openKey = read(openSkillPanelAtom)
  const panel = read(skillPanelsAtom)[key]
  const canUpdate = Boolean(skill.source) && !skill.readOnly
  const deployed = deploymentSummary(props.state, skill, lang)
  const updateTooltip = skill.readOnly
    ? tr(lang, 'readOnly')
    : skill.source
      ? tr(lang, 'update')
      : tr(lang, 'noSource')

  return (
    <Box border padding="sm" radius="md">
      <Stack gap="xs">
        <Row justify="between" align="start" wrap gap="sm">
          <Stack gap="xs">
            <Text weight="medium">{`${skill.name} (${skill.folder})`}</Text>
            {skill.description ? (
              <Text size="xs" muted>
                {skill.description}
              </Text>
            ) : null}
            <Row gap="sm" align="center" wrap>
              <OriginBadge origin={skill.origin} />
              {skill.readOnly ? <Badge tone="warning">{tr(lang, 'readOnly')}</Badge> : null}
              <FilesAndBytes files={skill.filesCount} bytes={skill.totalBytes} />
              {skill.source ? (
                <Text size="xs" muted>
                  {`${tr(lang, 'sourceLabel')}: ${skill.source}`}
                </Text>
              ) : null}
            </Row>
            {deployed ? (
              <Text size="xs" muted>
                {deployed}
              </Text>
            ) : null}
          </Stack>
          <Row gap="xs" wrap>
            <Button
              size="xs"
              variant="outline"
              icon="file-text"
              onPress={() => openSkillPanel(skill, 'view')}
            >
              {tr(lang, 'view')}
            </Button>
            <Button
              size="xs"
              variant="outline"
              icon="copy"
              tooltip={tr(lang, 'syncTooltip')}
              onPress={() => openSkillPanel(skill, 'sync')}
            >
              {tr(lang, 'sync')}
            </Button>
            <Button
              size="xs"
              variant="outline"
              icon="download"
              disabled={!canUpdate}
              tooltip={updateTooltip}
              onPress={() => {
                if (skill.origin === 'modified') {
                  openSkillPanel(skill, 'update')
                } else {
                  void performUpdate(skill, false, lang)
                }
              }}
            >
              {tr(lang, 'update')}
            </Button>
            {skill.readOnly ? null : (
              <Button
                size="xs"
                variant="ghost"
                tone="danger"
                icon="delete"
                onPress={() => openSkillPanel(skill, 'uninstall')}
              >
                {tr(lang, 'uninstall')}
              </Button>
            )}
          </Row>
        </Row>
        {openKey === key && panel && panel.skillPath === skill.skillPath ? (
          <SkillPanelPanel skill={skill} panel={panel} state={props.state} lang={lang} />
        ) : null}
      </Stack>
    </Box>
  )
}

function SkillPanelPanel(props: {
  skill: InstalledSkillInfo
  panel: SkillPanelState
  state: SkillsState
  lang: Lang
}) {
  const { skill, panel, state, lang } = props
  if (panel.mode === 'view') return <ViewPanel skill={skill} panel={panel} lang={lang} />
  if (panel.mode === 'sync') {
    return <SyncPanel skill={skill} panel={panel} state={state} lang={lang} />
  }
  if (panel.mode === 'update') return <UpdatePanel skill={skill} panel={panel} lang={lang} />
  return <UninstallPanel skill={skill} panel={panel} lang={lang} />
}

function PanelHeader(props: { title: string }) {
  return (
    <Row justify="between" align="center">
      <Text weight="medium">{props.title}</Text>
      <Button size="xs" variant="ghost" icon="close" onPress={closeSkillPanel}>
        {tr(useLang(), 'close')}
      </Button>
    </Row>
  )
}

function ViewPanel(props: {
  skill: InstalledSkillInfo
  panel: SkillPanelState
  lang: Lang
}) {
  const { panel, lang } = props
  const content = panel.content
  const totalBytes = content
    ? content.files.reduce((sum, file) => sum + file.size, 0)
    : 0

  return (
    <Box border padding="sm" radius="sm">
      <Stack gap="xs">
        <PanelHeader title={tr(lang, 'skillMd')} />
        {panel.loading ? <Spinner label={tr(lang, 'readingSkill')} /> : null}
        {panel.error ? (
          <Text tone="danger" size="xs">
            {panel.error}
          </Text>
        ) : null}
        {content ? (
          <Stack gap="xs">
            <FilesAndBytes files={content.files.length} bytes={totalBytes} />
            <CodeView
              code={content.skillMd}
              language="markdown"
              label={tr(lang, 'skillMd')}
              maxHeight="md"
              lineNumbers
            />
            <Text size="xs" weight="medium">
              {tr(lang, 'skillFiles')}
            </Text>
            <List label={tr(lang, 'skillFiles')}>
              {content.files.map((file) => (
                <ListItem
                  key={`file-${file.relPath}`}
                  title={file.relPath}
                  description={formatBytes(file.size)}
                  icon="file"
                />
              ))}
            </List>
          </Stack>
        ) : null}
      </Stack>
    </Box>
  )
}

function SyncPanel(props: {
  skill: InstalledSkillInfo
  panel: SkillPanelState
  state: SkillsState
  lang: Lang
}) {
  const { skill, panel, state, lang } = props
  const hints: Record<string, AgentHint> = {}
  for (const agent of state.agents) {
    if (panel.scope === skill.scope && agent.agentId === skill.agentId) {
      hints[agent.agentId] = { disabled: true, suffix: tr(lang, 'hintSource') }
      continue
    }
    const copies = state.skills.filter(
      (candidate) =>
        candidate.scope === panel.scope &&
        candidate.agentId === agent.agentId &&
        candidate.folder === skill.folder
    )
    if (copies.some((candidate) => candidate.readOnly || candidate.origin === 'system')) {
      hints[agent.agentId] = { disabled: true, suffix: tr(lang, 'hintReadOnly') }
      continue
    }
    const copy = copies[0]
    hints[agent.agentId] = {
      suffix: copy
        ? copy.contentHash === skill.contentHash
          ? tr(lang, 'hintInstalledIdentical')
          : tr(lang, 'hintInstalledDiffers')
        : tr(lang, 'hintNotInstalled')
    }
  }
  const canAlign = hasDifferingCopies(state, skill, panel.scope)
  const sharedDone =
    (skill.scope === 'global' && skill.agentId === 'universal') ||
    hasReadOnlyCopy(state, 'global', 'universal', skill.folder)
  const moving = panel.removeSource
  const forceNeeded = moving && skill.origin === 'modified' && !panel.forceRemoveSource
  const submitDisabled = panel.busy || panel.agents.length === 0 || forceNeeded

  return (
    <Box border padding="sm" radius="sm">
      <Stack gap="sm">
        <PanelHeader title={tr(lang, 'syncTitle')} />
        <ScopePicker
          workspace={state.workspace}
          value={panel.scope}
          onChange={(scope) => setSkillScope(skill, scope)}
        />
        <AgentPicker
          agents={state.agents}
          scope={panel.scope}
          selected={panel.agents}
          agentHints={hints}
          onToggle={(agentId) => toggleSkillAgent(skill, agentId)}
        />
        <PolicySelect
          value={panel.policy}
          onChange={(policy) => setSkillPolicy(skill, policy)}
        />
        <Stack gap="xs">
          <Text size="xs" weight="medium">
            {tr(lang, 'presetsLabel')}
          </Text>
          <Row gap="xs" wrap>
            <Button
              size="xs"
              variant="outline"
              icon="agent"
              disabled={panel.busy}
              tooltip={tr(lang, 'presetAllGlobalHint')}
              onPress={() => presetGlobalAgents(skill)}
            >
              {tr(lang, 'presetAllGlobal')}
            </Button>
            <Button
              size="xs"
              variant="outline"
              icon="link"
              disabled={panel.busy || sharedDone}
              tooltip={
                sharedDone
                  ? tr(lang, 'presetSharedOnlyDone')
                  : tr(lang, 'presetSharedOnlyHint')
              }
              onPress={() => presetSharedGlobal(skill)}
            >
              {tr(lang, 'presetSharedOnly')}
            </Button>
            {canAlign ? (
              <Button
                size="xs"
                variant="outline"
                tone="warning"
                icon="refresh"
                disabled={panel.busy}
                tooltip={tr(lang, 'presetAlignHint')}
                onPress={() => presetAlignDifferences(skill)}
              >
                {tr(lang, 'presetAlign')}
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              icon="remove"
              disabled={panel.busy}
              tooltip={tr(lang, 'presetClearHint')}
              onPress={() => presetClearAgents(skill)}
            >
              {tr(lang, 'presetClear')}
            </Button>
          </Row>
        </Stack>
        <Stack gap="xs">
          <Checkbox
            label={tr(lang, 'removeSource')}
            checked={panel.removeSource}
            disabled={skill.readOnly}
            onChange={(checked) => setSkillRemoveSource(skill, checked)}
          />
          {skill.readOnly ? (
            <Text size="xs" muted>
              {tr(lang, 'removeSourceReadOnly')}
            </Text>
          ) : null}
          {moving && skill.origin === 'modified' ? (
            <Callout tone="warning" title={tr(lang, 'moveTitle')} icon="warning">
              {tr(lang, 'moveBody')}
            </Callout>
          ) : null}
          {moving && skill.origin === 'modified' ? (
            <Checkbox
              label={tr(lang, 'forceRemoveSource')}
              checked={panel.forceRemoveSource}
              onChange={(checked) => setSkillForceRemoveSource(skill, checked)}
            />
          ) : null}
        </Stack>
        {panel.error ? (
          <Text tone="danger" size="xs">
            {panel.error}
          </Text>
        ) : null}
        <Row gap="xs" wrap>
          <Button
            size="sm"
            icon={moving ? 'next' : 'copy'}
            disabled={submitDisabled}
            onPress={() => void runSync(skill, lang)}
          >
            {panel.busy
              ? moving
                ? tr(lang, 'moving')
                : tr(lang, 'syncing')
              : moving
                ? tr(lang, 'moveRun')
                : tr(lang, 'syncRun')}
          </Button>
        </Row>
        {panel.sourceRemoved && panel.sourceBackupId ? (
          <Callout tone="success" title={tr(lang, 'sourceRemovedTitle')} icon="check">
            {tr(lang, 'sourceRemovedBody', { backup: panel.sourceBackupId })}
          </Callout>
        ) : null}
        {moving && !panel.sourceRemoved && panel.sourceRemovalMessage ? (
          <Callout tone="warning" title={tr(lang, 'sourceKeptTitle')} icon="warning">
            {panel.sourceRemovalMessage}
          </Callout>
        ) : null}
        {panel.results ? (
          <ResultsList results={panel.results} title={tr(lang, 'syncResults')} />
        ) : null}
      </Stack>
    </Box>
  )
}

function UpdatePanel(props: {
  skill: InstalledSkillInfo
  panel: SkillPanelState
  lang: Lang
}) {
  const { skill, panel, lang } = props
  return (
    <Box border padding="sm" radius="sm">
      <Stack gap="sm">
        <PanelHeader title={tr(lang, 'update')} />
        <Callout tone="warning" title={tr(lang, 'driftTitle')} icon="warning">
          {tr(lang, 'driftBody')}
        </Callout>
        <Checkbox
          label={tr(lang, 'forceUpdate')}
          checked={panel.force}
          onChange={(checked) => setSkillForce(skill, checked)}
        />
        {panel.error ? (
          <Text tone="danger" size="xs">
            {panel.error}
          </Text>
        ) : null}
        <Row gap="xs" wrap>
          <Button
            size="sm"
            tone="warning"
            icon="download"
            disabled={panel.busy || !panel.force}
            onPress={() => void performUpdate(skill, true, lang)}
          >
            {panel.busy ? tr(lang, 'updating') : tr(lang, 'confirmUpdate')}
          </Button>
        </Row>
      </Stack>
    </Box>
  )
}

function UninstallPanel(props: {
  skill: InstalledSkillInfo
  panel: SkillPanelState
  lang: Lang
}) {
  const { skill, panel, lang } = props
  const modified = skill.origin === 'modified'
  return (
    <Box border padding="sm" radius="sm">
      <Stack gap="sm">
        <PanelHeader title={tr(lang, 'uninstallTitle')} />
        {modified ? (
          <Callout tone="warning" title={tr(lang, 'driftTitle')} icon="warning">
            {tr(lang, 'modifiedUninstallBody')}
          </Callout>
        ) : (
          <Text size="xs" muted>
            {tr(lang, 'uninstallBody')}
          </Text>
        )}
        {modified ? (
          <Checkbox
            label={tr(lang, 'forceUninstall')}
            checked={panel.force}
            onChange={(checked) => setSkillForce(skill, checked)}
          />
        ) : null}
        {panel.error ? (
          <Text tone="danger" size="xs">
            {panel.error}
          </Text>
        ) : null}
        <Row gap="xs" wrap>
          <Button
            size="sm"
            tone="danger"
            icon="delete"
            disabled={panel.busy || (modified && !panel.force)}
            onPress={() =>
              void performUninstall(skill, modified ? panel.force : false, lang)
            }
          >
            {panel.busy ? tr(lang, 'uninstalling') : tr(lang, 'confirmUninstall')}
          </Button>
        </Row>
      </Stack>
    </Box>
  )
}
