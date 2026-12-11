import {
  atom,
  Badge,
  Button,
  Heading,
  plugin,
  read,
  Row,
  set,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { SkillsState } from './protocol'

const marketState = atom<SkillsState | null>(null)
const loadError = atom<string | null>(null)
const loading = atom<boolean>(false)

async function refreshState(): Promise<void> {
  set(loading, true)
  set(loadError, null)
  try {
    const next = await plugin.request('skills.refresh')
    set(marketState, next)
  } catch (err) {
    set(loadError, (err as Error)?.message || 'Failed to load skills state')
  } finally {
    set(loading, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('skills.changed', () => {
      void refreshState()
    })
  )
  void plugin
    .request('skills.getState')
    .then((next) => {
      set(marketState, next)
      set(loadError, null)
    })
    .catch((err) => {
      set(loadError, (err as Error)?.message || 'Failed to load skills state')
    })
}

export default function Panel() {
  const state = read(marketState)
  const err = read(loadError)
  const isLoading = read(loading)

  const globalCount = state ? state.skills.filter((s) => s.scope === 'global').length : 0
  const projectCount = state ? state.skills.filter((s) => s.scope === 'project').length : 0
  const backupCount = state ? state.backups.length : 0

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Skills Market</Heading>
        <Badge tone="accent">{state ? `${state.skills.length} skills` : '-'}</Badge>
      </Row>
      <Row gap="xs">
        <Button disabled={isLoading} onPress={refreshState}>
          {isLoading ? 'Refreshing...' : 'Refresh'}
        </Button>
      </Row>
      {err ? (
        <Text tone="danger" size="xs">
          {err}
        </Text>
      ) : null}
      {state ? (
        <Stack gap="xs">
          <Text size="sm">
            Workspace: {state.workspace.status}
            {state.workspace.displayName ? ` (${state.workspace.displayName})` : ''}
          </Text>
          <Text muted size="xs">
            Global: {globalCount} · Project: {projectCount} · Backups: {backupCount}
          </Text>
        </Stack>
      ) : (
        <Text muted size="xs">
          Loading dual-scope skills inventory...
        </Text>
      )}
    </Stack>
  )
}
