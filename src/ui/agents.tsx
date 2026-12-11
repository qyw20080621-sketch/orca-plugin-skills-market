import {
  Badge,
  Box,
  Button,
  Card,
  Checkbox,
  EmptyState,
  Heading,
  read,
  RelativeTime,
  Row,
  set,
  Select,
  Slider,
  Spinner,
  Stack,
  Table,
  Text
} from 'orca'
import type { BackupSummary, PluginSettings, SkillsState } from '../protocol.ts'
import {
  closeBackupPanel,
  confirmDeleteBackup,
  confirmRestoreBackup,
  loadBackups,
  saveSettings,
  setBackupForce,
  toggleBackupPanel
} from './actions.ts'
import { ReasonBadge, ScopeBadge } from './common.tsx'
import { formatBytes, parseTimestamp } from './format.ts'
import { tr, type Lang } from './i18n.ts'
import {
  backupPanelAtom,
  backupsErrorAtom,
  backupsLoadingAtom,
  settingsOverridesAtom,
  settingsSavingAtom,
  stateAtom,
  useLang,
  type BackupPanelState
} from './state.ts'

export function AgentsTab() {
  const lang = useLang()
  const state = read(stateAtom)
  if (!state) return null
  return (
    <Stack gap="md">
      <AgentsOverview state={state} lang={lang} />
      <Preferences state={state} lang={lang} />
      <Backups state={state} lang={lang} />
    </Stack>
  )
}

function AgentsOverview(props: { state: SkillsState; lang: Lang }) {
  const { state, lang } = props
  const ready = state.workspace.status === 'ready'
  const rows = state.agents.map((agent) => ({
    key: agent.agentId,
    cells: {
      agent: `${agent.label} (${agent.agentId})`,
      global: `${agent.globalRoot || '—'} · ${tr(
        lang,
        agent.globalExists ? 'exists' : 'missing'
      )} · ${tr(lang, agent.globalWritable ? 'writable' : 'readOnly')}`,
      project:
        ready && agent.projectRoot
          ? `${agent.projectRoot} · ${tr(
              lang,
              agent.projectExists ? 'exists' : 'missing'
            )}`
          : tr(lang, 'projectNoWorkspace'),
      skills: state.skills.filter((skill) => skill.agentId === agent.agentId).length
    }
  }))

  return (
    <Stack gap="xs">
      <Heading level={3}>{tr(lang, 'agentsTitle')}</Heading>
      <Table
        label={tr(lang, 'agentsTitle')}
        columns={[
          { key: 'agent', label: tr(lang, 'agentColumn'), width: 'md' },
          {
            key: 'global',
            label: tr(lang, 'globalPathColumn'),
            minWidth: 'sm',
            hideBelow: 'sm'
          },
          {
            key: 'project',
            label: tr(lang, 'projectPathColumn'),
            minWidth: 'sm',
            hideBelow: 'md'
          },
          {
            key: 'skills',
            label: tr(lang, 'skillsColumn'),
            align: 'end',
            width: 'xs'
          }
        ]}
        rows={rows}
        emptyText={tr(lang, 'projectNoWorkspace')}
        maxHeight="md"
      />
    </Stack>
  )
}

function Preferences(props: { state: SkillsState; lang: Lang }) {
  const { state, lang } = props
  const overrides = read(settingsOverridesAtom)
  const saving = read(settingsSavingAtom)
  const settings: PluginSettings = { ...state.settings, ...(overrides ?? {}) }
  const ready = state.workspace.status === 'ready'

  const updateOverrides = (patch: Partial<PluginSettings>): void => {
    set(settingsOverridesAtom, { ...(overrides ?? {}), ...patch })
  }

  const toggleAgent = (agentId: string): void => {
    const next = settings.defaultAgents.includes(agentId)
      ? settings.defaultAgents.filter((id) => id !== agentId)
      : [...settings.defaultAgents, agentId]
    updateOverrides({ defaultAgents: next })
  }

  return (
    <Card title={tr(lang, 'preferencesTitle')}>
      <Stack gap="sm">
        <Select
          label={tr(lang, 'defaultScope')}
          value={settings.defaultScope}
          options={[
            { value: 'global', label: tr(lang, 'global') },
            {
              value: 'project',
              label: tr(lang, 'project'),
              disabled: !ready
            }
          ]}
          onChange={(value) => {
            if (value === 'global' || value === 'project') {
              updateOverrides({ defaultScope: value })
            }
          }}
        />
        <Stack gap="xs">
          <Text size="xs" weight="medium">
            {tr(lang, 'defaultAgents')}
          </Text>
          {state.agents.map((agent) => (
            <Checkbox
              key={`default-agent-${agent.agentId}`}
              label={`${agent.label} (${agent.agentId})`}
              checked={settings.defaultAgents.includes(agent.agentId)}
              onChange={() => toggleAgent(agent.agentId)}
            />
          ))}
        </Stack>
        <Select
          label={tr(lang, 'defaultPolicy')}
          value={settings.defaultConflictPolicy}
          options={[
            { value: 'skip', label: tr(lang, 'policySkip') },
            { value: 'rename', label: tr(lang, 'policyRename') },
            { value: 'overwrite', label: tr(lang, 'policyOverwrite') }
          ]}
          onChange={(value) => {
            if (value === 'skip' || value === 'rename' || value === 'overwrite') {
              updateOverrides({ defaultConflictPolicy: value })
            }
          }}
        />
        <Slider
          label={tr(lang, 'maxBackups')}
          min={1}
          max={100}
          step={1}
          showValue
          value={settings.maxBackups}
          onChange={(value) => updateOverrides({ maxBackups: Math.round(value) })}
        />
        <Row gap="xs" wrap>
          <Button
            size="sm"
            icon="check"
            disabled={saving || settings.defaultAgents.length === 0}
            onPress={() => void saveSettings(settings, lang)}
          >
            {saving ? tr(lang, 'savingSettings') : tr(lang, 'saveSettings')}
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function Backups(props: { state: SkillsState; lang: Lang }) {
  const { state, lang } = props
  const loading = read(backupsLoadingAtom)
  const error = read(backupsErrorAtom)

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" wrap gap="sm">
        <Row gap="xs" align="center">
          <Heading level={3}>{tr(lang, 'backupsTitle')}</Heading>
          <Badge tone="neutral">{String(state.backups.length)}</Badge>
        </Row>
        <Button
          size="xs"
          variant="outline"
          icon="refresh"
          disabled={loading}
          onPress={() => void loadBackups()}
        >
          {tr(lang, 'reloadBackups')}
        </Button>
      </Row>
      {loading ? <Spinner label={tr(lang, 'reloadBackups')} /> : null}
      {error ? (
        <Text tone="danger" size="xs">
          {error}
        </Text>
      ) : null}
      {state.backups.length === 0 ? (
        <EmptyState
          title={tr(lang, 'noBackupsTitle')}
          description={tr(lang, 'noBackupsBody')}
          icon="database"
        />
      ) : (
        <Stack gap="sm">
          {state.backups.map((backup) => (
            <BackupCard key={`backup-${backup.id}`} backup={backup} lang={lang} />
          ))}
        </Stack>
      )}
    </Stack>
  )
}

function BackupCard(props: { backup: BackupSummary; lang: Lang }) {
  const { backup, lang } = props
  const panel = read(backupPanelAtom)
  const at = parseTimestamp(backup.createdAt)
  const showing = panel?.id === backup.id

  return (
    <Box border padding="sm" radius="md">
      <Stack gap="xs">
        <Row justify="between" align="start" wrap gap="sm">
          <Stack gap="xs">
            <Text weight="medium">{backup.folder}</Text>
            <Row gap="xs" align="center" wrap>
              <ReasonBadge reason={backup.reason} />
              <ScopeBadge scope={backup.scope} />
              <Text size="xs" muted>
                {backup.agentId}
              </Text>
              <Text size="xs" muted>
                {tr(lang, 'filesAndBytes', {
                  files: backup.filesCount,
                  size: formatBytes(backup.totalBytes)
                })}
              </Text>
              {at === null ? (
                <Text size="xs" muted>
                  {backup.createdAt}
                </Text>
              ) : (
                <RelativeTime at={at} format="short" muted />
              )}
            </Row>
          </Stack>
          <Row gap="xs" wrap>
            <Button
              size="xs"
              variant="outline"
              icon="refresh"
              onPress={() => toggleBackupPanel(backup.id, 'restore')}
            >
              {tr(lang, 'restore')}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              tone="danger"
              icon="delete"
              onPress={() => toggleBackupPanel(backup.id, 'delete')}
            >
              {tr(lang, 'delete')}
            </Button>
          </Row>
        </Row>
        {showing && panel ? <BackupPanel panel={panel} lang={lang} /> : null}
      </Stack>
    </Box>
  )
}

function BackupPanel(props: { panel: BackupPanelState; lang: Lang }) {
  const { panel, lang } = props
  if (panel.mode === 'restore') {
    return (
      <Box border padding="sm" radius="sm">
        <Stack gap="sm">
          <Text weight="medium">{tr(lang, 'restoreTitle')}</Text>
          <Text size="xs" muted>
            {tr(lang, 'restoreBody')}
          </Text>
          <Checkbox
            label={tr(lang, 'forceOverwrite')}
            checked={panel.force}
            onChange={setBackupForce}
          />
          {panel.message ? (
            <Text tone="success" size="xs">
              {panel.message}
            </Text>
          ) : null}
          {panel.error ? (
            <Text tone="danger" size="xs">
              {panel.error}
            </Text>
          ) : null}
          <Row gap="xs" wrap>
            <Button
              size="sm"
              tone="warning"
              icon="refresh"
              disabled={panel.busy}
              onPress={() => void confirmRestoreBackup(lang)}
            >
              {panel.busy ? tr(lang, 'restoring') : tr(lang, 'confirmRestore')}
            </Button>
            <Button size="sm" variant="ghost" onPress={closeBackupPanel}>
              {tr(lang, 'close')}
            </Button>
          </Row>
        </Stack>
      </Box>
    )
  }

  return (
    <Box border padding="sm" radius="sm">
      <Stack gap="sm">
        <Text weight="medium">{tr(lang, 'deleteTitle')}</Text>
        <Text size="xs" muted>
          {tr(lang, 'deleteBody')}
        </Text>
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
            disabled={panel.busy}
            onPress={() => void confirmDeleteBackup(lang)}
          >
            {panel.busy ? tr(lang, 'deleting') : tr(lang, 'confirmDelete')}
          </Button>
          <Button size="sm" variant="ghost" onPress={closeBackupPanel}>
            {tr(lang, 'close')}
          </Button>
        </Row>
      </Stack>
    </Box>
  )
}
