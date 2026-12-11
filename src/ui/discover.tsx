import {
  Badge,
  Box,
  Button,
  Callout,
  EmptyState,
  Input,
  read,
  Row,
  Spinner,
  Stack,
  set,
  Text
} from 'orca'
import type { SearchSkillResult, SkillScope } from '../protocol.ts'
import {
  rememberSearchQuery,
  runSearch,
  toggleInstallDrawer
} from './actions.ts'
import { InstallFlow, ManualAddSection } from './install.tsx'
import { formatInstalls } from './format.ts'
import { tr, type Lang } from './i18n.ts'
import {
  discoverQueryAtom,
  installDraftsAtom,
  openInstallKeyAtom,
  searchAtom,
  useLang
} from './state.ts'

export function DiscoverTab() {
  const lang = useLang()
  const query = read(discoverQueryAtom)
  const search = read(searchAtom)
  const openKey = read(openInstallKeyAtom)
  const drafts = read(installDraftsAtom)

  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Row gap="xs" align="end" wrap>
          <Input
            label={tr(lang, 'searchLabel')}
            type="search"
            placeholder={tr(lang, 'searchPlaceholder')}
            value={query}
            onChange={rememberSearchQuery}
            onSubmit={(value) => {
              rememberSearchQuery(value)
              void runSearch(value)
            }}
          />
          <Button
            size="sm"
            icon="search"
            disabled={search.status === 'loading' || !query.trim()}
            onPress={() => void runSearch(query)}
          >
            {search.status === 'loading' ? tr(lang, 'searching') : tr(lang, 'search')}
          </Button>
        </Row>
        <Text size="xs" muted>
          {tr(lang, 'discoverHint')}
        </Text>
      </Stack>

      {search.status === 'loading' ? (
        <Row gap="xs" align="center">
          <Spinner label={tr(lang, 'searching')} />
          <Text size="xs" muted>
            {tr(lang, 'searching')}
          </Text>
        </Row>
      ) : null}

      {search.status === 'error' && search.message ? (
        <Callout tone="danger" title={tr(lang, 'loadFailed')} icon="warning">
          {search.message}
        </Callout>
      ) : null}

      {search.status === 'ready' && search.skills.length === 0 ? (
        <EmptyState
          title={tr(lang, 'searchNoResultsTitle')}
          description={tr(lang, 'searchNoResultsBody')}
          icon="search"
        />
      ) : null}

      {search.status === 'idle' ? (
        <EmptyState
          title={tr(lang, 'searchEmptyTitle')}
          description={tr(lang, 'searchEmptyBody')}
          icon="search"
        />
      ) : null}

      {search.status === 'ready' && search.skills.length > 0 ? (
        <Stack gap="sm">
          {search.skills.map((hit, index) => (
            <SearchHitCard
              key={`hit-${index}`}
              hit={hit}
              index={index}
              lang={lang}
              open={openKey === installKey(hit) && Boolean(drafts[installKey(hit)])}
            />
          ))}
        </Stack>
      ) : null}

      <ManualAddSection />
    </Stack>
  )
}

function installKey(hit: SearchSkillResult): string {
  return `discover:${hit.id}`
}

function scopeNames(scopes: readonly SkillScope[], lang: Lang): string {
  if (scopes.length === 0) return '—'
  return scopes
    .map((scope) => tr(lang, scope === 'global' ? 'global' : 'project'))
    .join(', ')
}

function SearchHitCard(props: {
  hit: SearchSkillResult
  index: number
  lang: Lang
  open: boolean
}) {
  const { hit, index, lang, open } = props
  return (
    <Box key={`hit-${index}`} border padding="sm" radius="md">
      <Stack gap="sm">
        <Row justify="between" align="start" wrap gap="sm">
          <Stack gap="xs">
            <Row gap="xs" align="center" wrap>
              <Text weight="semibold">{hit.name}</Text>
              {hit.installed ? (
                <Badge tone="success">{tr(lang, 'installedBadge')}</Badge>
              ) : null}
            </Row>
            <Text size="xs" muted>
              {hit.source}
            </Text>
            <Row gap="sm" align="center" wrap>
              <Text size="xs" weight="medium">
                {tr(lang, 'installs', { n: formatInstalls(hit.installs) })}
              </Text>
              {hit.installed ? (
                <Text size="xs" muted>
                  {tr(lang, 'installedTargets', {
                    scopes: scopeNames(hit.installedScopes, lang),
                    agents:
                      hit.installedAgents.length > 0
                        ? hit.installedAgents.join(', ')
                        : '—'
                  })}
                </Text>
              ) : null}
            </Row>
          </Stack>
          <Button
            size="sm"
            variant={open ? 'outline' : 'solid'}
            icon={open ? 'collapse' : 'download'}
            onPress={() => toggleInstallDrawer(installKey(hit), hit.source, hit.skillId)}
          >
            {open ? tr(lang, 'hideDrawer') : tr(lang, 'configure')}
          </Button>
        </Row>
        {open ? <InstallFlow draftKey={installKey(hit)} /> : null}
      </Stack>
    </Box>
  )
}
