import {
  Badge,
  Button,
  Callout,
  Heading,
  plugin,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import { AgentsTab } from './ui/agents.tsx'
import { DiscoverTab } from './ui/discover.tsx'
import { InstalledTab } from './ui/installed.tsx'
import { loadBackups, refreshState, runSearch } from './ui/actions.ts'
import { tr } from './ui/i18n.ts'
import {
  discoverQueryAtom,
  errText,
  flashAtom,
  langOverrideAtom,
  loadErrorAtom,
  refreshingAtom,
  searchAtom,
  stateAtom,
  tabAtom,
  useLang
} from './ui/state.ts'

function normalizeTab(value: string): string {
  return value === 'discover' || value === 'agents' ? value : 'installed'
}

function startTabData(tab: string): void {
  if (tab === 'discover') {
    const query = read(discoverQueryAtom)
    if (query.trim() && read(searchAtom).status === 'idle') {
      void runSearch(query)
    }
  }
  if (tab === 'agents') {
    void loadBackups()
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
      set(stateAtom, next)
      set(loadErrorAtom, null)
    })
    .catch((error) => {
      set(loadErrorAtom, errText(error))
    })
  startTabData(normalizeTab(read(tabAtom)))
}

export default function Panel() {
  const state = read(stateAtom)
  const error = read(loadErrorAtom)
  const busy = read(refreshingAtom)
  const flash = read(flashAtom)
  const lang = useLang()
  const tab = normalizeTab(read(tabAtom))
  const ready = state?.workspace.status === 'ready'

  const pill = !state
    ? '—'
    : ready
      ? [state.workspace.displayName ?? state.workspace.workspaceId ?? 'Workspace', state.workspace.branch]
          .filter((part): part is string => Boolean(part))
          .join(' · ')
      : tr(lang, 'globalOnly')

  const onTabChange = (value: string): void => {
    set(tabAtom, value)
    startTabData(normalizeTab(value))
  }

  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap gap="sm">
        <Row gap="sm" align="center" wrap>
          <Heading level={2}>{tr(lang, 'title')}</Heading>
          <Badge key="skills-count" tone="accent">
            {state ? tr(lang, 'totalSkills', { n: state.skills.length }) : '—'}
          </Badge>
          <Badge key="workspace-pill" tone={ready ? 'neutral' : 'warning'}>
            {pill}
          </Badge>
        </Row>
        <Row gap="xs" align="center">
          <Button
            size="sm"
            icon="refresh"
            disabled={busy}
            onPress={() => void refreshState()}
          >
            {busy ? tr(lang, 'refreshing') : tr(lang, 'refresh')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            tooltip={tr(lang, 'langToggleTooltip')}
            onPress={() => set(langOverrideAtom, lang === 'zh' ? 'en' : 'zh')}
          >
            {tr(lang, 'langToggle')}
          </Button>
        </Row>
      </Row>

      {error ? (
        <Callout tone="danger" title={tr(lang, 'loadFailed')} icon="warning">
          {error}
        </Callout>
      ) : null}
      {flash ? <Callout tone={flash.tone}>{flash.text}</Callout> : null}
      {state && !ready ? (
        <Text size="xs" muted>
          {tr(lang, 'globalOnlyHint')}
        </Text>
      ) : null}

      {!state && !error ? (
        <Row gap="xs" align="center">
          <Spinner label={tr(lang, 'loading')} />
          <Text size="xs" muted>
            {tr(lang, 'loading')}
          </Text>
        </Row>
      ) : null}

      {state ? (
        <Tabs label={tr(lang, 'tabsLabel')} value={tab} onChange={onTabChange}>
          <Tab value="installed" label={tr(lang, 'installedTab')} icon="package">
            <InstalledTab />
          </Tab>
          <Tab value="discover" label={tr(lang, 'discoverTab')} icon="search">
            <DiscoverTab />
          </Tab>
          <Tab value="agents" label={tr(lang, 'agentsTab')} icon="agent">
            <AgentsTab />
          </Tab>
        </Tabs>
      ) : null}
    </Stack>
  )
}
