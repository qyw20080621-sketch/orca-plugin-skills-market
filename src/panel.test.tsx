import {
  assert,
  mockHost,
  mount,
  test,
  type MockHost,
  type TestPanel
} from 'orca/testing'
import * as panel from './panel.tsx'
import type { SearchSkillResult } from './protocol.ts'
import { runSearch } from './ui/actions.ts'
import {
  createMockRequests,
  createWorld,
  defaultState,
  deployedState,
  emptyState,
  globalOnlyState,
  type FixtureWorld
} from './fixtures.ts'

async function open(
  options: { world?: FixtureWorld; locale?: string } = {}
): Promise<{ view: TestPanel; host: ReturnType<typeof mockHost>; world: FixtureWorld }> {
  const world = options.world ?? createWorld()
  const host = mockHost({ requests: createMockRequests(world) })
  const view = await mount(panel, { host, locale: options.locale })
  return { view, host, world }
}

function buttonInCard(
  view: TestPanel,
  text: string,
  cardKey: string
) {
  return view
    .findAll({ role: 'button', text })
    .find((element) => element.path.includes(`skill-${cardKey}`))
}

function buttonInHit(
  view: TestPanel,
  text: string,
  hitIndex: number
) {
  return view
    .findAll({ role: 'button', text })
    .find((element) => element.path.includes(`hit-${hitIndex}`))
}

/** The target-agent checkbox whose label carries this agent id. */
function agentBox(view: TestPanel, agentId: string) {
  return view.find({ role: 'checkbox', label: new RegExp(`\\(${agentId}\\)`) })
}

/** One extra copy of `folder`, as another agent already has it on disk. */
function copyFor(
  folder: string,
  agentId: string,
  agentLabel: string,
  hashSuffix = ''
) {
  const source = defaultState().skills.find((skill) => skill.folder === folder)
  assert.ok(source)
  return {
    ...source,
    agentId,
    agentLabel,
    rootPath: `C:/Users/Admin/${agentId}/skills`,
    skillPath: `C:/Users/Admin/${agentId}/skills/${folder}`,
    contentHash: `${source!.contentHash}${hashSuffix}`
  }
}

function assertClean(view: TestPanel): void {
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
}

/** `plugin.request` calls are recorded as one host method; pull out one worker name's inputs. */
function requestInputs(host: MockHost, name: string): unknown[] {
  return host.calls
    .filter((call) => call.method === 'plugin.request')
    .map((call) => call.params as { name?: string; input?: unknown })
    .filter((params) => params.name === name)
    .map((params) => params.input)
}

test('shows the header, count badge, workspace pill and switches language', async () => {
  const { view } = await open({ locale: 'zh-CN' })

  assert.equal(view.find({ text: '6 个技能' })?.text, '6 个技能')
  assert.ok(view.find({ text: 'skills-market · skills-market-v1' }))
  assert.ok(view.find({ role: 'tab', label: '已安装' }))
  assert.ok(view.find({ role: 'tab', label: '发现' }))
  assert.ok(view.find({ role: 'tab', label: 'Agent 与备份' }))
  assert.ok(view.find({ role: 'button', text: '刷新' }))
  assert.equal(view.findAll({ role: 'button', text: '查看' }).length, 6)
  assert.ok(view.find({ label: '筛选技能' }))

  await view.press({ role: 'button', text: '中/EN' })
  assert.equal(view.find({ text: '6 skills' })?.text, '6 skills')
  assert.ok(view.find({ role: 'tab', label: 'Installed' }))
  assert.ok(view.find({ role: 'button', text: 'View' }))
  assert.ok(view.find({ label: 'Filter skills' }))

  await view.press({ role: 'button', text: '中/EN' })
  assert.ok(view.find({ role: 'tab', label: '已安装' }))
  assertClean(view)
  await view.unmount()
})

test('stays usable in global-only mode and disables project scope with a reason', async () => {
  const world = createWorld({ state: globalOnlyState() })
  const { view } = await open({ world, locale: 'zh-CN' })

  assert.ok(view.find({ text: '仅全局模式' }))
  assert.equal(view.find({ text: '4 个技能' })?.text, '4 个技能')
  assert.ok(view.find({ role: 'tab', label: '已安装' }))
  assert.ok(view.find({ text: '未聚焦本地项目工作区，项目范围已关闭；全局技能仍可正常使用。' }))

  await view.select({ type: 'Tabs' }, 'discover')
  await view.type({ label: '搜索 skills.sh' }, 'design')
  await view.press({ role: 'button', text: '搜索' })
  await view.press(view.findAll({ role: 'button', text: '配置安装' })[0])

  const scope = view.find({ type: 'RadioGroup', label: '目标范围' })
  assert.ok(scope)
  const options = scope!.props.options as Array<{ value: string; disabled?: boolean }>
  assert.equal(options.find((option) => option.value === 'project')?.disabled, true)
  assert.ok(view.find({ text: '项目范围需要已就绪的本地工作区。' }))

  assertClean(view)
  await view.unmount()
})

test('filters the installed inventory by scope, query and agent chips', async () => {
  const { view } = await open()

  assert.ok(view.find({ text: 'PDF Toolkit (pdf-toolkit)' }))
  assert.ok(view.find({ text: 'C:/Users/Admin/.agents/skills' }))
  assert.ok(view.find({ text: 'Shared (.agents)' }))

  await view.select({ label: 'Scope' }, 'project')
  assert.ok(view.find({ text: 'Frontend Design (frontend-design)' }))
  assert.equal(view.find({ text: 'PDF Toolkit (pdf-toolkit)' }), null)

  await view.select({ label: 'Scope' }, 'all')
  await view.type({ label: 'Filter skills' }, 'review')
  assert.ok(view.find({ text: 'Code Review (code-review)' }))
  assert.equal(view.find({ text: 'PDF Toolkit (pdf-toolkit)' }), null)

  await view.type({ label: 'Filter skills' }, '', { replace: true })
  await view.press({ role: 'button', text: 'Claude' })
  assert.ok(view.find({ text: 'Frontend Design (frontend-design)' }))
  assert.equal(view.find({ text: 'Code Review (code-review)' }), null)
  assert.equal(view.find({ text: 'PDF Toolkit (pdf-toolkit)' }), null)

  await view.press({ role: 'button', text: 'All agents' })
  assert.ok(view.find({ text: 'PDF Toolkit (pdf-toolkit)' }))
  assertClean(view)
  await view.unmount()
})

test('toggles an in-place SKILL.md and file preview inside the clicked card', async () => {
  const { view, host } = await open()

  const viewButtons = view.findAll({ role: 'button', text: 'View' })
  assert.equal(viewButtons.length, 6)
  await view.press(viewButtons[0])

  assert.deepEqual(requestInputs(host, 'skills.readContent')[0], {
    scope: 'global',
    agentId: 'universal',
    folder: 'pdf-toolkit'
  })
  const marker = view.find({ text: /pdf-toolkit-body-marker/ })
  assert.ok(marker)
  assert.ok(marker!.path.includes('skill-global:universal:pdf-toolkit'))
  assert.ok(view.find({ label: 'scripts/step-2.py' }))
  assert.ok(view.find({ text: 'SKILL.md' }))

  await view.press({ role: 'button', text: 'Close' })
  assert.equal(view.find({ text: /pdf-toolkit-body-marker/ }), null)
  assertClean(view)
  await view.unmount()
})

test('syncs an installed skill to selected targets with per-target results', async () => {
  const { view, host } = await open()

  const syncButton = buttonInCard(view, 'Convert / Sync', 'global:codex:code-review')
  assert.ok(syncButton)
  await view.press(syncButton!)

  await view.select({ label: 'Target scope' }, 'project')
  await view.select({ label: 'Conflict policy' }, 'rename')
  await view.press({ role: 'button', text: 'Convert now' })

  assert.deepEqual(requestInputs(host, 'skills.sync')[0], {
    from: { scope: 'global', agentId: 'codex', folder: 'code-review' },
    targets: [
      { scope: 'project', agentId: 'universal' },
      { scope: 'project', agentId: 'claude' }
    ],
    conflictPolicy: 'rename',
    removeSource: false,
    forceRemoveSource: false
  })
  assert.equal(view.findAll({ text: 'New installation' }).length, 2)
  assert.equal(view.findAll({ text: 'installed' }).length, 2)
  assert.ok(view.find({ text: 'Sync results' }))

  assertClean(view)
  await view.unmount()
})

test('updates managed skills directly but gates modified skills behind force', async () => {
  const { view, host } = await open()

  const managedUpdate = buttonInCard(view, 'Update', 'global:universal:pdf-toolkit')
  assert.ok(managedUpdate)
  assert.equal(managedUpdate!.disabled, false)
  await view.press(managedUpdate!)

  assert.deepEqual(requestInputs(host, 'skills.update')[0], {
    scope: 'global',
    agentId: 'universal',
    folder: 'pdf-toolkit',
    force: false
  })
  assert.ok(view.find({ text: /Updated · backup bk_update_0009/ }))

  const modifiedUpdate = buttonInCard(view, 'Update', 'global:codex:code-review')
  assert.ok(modifiedUpdate)
  await view.press(modifiedUpdate!)

  assert.ok(view.find({ text: /This skill differs from upstream/ }))
  const forceCheckbox = view.find({ role: 'checkbox', label: 'Force Update' })
  assert.ok(forceCheckbox)
  const confirmDisabled = view.find({ role: 'button', text: 'Confirm Update' })
  assert.ok(confirmDisabled)
  assert.equal(confirmDisabled!.disabled, true)

  await view.toggle({ label: 'Force Update' })
  await view.press({ role: 'button', text: 'Confirm Update' })

  assert.deepEqual(requestInputs(host, 'skills.update')[1], {
    scope: 'global',
    agentId: 'codex',
    folder: 'code-review',
    force: true
  })

  assertClean(view)
  await view.unmount()
})

test('hides uninstall for read-only skills and forces confirmation for modified ones', async () => {
  const { view, host } = await open()

  assert.equal(view.findAll({ role: 'button', text: 'Uninstall' }).length, 4)
  assert.equal(buttonInCard(view, 'Uninstall', 'global:codex:.system'), undefined)

  const uninstall = buttonInCard(view, 'Uninstall', 'global:codex:code-review')
  assert.ok(uninstall)
  await view.press(uninstall!)

  assert.ok(view.find({ role: 'checkbox', label: 'Force Uninstall' }))
  const confirm = view.find({ role: 'button', text: 'Confirm Uninstall' })
  assert.ok(confirm)
  assert.equal(confirm!.disabled, true)

  await view.toggle({ label: 'Force Uninstall' })
  await view.press({ role: 'button', text: 'Confirm Uninstall' })

  assert.deepEqual(requestInputs(host, 'skills.uninstall')[0], {
    scope: 'global',
    agentId: 'codex',
    folder: 'code-review',
    force: true
  })
  assert.ok(view.find({ text: /Uninstalled · backup bk_uninstall_0009/ }))
  assert.equal(view.find({ text: '5 skills' })?.text, '5 skills')
  assert.equal(view.find({ text: 'Code Review (code-review)' }), null)

  assertClean(view)
  await view.unmount()
})

test('searches skills.sh, sorts by installs and installs a hit in place', async () => {
  const { view, host } = await open()

  await view.select({ type: 'Tabs' }, 'discover')
  await view.type({ label: 'Search skills.sh' }, 'design')
  await view.press({ role: 'button', text: 'Search' })

  assert.deepEqual(requestInputs(host, 'skills.search')[0], {
    query: 'design',
    limit: 20
  })
  const installTexts = view
    .findAll({ text: /^\d[\d.]*[KM]? installs$/ })
    .map((element) => element.text)
  assert.deepEqual(installTexts, [
    '1.9M installs',
    '978.6K installs',
    '245.3K installs',
    '42.1K installs',
    '12.8K installs'
  ])
  assert.equal(view.findAll({ role: 'status', text: 'Installed' }).length, 3)

  const configure = view.findAll({ role: 'button', text: 'Configure / Install' })
  assert.equal(configure.length, 5)
  await view.press(configure[1])

  assert.deepEqual(requestInputs(host, 'skills.previewSource')[0], {
    input: 'acme/agent-skills',
    skillId: 'code-review'
  })
  const preview = view.find({ text: /code-review-preview-marker/ })
  assert.ok(preview)
  assert.ok(preview!.path.includes('hit-1'))
  assert.equal(view.find({ text: /pdf-toolkit-preview-marker/ }), null)
  assert.ok(view.find({ role: 'button', text: 'Hide' }))

  await view.press({ role: 'button', text: 'Preview Plan' })
  const planCall = requestInputs(host, 'skills.planInstall')[0] as {
    previewId: string
    selectedSkills: string[]
    targets: Array<{ scope: string; agentId: string }>
    conflictPolicy: string
  }
  assert.equal(planCall.previewId, 'pv_code-review')
  assert.deepEqual(planCall.selectedSkills, ['code-review'])
  assert.deepEqual(planCall.targets, [
    { scope: 'global', agentId: 'universal' },
    { scope: 'global', agentId: 'claude' }
  ])
  assert.equal(planCall.conflictPolicy, 'overwrite')
  assert.equal(view.findAll({ text: 'New installation' }).length, 2)

  await view.press({ role: 'button', text: 'Install' })
  assert.equal(view.findAll({ text: 'installed' }).length, 2)
  assert.equal(view.find({ text: '8 skills' })?.text, '8 skills')

  assertClean(view)
  await view.unmount()
})

test('manual add runs preview, plan and install inside the collapsible section', async () => {
  const { view, host } = await open()
  const source = 'C:\\Users\\Admin\\skills\\my-skill'

  await view.select({ type: 'Tabs' }, 'discover')
  await view.toggle({ label: 'Manual Add / Import' })
  await view.type({ label: 'Source' }, source)
  await view.press({ role: 'button', text: 'Preview Source' })

  assert.deepEqual(requestInputs(host, 'skills.previewSource')[0], { input: source })
  const preview = view.find({ text: /my-skill-preview-marker/ })
  assert.ok(preview)
  assert.ok(preview!.path.includes('manual-add'))
  assert.ok(view.find({ text: /helper-skill-preview-marker/ }))

  await view.press({ role: 'button', text: 'Preview Plan' })
  const planCall = requestInputs(host, 'skills.planInstall')[0] as {
    selectedSkills: string[]
    targets: Array<{ scope: string; agentId: string }>
  }
  assert.deepEqual(planCall.selectedSkills, ['my-skill', 'helper-skill'])
  assert.equal(planCall.targets.length, 2)
  assert.equal(view.findAll({ text: 'New installation' }).length, 4)

  await view.press({ role: 'button', text: 'Install' })
  assert.equal(view.findAll({ text: 'installed' }).length, 4)
  assert.equal(view.find({ text: '10 skills' })?.text, '10 skills')

  assertClean(view)
  await view.unmount()
})

test('shows agents, saves default preferences and restores or deletes backups', async () => {
  const { view, host } = await open()

  await view.select({ type: 'Tabs' }, 'agents')
  assert.equal(requestInputs(host, 'skills.listBackups').length, 1)
  assert.ok(view.find({ text: /Claude \(claude\)/ }))
  assert.ok(view.find({ text: /C:\/Users\/Admin\/\.claude\/skills/ }))
  assert.ok(view.find({ text: /No project workspace|workspace/ }))

  await view.select({ label: 'Default scope' }, 'project')
  await view.select({ label: 'Default conflict policy' }, 'skip')
  await view.toggle({ label: 'Cursor (cursor)' })
  await view.slide({ label: 'Max backups' }, 30)
  await view.press({ role: 'button', text: 'Save settings' })

  assert.deepEqual(requestInputs(host, 'skills.saveSettings')[0], {
    defaultScope: 'project',
    defaultAgents: ['universal', 'claude', 'cursor'],
    defaultConflictPolicy: 'skip',
    maxBackups: 30
  })
  assert.ok(view.find({ text: 'Settings saved' }))

  const restoreButtons = view.findAll({ role: 'button', text: 'Restore' })
  assert.equal(restoreButtons.length, 3)
  await view.press(restoreButtons[0])
  await view.toggle({ label: 'Overwrite existing folder (force)' })
  await view.press({ role: 'button', text: 'Confirm Restore' })

  assert.deepEqual(requestInputs(host, 'skills.restoreBackup')[0], {
    backupId: 'bk_overwrite_0001',
    force: true
  })
  assert.ok(view.find({ text: /Restored to/ }))

  const deleteButtons = view.findAll({ role: 'button', text: 'Delete' })
  await view.press(deleteButtons[1])
  await view.press({ role: 'button', text: 'Confirm Delete' })

  assert.deepEqual(requestInputs(host, 'skills.deleteBackup')[0], {
    backupId: 'bk_uninstall_0002'
  })
  assert.ok(view.find({ text: 'Backup deleted' }))
  assert.equal(view.findAll({ role: 'button', text: 'Restore' }).length, 2)

  await view.press({ role: 'button', text: 'Reload backups' })
  assert.equal(requestInputs(host, 'skills.listBackups').length, 2)

  assertClean(view)
  await view.unmount()
})

test('refreshes when the worker reports skills.changed', async () => {
  const world = createWorld()
  const { view, host } = await open({ world })

  assert.equal(view.find({ text: '6 skills' })?.text, '6 skills')

  world.state = { ...world.state, skills: defaultState().skills.slice(0, 5) }
  await view.post('skills.changed', { reason: 'install' })
  assert.equal(view.find({ text: '5 skills' })?.text, '5 skills')

  world.state = { ...world.state, skills: emptyState().skills }
  await view.press({ role: 'button', text: 'Refresh' })
  assert.equal(view.find({ text: '0 skills' })?.text, '0 skills')
  assert.equal(requestInputs(host, 'skills.refresh').length, 2)

  assertClean(view)
  await view.unmount()
})

test('ignores stale out-of-order search responses when searching rapidly', async () => {
  const world = createWorld()
  const baseRequests = createMockRequests(world)
  type SearchResponse = { query: string; skills: SearchSkillResult[] }
  let resolveSlow!: (value: SearchResponse) => void
  const slowPromise = new Promise<SearchResponse>((resolve) => {
    resolveSlow = resolve
  })
  const host = mockHost({
    requests: {
      ...baseRequests,
      'skills.search': async (input: { query: string; limit?: number }): Promise<SearchResponse> => {
        const query = input?.query ?? ''
        if (query === 'slow') {
          return slowPromise
        }
        return {
          query,
          skills: [
            {
              id: 'fast/repo/fast-skill',
              source: 'fast/repo',
              skillId: 'fast-skill',
              name: 'Fast Skill',
              installs: 500,
              installed: false,
              installedScopes: [],
              installedAgents: []
            }
          ]
        }
      }
    }
  })

  const view = await mount(panel, { host })
  await view.select({ type: 'Tabs' }, 'discover')

  const slowRun = runSearch('slow')
  const fastRun = runSearch('fast')
  await fastRun

  resolveSlow({
    query: 'slow',
    skills: [
      {
        id: 'slow/repo/stale-skill',
        source: 'slow/repo',
        skillId: 'stale-skill',
        name: 'Stale Skill',
        installs: 10,
        installed: false,
        installedScopes: [],
        installedAgents: []
      }
    ]
  })
  await slowRun
  await view.settled()

  assert.ok(view.find({ text: 'Fast Skill' }))
  assert.equal(view.find({ text: 'Stale Skill' }), null)
  assertClean(view)
  await view.unmount()
})

test('resets panel busy state after update, clears stale plan on target change, and closes stale drawer', async () => {
  const world = createWorld()
  const { view } = await open({ world })

  // Update modified skill with force
  const modifiedUpdate = buttonInCard(view, 'Update', 'global:codex:code-review')
  assert.ok(modifiedUpdate)
  await view.press(modifiedUpdate!)
  await view.toggle({ label: 'Force Update' })
  await view.press({ role: 'button', text: 'Confirm Update' })

  // Re-open Sync on that same skill — Sync now button must NOT be stuck disabled (busy: true)
  const syncBtn = buttonInCard(view, 'Convert / Sync', 'global:codex:code-review')
  assert.ok(syncBtn)
  await view.press(syncBtn!)
  const syncNow = view.find({ role: 'button', text: 'Convert now' })
  assert.ok(syncNow)
  assert.equal(syncNow!.disabled, false)

  // If the skill disappears via external skills.changed, its open drawer closes cleanly
  world.state = {
    ...world.state,
    skills: world.state.skills.filter((s) => s.folder !== 'code-review')
  }
  await view.post('skills.changed', { reason: 'uninstall' })
  assert.equal(view.find({ text: 'Sync this skill' }), null)

  // Verify changing install target clears stale plan preview
  await view.select({ type: 'Tabs' }, 'discover')
  await view.type({ label: 'Search skills.sh' }, 'design')
  await view.press({ role: 'button', text: 'Search' })
  await view.press(view.findAll({ role: 'button', text: 'Configure / Install' })[0])
  await view.press({ role: 'button', text: 'Preview Plan' })
  assert.ok(view.find({ text: 'Planned actions' }))

  await view.toggle({ label: 'Claude (claude)' })
  assert.equal(view.find({ text: 'Planned actions' }), null)

  assertClean(view)
  await view.unmount()
})

test('one-click convert presets pick all global agents, the shared root, differing copies or clear', async () => {
  const world = createWorld()
  world.state = {
    ...world.state,
    skills: [
      ...world.state.skills,
      copyFor('code-review', 'claude', 'Claude', '-drift')
    ]
  }
  const { view } = await open({ world, locale: 'zh-CN' })
  const cardKey = 'global:codex:code-review'
  await view.press(buttonInCard(view, '转换 / 同步', cardKey)!)

  // The source agent is locked and says why.
  assert.equal(agentBox(view, 'codex')!.disabled, true)
  assert.ok(view.find({ label: 'Codex (codex) (当前来源)' }))

  await view.press(buttonInCard(view, '转为全 Agent 全局可用', cardKey)!)
  assert.equal(agentBox(view, 'universal')!.props.checked, true)
  assert.equal(agentBox(view, 'claude')!.props.checked, true)
  assert.equal(agentBox(view, 'cursor')!.props.checked, true)
  assert.equal(agentBox(view, 'codex')!.props.checked, false)

  await view.press(buttonInCard(view, '仅共享全局 (.agents)', cardKey)!)
  assert.equal(agentBox(view, 'universal')!.props.checked, true)
  assert.equal(agentBox(view, 'claude')!.props.checked, false)
  assert.equal(agentBox(view, 'cursor')!.props.checked, false)

  await view.select({ label: '冲突策略' }, 'skip')
  await view.press(buttonInCard(view, '对齐差异副本', cardKey)!)
  assert.equal(view.valueOf({ label: '冲突策略' }), 'overwrite')
  assert.equal(agentBox(view, 'claude')!.props.checked, true)
  assert.equal(agentBox(view, 'universal')!.props.checked, false)
  assert.equal(agentBox(view, 'cursor')!.props.checked, false)

  await view.press(buttonInCard(view, '清空选择', cardKey)!)
  assert.equal(agentBox(view, 'claude')!.props.checked, false)
  assert.equal(view.find({ role: 'button', text: '立即转换' })?.disabled, true)

  // The shared .agents copy cannot be converted onto itself.
  const sharedKey = 'global:universal:pdf-toolkit'
  await view.press(buttonInCard(view, '转换 / 同步', sharedKey)!)
  const sharedPreset = buttonInCard(view, '仅共享全局 (.agents)', sharedKey)
  assert.ok(sharedPreset)
  assert.equal(sharedPreset!.disabled, true)

  assertClean(view)
  await view.unmount()
})

test('marks every target agent with its cross-agent installation state', async () => {
  const world = createWorld()
  world.state = {
    ...world.state,
    skills: [
      ...world.state.skills,
      copyFor('code-review', 'universal', 'Shared (.agents)'),
      copyFor('code-review', 'claude', 'Claude', '-drift')
    ]
  }
  const { view } = await open({ world })

  await view.press(buttonInCard(view, 'Convert / Sync', 'global:codex:code-review')!)

  assert.equal(view.find({ role: 'checkbox', label: 'Codex (codex) (Source)' })?.disabled, true)
  assert.equal(
    view.find({
      role: 'checkbox',
      label: 'Shared (.agents) (universal) (Installed · identical)'
    })?.disabled,
    false
  )
  assert.equal(
    view.find({ role: 'checkbox', label: 'Claude (claude) (Installed · differs)' })?.disabled,
    false
  )
  assert.equal(
    view.find({ role: 'checkbox', label: 'Cursor (cursor) (Not installed)' })?.disabled,
    false
  )

  // Discover keeps the plain picker: no installation hints outside SyncPanel.
  await view.select({ type: 'Tabs' }, 'discover')
  await view.type({ label: 'Search skills.sh' }, 'design')
  await view.press({ role: 'button', text: 'Search' })
  await view.press(view.findAll({ role: 'button', text: 'Configure / Install' })[0])
  assert.ok(view.find({ role: 'checkbox', label: 'Claude (claude)' }))
  assert.equal(view.find({ label: /\(Installed · (identical|differs)\)/ }), null)

  assertClean(view)
  await view.unmount()
})

test('moves the original only after copies land, gated for read-only and modified skills', async () => {
  const { view, host } = await open()

  // Read-only sources can be copied but never moved.
  await view.press(buttonInCard(view, 'Convert / Sync', 'global:codex:.system')!)
  const readOnlyMove = view.find({
    role: 'checkbox',
    label: 'Remove original after transfer (Move, auto-backed up)'
  })
  assert.ok(readOnlyMove)
  assert.equal(readOnlyMove!.props.checked, false)
  assert.equal(readOnlyMove!.disabled, true)
  assert.ok(view.find({ text: 'Read-only/system skills can only be copied' }))

  // Locally modified sources need the extra confirmation before Move can run.
  await view.press(buttonInCard(view, 'Convert / Sync', 'global:codex:code-review')!)
  const move = view.find({
    role: 'checkbox',
    label: 'Remove original after transfer (Move, auto-backed up)'
  })
  assert.ok(move)
  assert.equal(move!.props.checked, false)
  assert.equal(move!.disabled, false)
  assert.equal(view.find({ role: 'button', text: 'Convert now' })?.disabled, false)

  await view.toggle({ label: 'Remove original after transfer (Move, auto-backed up)' })
  assert.ok(view.find({ text: /This skill has local edits/ }))
  const gated = view.find({ role: 'button', text: 'Move now' })
  assert.ok(gated)
  assert.equal(gated!.disabled, true)
  assert.equal(view.find({ role: 'checkbox', label: 'Force move modified original' })?.disabled, false)

  await view.toggle({ label: 'Force move modified original' })
  assert.equal(view.find({ role: 'button', text: 'Move now' })?.disabled, false)
  await view.press({ role: 'button', text: 'Move now' })

  const call = requestInputs(host, 'skills.sync')[0] as Record<string, unknown>
  assert.equal(call.removeSource, true)
  assert.equal(call.forceRemoveSource, true)
  assert.ok(view.find({ text: /Moved · original backed up as bk_move_0001/ }))
  // The source card is gone; the two new copies remain.
  const copies = view.findAll({ role: 'text', text: 'Code Review (code-review)' })
  assert.equal(copies.length, 2)
  assert.equal(
    copies.some((element) => element.path.includes('skill-global:codex:code-review')),
    false
  )
  assert.equal(view.find({ text: '7 skills' })?.text, '7 skills')

  assertClean(view)
  await view.unmount()
})

test('keeps the original and explains why when every target was skipped', async () => {
  const world = createWorld()
  world.state = {
    ...world.state,
    skills: [...world.state.skills, copyFor('pdf-toolkit', 'claude', 'Claude')]
  }
  const { view, host } = await open({ world })

  await view.press(buttonInCard(view, 'Convert / Sync', 'global:universal:pdf-toolkit')!)
  await view.select({ label: 'Conflict policy' }, 'skip')
  await view.toggle({ label: 'Remove original after transfer (Move, auto-backed up)' })
  await view.press({ role: 'button', text: 'Move now' })

  const call = requestInputs(host, 'skills.sync')[0] as Record<string, unknown>
  assert.deepEqual(call.targets, [{ scope: 'global', agentId: 'claude' }])
  assert.equal(call.removeSource, true)
  assert.ok(view.find({ text: /Original kept/ }))
  assert.ok(view.find({ text: /all targets were skipped/ }))
  assert.ok(view.find({ text: 'PDF Toolkit (pdf-toolkit)' }))
  assert.equal(view.find({ text: '7 skills' })?.text, '7 skills')

  assertClean(view)
  await view.unmount()
})

test('summarises cross-agent deployment per folder and flags drifted copies', async () => {
  const world = createWorld({ state: deployedState() })
  const { view } = await open({ world })

  assert.ok(
    view.find({ text: 'Deployed: Shared (.agents), Claude, Codex (differs)' })
  )
  // Cards whose folder lives in a single location stay uncluttered.
  assert.equal(view.find({ role: 'text', text: /Deployed: .*Code Review/ }), null)
  assert.equal(view.findAll({ role: 'text', text: /^Deployed: / }).length, 3)

  await view.press({ role: 'button', text: '中/EN' })
  assert.ok(
    view.find({ text: '分布: Shared (.agents), Claude, Codex (有差异)' })
  )

  assertClean(view)
  await view.unmount()
})

test('project:codex All Global Agents includes global:codex, and switching scopes drops source and resets move state', async () => {
  const base = defaultState()
  const projectCodex = {
    ...base.skills.find((s) => s.folder === 'code-review')!,
    scope: 'project' as const,
    agentId: 'codex',
    agentLabel: 'Codex',
    folder: 'proj-codex-skill',
    name: 'Proj Codex Skill',
    origin: 'modified' as const,
    rootPath: 'C:/Users/Admin/orca/workspaces/orca-plugin-skills-market/skills-market-v1/.codex/skills',
    skillPath:
      'C:/Users/Admin/orca/workspaces/orca-plugin-skills-market/skills-market-v1/.codex/skills/proj-codex-skill'
  }
  const world = createWorld({
    state: {
      ...base,
      settings: { ...base.settings, defaultAgents: ['universal'] },
      skills: [...base.skills, projectCodex]
    }
  })
  const { view } = await open({ world })

  // 1. Default sync agents never pre-select the disabled (Source) checkbox when defaultAgents only contains the source.
  await view.press(buttonInCard(view, 'Convert / Sync', 'global:universal:pdf-toolkit')!)
  assert.equal(agentBox(view, 'universal')!.disabled, true)
  assert.equal(agentBox(view, 'universal')!.props.checked, false)

  // 2. For project:codex, clicking All Global Agents MUST include global:codex.
  const cardKey = 'project:codex:proj-codex-skill'
  await view.press(buttonInCard(view, 'Convert / Sync', cardKey)!)
  await view.press(buttonInCard(view, 'All Global Agents', cardKey)!)
  assert.equal(agentBox(view, 'codex')!.disabled, false)
  assert.equal(agentBox(view, 'codex')!.props.checked, true)
  assert.equal(agentBox(view, 'universal')!.props.checked, true)
  assert.equal(agentBox(view, 'claude')!.props.checked, true)
  assert.equal(agentBox(view, 'cursor')!.props.checked, true)

  // Enable Move + Force Move on global scope, then switch scope to project.
  await view.toggle({ label: 'Remove original after transfer (Move, auto-backed up)' })
  await view.toggle({ label: 'Force move modified original' })
  assert.equal(
    view.find({ role: 'checkbox', label: 'Remove original after transfer (Move, auto-backed up)' })!
      .props.checked,
    true
  )

  await view.select({ label: 'Target scope' }, 'project')
  // Switching to project MUST drop project:codex (now the disabled Source) and reset move flags.
  assert.equal(agentBox(view, 'codex')!.disabled, true)
  assert.equal(agentBox(view, 'codex')!.props.checked, false)
  assert.equal(
    view.find({ role: 'checkbox', label: 'Remove original after transfer (Move, auto-backed up)' })!
      .props.checked,
    false
  )
  assert.equal(view.find({ role: 'checkbox', label: 'Force move modified original' }), null)

  // Switching to another skill resets removeSource/results/sourceRemovalMessage too.
  await view.toggle({ label: 'Remove original after transfer (Move, auto-backed up)' })
  await view.press(buttonInCard(view, 'Convert / Sync', 'global:universal:pdf-toolkit')!)
  assert.equal(
    view.find({ role: 'checkbox', label: 'Remove original after transfer (Move, auto-backed up)' })!
      .props.checked,
    false
  )
  await view.press(buttonInCard(view, 'Convert / Sync', cardKey)!)
  assert.equal(
    view.find({ role: 'checkbox', label: 'Remove original after transfer (Move, auto-backed up)' })!
      .props.checked,
    false
  )

  assertClean(view)
  await view.unmount()
})

test('does not misclassify read-only/system secondary copies in Deployed or AgentPicker, and prevents syncing over them', async () => {
  const base = defaultState()
  const pdf = base.skills.find((s) => s.folder === 'pdf-toolkit')!
  const codexPrimaryPdf = {
    ...pdf,
    agentId: 'codex',
    agentLabel: 'Codex',
    rootPath: 'C:/Users/Admin/.codex/skills',
    skillPath: 'C:/Users/Admin/.codex/skills/pdf-toolkit',
    readOnly: false,
    origin: 'managed' as const,
    contentHash: pdf.contentHash
  }
  const codexSystemPdf = {
    ...pdf,
    agentId: 'codex',
    agentLabel: 'Codex',
    rootPath: 'C:/Users/Admin/.codex/skills/.system',
    skillPath: 'C:/Users/Admin/.codex/skills/.system/pdf-toolkit',
    readOnly: true,
    origin: 'system' as const,
    contentHash: `${pdf.contentHash}-system-different`
  }
  const world = createWorld({
    state: {
      ...base,
      skills: [...base.skills, codexPrimaryPdf, codexSystemPdf]
    }
  })
  const { view } = await open({ world })

  // Deployed summary compares ONLY writable copies (universal + codex primary are identical -> NO "(differs)")!
  assert.ok(view.find({ text: 'Deployed: Shared (.agents), Codex' }))
  assert.equal(view.find({ text: /Deployed:.*\(differs\)/ }), null)

  // Opening Sync on global:universal:pdf-toolkit marks global:codex as Read-only/system + disabled
  // (never misclassified as writable identical/differs, never selected by All Global Agents, never aligned).
  await view.press(buttonInCard(view, 'Convert / Sync', 'global:universal:pdf-toolkit')!)
  const codexBox = view.find({
    role: 'checkbox',
    label: 'Codex (codex) (Read-only / system)'
  })
  assert.ok(codexBox)
  assert.equal(codexBox!.disabled, true)
  assert.equal(view.find({ role: 'button', text: 'Align differing copies' }), null)

  await view.press(buttonInCard(view, 'All Global Agents', 'global:universal:pdf-toolkit')!)
  assert.equal(agentBox(view, 'codex')!.props.checked, false)
  assert.equal(agentBox(view, 'claude')!.props.checked, true)
  assert.equal(agentBox(view, 'cursor')!.props.checked, true)

  // Opening Sync on primary global:codex:pdf-toolkit only opens ONE drawer (not the duplicate .system card).
  const codexSyncButtons = view
    .findAll({ role: 'button', text: 'Convert / Sync' })
    .filter((el) => el.path.includes('skill-global:codex:pdf-toolkit'))
  assert.equal(codexSyncButtons.length, 2)
  await view.press(codexSyncButtons[0])
  assert.equal(view.findAll({ text: 'Sync this skill' }).length, 1)

  assertClean(view)
  await view.unmount()
})

test('Align differing copies switches cleanly when differing copies exist only in project or only in global', async () => {
  // Case 1: Differing copy exists ONLY in project, while panel starts on global.
  const base = defaultState()
  const projectOnlyDiff = {
    ...base.skills.find((s) => s.folder === 'pdf-toolkit')!,
    scope: 'project' as const,
    agentId: 'claude',
    agentLabel: 'Claude',
    rootPath:
      'C:/Users/Admin/orca/workspaces/orca-plugin-skills-market/skills-market-v1/.claude/skills',
    skillPath:
      'C:/Users/Admin/orca/workspaces/orca-plugin-skills-market/skills-market-v1/.claude/skills/pdf-toolkit',
    contentHash: 'hash-pdf-toolkit-project-diff'
  }
  const world1 = createWorld({
    state: {
      ...base,
      skills: [...base.skills, projectOnlyDiff]
    }
  })
  const run1 = await open({ world: world1 })
  const card1 = 'global:universal:pdf-toolkit'
  await run1.view.press(buttonInCard(run1.view, 'Convert / Sync', card1)!)
  assert.equal(run1.view.valueOf({ label: 'Target scope' }), 'global')
  await run1.view.select({ label: 'Conflict policy' }, 'skip')

  const alignBtn1 = buttonInCard(run1.view, 'Align differing copies', card1)
  assert.ok(alignBtn1)
  await run1.view.press(alignBtn1!)

  assert.equal(run1.view.valueOf({ label: 'Target scope' }), 'project')
  assert.equal(run1.view.valueOf({ label: 'Conflict policy' }), 'overwrite')
  assert.equal(agentBox(run1.view, 'claude')!.props.checked, true)
  assert.equal(agentBox(run1.view, 'universal')!.props.checked, false)
  assert.equal(agentBox(run1.view, 'codex')!.props.checked, false)
  assertClean(run1.view)
  await run1.view.unmount()

  // Case 2: Differing copy exists ONLY in global, while panel is currently on project.
  const world2 = createWorld({
    state: {
      ...defaultState(),
      skills: [
        ...defaultState().skills,
        copyFor('pdf-toolkit', 'codex', 'Codex', '-global-diff')
      ]
    }
  })
  const run2 = await open({ world: world2 })
  await run2.view.press(buttonInCard(run2.view, 'Convert / Sync', card1)!)
  await run2.view.select({ label: 'Target scope' }, 'project')
  await run2.view.select({ label: 'Conflict policy' }, 'rename')

  const alignBtn2 = buttonInCard(run2.view, 'Align differing copies', card1)
  assert.ok(alignBtn2)
  await run2.view.press(alignBtn2!)

  assert.equal(run2.view.valueOf({ label: 'Target scope' }), 'global')
  assert.equal(run2.view.valueOf({ label: 'Conflict policy' }), 'overwrite')
  assert.equal(agentBox(run2.view, 'codex')!.props.checked, true)
  assert.equal(agentBox(run2.view, 'claude')!.props.checked, false)
  assertClean(run2.view)
  await run2.view.unmount()
})
