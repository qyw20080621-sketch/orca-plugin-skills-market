import {
  Box,
  Button,
  Checkbox,
  CodeView,
  Collapsible,
  Input,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Text
} from 'orca'
import {
  closeInstallDrawer,
  previewManualSource,
  runInstall,
  runPlan,
  setInstallPolicy,
  setInstallScope,
  toggleInstallAgent,
  toggleInstallSkill
} from './actions.ts'
import {
  AgentPicker,
  PlanResults,
  PolicySelect,
  ResultsList,
  ScopePicker
} from './common.tsx'
import { formatBytes } from './format.ts'
import { tr } from './i18n.ts'
import {
  MANUAL_INSTALL_KEY,
  installDraftsAtom,
  manualInputAtom,
  openInstallKeyAtom,
  stateAtom,
  useLang
} from './state.ts'

/**
 * Preview -> Plan -> Install, drawn where it was opened: inside a Discover
 * result card or inside the Manual Add collapsible section.
 */
export function InstallFlow(props: { draftKey: string }) {
  const lang = useLang()
  const state = read(stateAtom)
  const draft = read(installDraftsAtom)[props.draftKey]
  if (!state || !draft) return null

  const preview = draft.preview

  return (
    <Box border padding="sm" radius="md">
      <Stack gap="sm">
        <Row justify="between" align="center">
          <Text weight="medium">{tr(lang, 'previewTitle')}</Text>
          <Button size="xs" variant="ghost" icon="close" onPress={closeInstallDrawer}>
            {tr(lang, 'close')}
          </Button>
        </Row>
        {draft.loading ? (
          <Row gap="xs" align="center">
            <Spinner label={tr(lang, 'previewing')} />
            <Text size="xs" muted>
              {tr(lang, 'previewing')}
            </Text>
          </Row>
        ) : null}
        {draft.error ? (
          <Text tone="danger" size="xs">
            {draft.error}
          </Text>
        ) : null}
        {preview ? (
          <Stack gap="sm">
            <Text size="xs" muted>
              {`${preview.sourceLabel} · ${preview.sourceKind}`}
            </Text>
            {preview.skills.length > 1 ? (
              <Stack gap="xs">
                <Text size="xs" weight="medium">
                  {tr(lang, 'selectSkills')}
                </Text>
                {preview.skills.map((skill) => (
                  <Checkbox
                    key={`select-${skill.skillId}`}
                    label={skill.name || skill.skillId}
                    description={skill.description || undefined}
                    checked={draft.selectedSkills.includes(skill.skillId)}
                    onChange={() => toggleInstallSkill(props.draftKey, skill.skillId)}
                  />
                ))}
              </Stack>
            ) : null}
            {preview.skills
              .filter(
                (skill) =>
                  preview.skills.length === 1 ||
                  draft.selectedSkills.includes(skill.skillId)
              )
              .map((skill) => (
                <Box key={`preview-${skill.skillId}`} border padding="sm" radius="sm">
                  <Stack gap="xs">
                    <Row justify="between" align="center" wrap gap="sm">
                      <Text weight="medium">{skill.name || skill.skillId}</Text>
                      <Text size="xs" muted>
                        {tr(lang, 'filesAndBytes', {
                          files: skill.filesCount,
                          size: formatBytes(skill.totalBytes)
                        })}
                      </Text>
                    </Row>
                    {skill.description ? (
                      <Text size="xs" muted>
                        {skill.description}
                      </Text>
                    ) : null}
                    <CodeView
                      code={skill.rawSkillMdPreview}
                      language="markdown"
                      label={tr(lang, 'skillMd')}
                      maxHeight="sm"
                    />
                  </Stack>
                </Box>
              ))}
            <ScopePicker
              workspace={state.workspace}
              value={draft.scope}
              onChange={(scope) => setInstallScope(props.draftKey, scope)}
            />
            <AgentPicker
              agents={state.agents}
              scope={draft.scope}
              selected={draft.agents}
              onToggle={(agentId) => toggleInstallAgent(props.draftKey, agentId)}
            />
            <PolicySelect
              value={draft.policy}
              onChange={(policy) => setInstallPolicy(props.draftKey, policy)}
            />
            {draft.agents.length === 0 ? (
              <Text size="xs" tone="warning">
                {tr(lang, 'noAgentsSelected')}
              </Text>
            ) : null}
            <Row gap="xs" wrap>
              <Button
                size="sm"
                variant="outline"
                icon="check"
                disabled={draft.planning || draft.installing}
                onPress={() => void runPlan(props.draftKey, lang)}
              >
                {draft.planning ? tr(lang, 'planning') : tr(lang, 'plan')}
              </Button>
              <Button
                size="sm"
                icon="download"
                disabled={draft.installing || draft.planning || draft.agents.length === 0}
                onPress={() => void runInstall(props.draftKey, lang)}
              >
                {draft.installing ? tr(lang, 'installing') : tr(lang, 'install')}
              </Button>
            </Row>
            {draft.planError ? (
              <Text tone="danger" size="xs">
                {draft.planError}
              </Text>
            ) : null}
            {draft.plan ? (
              <PlanResults plans={draft.plan} title={tr(lang, 'planTitle')} />
            ) : null}
            {draft.resultsError ? (
              <Text tone="danger" size="xs">
                {draft.resultsError}
              </Text>
            ) : null}
            {draft.results ? (
              <ResultsList results={draft.results} title={tr(lang, 'resultsTitle')} />
            ) : null}
          </Stack>
        ) : null}
      </Stack>
    </Box>
  )
}

/** Manual Add / Import: the same flow, expanded inside its own section. */
export function ManualAddSection() {
  const lang = useLang()
  const input = read(manualInputAtom)
  const openKey = read(openInstallKeyAtom)
  const draft = read(installDraftsAtom)[MANUAL_INSTALL_KEY]
  const showing = openKey === MANUAL_INSTALL_KEY && Boolean(draft)

  return (
    <Collapsible
      key="manual-add"
      title={tr(lang, 'manualTitle')}
      description={tr(lang, 'manualDescription')}
    >
      <Stack gap="sm">
        <Input
          label={tr(lang, 'sourceInput')}
          placeholder={tr(lang, 'sourcePlaceholder')}
          value={input}
          onChange={(value) => set(manualInputAtom, value)}
          onSubmit={(value) => {
            set(manualInputAtom, value)
            previewManualSource(value)
          }}
        />
        <Row gap="xs" wrap>
          <Button
            size="sm"
            variant="outline"
            icon="upload"
            disabled={!input.trim()}
            onPress={() => previewManualSource(input)}
          >
            {tr(lang, 'previewSource')}
          </Button>
          {showing ? (
            <Button size="sm" variant="ghost" onPress={closeInstallDrawer}>
              {tr(lang, 'hideDrawer')}
            </Button>
          ) : null}
        </Row>
        {showing ? <InstallFlow draftKey={MANUAL_INSTALL_KEY} /> : null}
      </Stack>
    </Collapsible>
  )
}
