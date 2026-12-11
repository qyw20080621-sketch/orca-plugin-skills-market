import {
  Badge,
  Box,
  Checkbox,
  RadioGroup,
  Row,
  Select,
  Stack,
  Text,
  type Tone
} from 'orca'
import type {
  AgentTargetInfo,
  BackupReason,
  ConflictPolicy,
  InstallPlanAction,
  InstallPlanItem,
  InstallResultItem,
  InstallResultStatus,
  SkillOrigin,
  SkillScope,
  WorkspaceContextInfo
} from '../protocol.ts'
import { formatBytes } from './format.ts'
import { tr, type StrKey } from './i18n.ts'
import { agentSupportsScope } from './actions.ts'
import { useLang } from './state.ts'

const ORIGIN_TONE: Record<SkillOrigin, Tone> = {
  managed: 'success',
  modified: 'warning',
  external: 'neutral',
  system: 'accent'
}

const ORIGIN_KEY: Record<SkillOrigin, StrKey> = {
  managed: 'originManaged',
  modified: 'originModified',
  external: 'originExternal',
  system: 'originSystem'
}

export function OriginBadge(props: { origin: SkillOrigin }) {
  const lang = useLang()
  return (
    <Badge tone={ORIGIN_TONE[props.origin]}>{tr(lang, ORIGIN_KEY[props.origin])}</Badge>
  )
}

export function ScopeBadge(props: { scope: SkillScope }) {
  const lang = useLang()
  return (
    <Badge tone={props.scope === 'global' ? 'accent' : 'success'}>
      {tr(lang, props.scope === 'global' ? 'global' : 'project')}
    </Badge>
  )
}

const STATUS_TONE: Record<InstallResultStatus, Tone> = {
  installed: 'success',
  skipped: 'neutral',
  renamed: 'warning',
  overwritten: 'warning',
  blocked: 'danger',
  failed: 'danger'
}

const STATUS_KEY: Record<InstallResultStatus, StrKey> = {
  installed: 'resultInstalled',
  skipped: 'resultSkipped',
  renamed: 'resultRenamed',
  overwritten: 'resultOverwritten',
  blocked: 'resultBlocked',
  failed: 'resultFailed'
}

const ACTION_TONE: Record<InstallPlanAction, Tone> = {
  install: 'success',
  skip: 'neutral',
  rename: 'warning',
  overwrite: 'warning',
  blocked: 'danger'
}

const ACTION_KEY: Record<InstallPlanAction, StrKey> = {
  install: 'actionInstall',
  skip: 'actionSkip',
  rename: 'actionRename',
  overwrite: 'actionOverwrite',
  blocked: 'actionBlocked'
}

export function StatusBadge(props: { status: InstallResultStatus }) {
  const lang = useLang()
  return (
    <Badge tone={STATUS_TONE[props.status]}>{tr(lang, STATUS_KEY[props.status])}</Badge>
  )
}

export function ActionBadge(props: { action: InstallPlanAction }) {
  const lang = useLang()
  return (
    <Badge tone={ACTION_TONE[props.action]}>{tr(lang, ACTION_KEY[props.action])}</Badge>
  )
}

const REASON_KEY: Record<BackupReason, StrKey> = {
  overwrite: 'reasonOverwrite',
  uninstall: 'reasonUninstall',
  update: 'reasonUpdate',
  sync: 'reasonSync',
  move: 'reasonMove',
  restore: 'reasonRestore'
}

const REASON_TONE: Record<BackupReason, Tone> = {
  overwrite: 'warning',
  uninstall: 'danger',
  update: 'accent',
  sync: 'neutral',
  move: 'warning',
  restore: 'success'
}

export function ReasonBadge(props: { reason: BackupReason }) {
  const lang = useLang()
  return (
    <Badge tone={REASON_TONE[props.reason]}>{tr(lang, REASON_KEY[props.reason])}</Badge>
  )
}

export function PolicySelect(props: {
  value: ConflictPolicy
  disabled?: boolean
  onChange: (policy: ConflictPolicy) => void
}) {
  const lang = useLang()
  return (
    <Select
      label={tr(lang, 'conflictPolicy')}
      value={props.value}
      disabled={props.disabled === true}
      options={[
        { value: 'skip', label: tr(lang, 'policySkip') },
        { value: 'rename', label: tr(lang, 'policyRename') },
        { value: 'overwrite', label: tr(lang, 'policyOverwrite') }
      ]}
      onChange={(next) => {
        if (next === 'skip' || next === 'rename' || next === 'overwrite') {
          props.onChange(next)
        }
      }}
    />
  )
}

export function ScopePicker(props: {
  workspace: WorkspaceContextInfo
  value: SkillScope
  onChange: (scope: SkillScope) => void
}) {
  const lang = useLang()
  const ready = props.workspace.status === 'ready'
  return (
    <Stack gap="xs">
      <RadioGroup
        label={tr(lang, 'targetScope')}
        orientation="horizontal"
        value={props.value}
        options={[
          { value: 'global', label: tr(lang, 'global') },
          {
            value: 'project',
            label: tr(lang, 'project'),
            description: ready ? undefined : tr(lang, 'projectUnavailable'),
            disabled: !ready
          }
        ]}
        onChange={(next) => {
          if (next === 'global' || next === 'project') props.onChange(next)
        }}
      />
      {ready ? null : (
        <Text size="xs" muted>
          {tr(lang, 'projectUnavailable')}
        </Text>
      )}
    </Stack>
  )
}

/** A compact cross-agent state hint, drawn beside an agent's label. */
export type AgentHint = { suffix?: string; disabled?: boolean }

export function AgentPicker(props: {
  agents: readonly AgentTargetInfo[]
  scope: SkillScope
  selected: readonly string[]
  onToggle: (agentId: string) => void
  /** Optional per-agent suffix and lock; Discover and Agents keep passing none. */
  agentHints?: Record<string, AgentHint>
}) {
  const lang = useLang()
  return (
    <Stack gap="xs">
      <Text size="xs" weight="medium">
        {tr(lang, 'targetAgents')}
      </Text>
      {props.agents.map((agent) => {
        const supported = agentSupportsScope(agent, props.scope)
        const path = props.scope === 'global' ? agent.globalRoot : agent.projectRoot
        const hint = props.agentHints?.[agent.agentId]
        const baseLabel = `${agent.label} (${agent.agentId})`
        return (
          <Checkbox
            key={`agent-${agent.agentId}`}
            label={hint?.suffix ? `${baseLabel} ${hint.suffix}` : baseLabel}
            description={supported ? path ?? undefined : tr(lang, 'agentUnavailable')}
            checked={props.selected.includes(agent.agentId)}
            disabled={!supported || hint?.disabled === true}
            onChange={() => props.onToggle(agent.agentId)}
          />
        )
      })}
    </Stack>
  )
}

export function ResultsList(props: {
  results: readonly InstallResultItem[]
  title: string
}) {
  const lang = useLang()
  return (
    <Stack gap="xs">
      <Text size="xs" weight="medium">
        {props.title}
      </Text>
      {props.results.map((result, index) => (
        <Box key={`result-${index}`} border padding="xs" radius="sm">
          <Stack gap="xs">
            <Row gap="xs" align="center" wrap>
              <StatusBadge status={result.status} />
              <Text size="xs">{`${result.scope}/${result.agentId} · ${result.folder}`}</Text>
            </Row>
            <Text size="xs" muted>
              {result.message}
            </Text>
            {result.backupId ? (
              <Text size="xs" muted>
                {`${tr(lang, 'backupLabel')}: ${result.backupId}`}
              </Text>
            ) : null}
          </Stack>
        </Box>
      ))}
    </Stack>
  )
}

export function PlanResults(props: {
  plans: readonly InstallPlanItem[]
  title: string
}) {
  const lang = useLang()
  return (
    <Stack gap="xs">
      <Text size="xs" weight="medium">
        {props.title}
      </Text>
      {props.plans.map((plan, index) => (
        <Box key={`plan-${index}`} border padding="xs" radius="sm">
          <Stack gap="xs">
            <Row gap="xs" align="center" wrap>
              <ActionBadge action={plan.action} />
              <Text size="xs">
                {`${plan.scope}/${plan.agentId} · ${plan.resolvedFolder}`}
              </Text>
            </Row>
            <Text size="xs" muted>
              {plan.reason}
            </Text>
            {plan.backupWillBeCreated ? (
              <Text size="xs" muted>
                {tr(lang, 'backupCreated')}
              </Text>
            ) : null}
          </Stack>
        </Box>
      ))}
    </Stack>
  )
}

export function ErrorLine(props: { message: string | null }) {
  if (!props.message) return null
  return (
    <Text tone="danger" size="xs">
      {props.message}
    </Text>
  )
}

export function FilesAndBytes(props: { files: number; bytes: number }) {
  const lang = useLang()
  return (
    <Text size="xs" muted>
      {tr(lang, 'filesAndBytes', {
        files: props.files,
        size: formatBytes(props.bytes)
      })}
    </Text>
  )
}
