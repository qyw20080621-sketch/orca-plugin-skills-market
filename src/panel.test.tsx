import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel.tsx'
import type { SkillsState } from './protocol.ts'

function makeState(skillCount: number): SkillsState {
  return {
    workspace: {
      status: 'ready',
      workspaceId: 'ws-1',
      displayName: 'demo-repo',
      branch: 'main',
      path: 'C:/demo-repo',
      hostId: 'local',
      reason: null
    },
    agents: [],
    skills: Array.from({ length: skillCount }, (_, i) => ({
      scope: 'global',
      agentId: 'universal',
      agentLabel: 'Shared (.agents)',
      folder: `skill-${i}`,
      name: `skill-${i}`,
      description: 'Test skill',
      rootPath: 'C:/home/.agents/skills',
      skillPath: `C:/home/.agents/skills/skill-${i}`,
      origin: 'managed',
      readOnly: false,
      source: 'acme/skills',
      sourceKind: 'github',
      sourceSkillId: `skill-${i}`,
      contentHash: 'abc',
      installedAt: null,
      updatedAt: null,
      filesCount: 1,
      totalBytes: 20,
      frontmatter: {},
      tags: []
    })),
    backups: [],
    settings: {
      defaultScope: 'global',
      defaultAgents: ['universal'],
      defaultConflictPolicy: 'overwrite',
      maxBackups: 20
    }
  }
}

test('renders skills count, workspace status, and refreshes on event', async () => {
  let count = 2
  const host = mockHost({
    requests: {
      'skills.getState': () => makeState(count),
      'skills.refresh': () => makeState(count)
    }
  })

  const view = await mount(panel, { host })
  assert.equal(view.find({ role: 'status' })?.text, '2 skills')
  assert.ok(view.find({ text: /Workspace: ready \(demo-repo\)/ }))

  count = 5
  await view.press({ text: 'Refresh' })
  assert.equal(view.find({ role: 'status' })?.text, '5 skills')

  count = 7
  await view.post('skills.changed', { reason: 'install' })
  assert.equal(view.find({ role: 'status' })?.text, '7 skills')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
