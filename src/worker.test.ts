import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, beforeEach, test } from 'orca/testing'
import { mockHost, mountWorker } from 'orca/testing'
import * as main from './worker.ts'

let tmpRoot: string
let homeDir: string
let workspaceDir: string
let stageDir: string

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'skills-worker-'))
  homeDir = path.join(tmpRoot, 'home')
  workspaceDir = path.join(tmpRoot, 'ws')
  stageDir = path.join(tmpRoot, 'stage')
  await fs.mkdir(homeDir, { recursive: true })
  await fs.mkdir(workspaceDir, { recursive: true })
})

afterEach(async () => {
  main.setWorkerTestDeps(null)
  await fs.rm(tmpRoot, { recursive: true, force: true })
})

test('worker handles full RPC contract and workspace.changed without capability refusals', async () => {
  main.setWorkerTestDeps({
    homeDir,
    env: {},
    stageParentDir: stageDir,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      async json() {
        return {
          skills: [
            {
              id: 'acme/skills/hello-skill',
              source: 'acme/skills',
              skillId: 'hello-skill',
              name: 'hello-skill',
              installs: 42
            }
          ]
        }
      },
      async arrayBuffer() {
        return new ArrayBuffer(0)
      }
    }),
    execGit: async (args) => {
      const repoDir = args[5]
      await fs.mkdir(path.join(repoDir, 'hello-skill'), { recursive: true })
      await fs.writeFile(
        path.join(repoDir, 'hello-skill', 'SKILL.md'),
        '---\nname: hello-skill\ndescription: Worker test skill\n---\n# Hello\n',
        'utf8'
      )
      return { stdout: '', stderr: '' }
    }
  })

  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-local',
        branch: 'main',
        displayName: 'ws',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-local',
            kind: 'worktree',
            name: 'ws',
            path: workspaceDir,
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      }
    }
  })

  const worker = await mountWorker(main, { host })

  try {
    const initial = await worker.request('skills.getState')
    assert.equal(initial.workspace.status, 'ready')
    assert.equal(initial.skills.length, 0)

    const preview = await worker.request('skills.previewSource', { input: 'acme/skills' })
    assert.equal(preview.skills.length, 1)

    const plan = await worker.request('skills.planInstall', {
      previewId: preview.previewId,
      selectedSkills: ['hello-skill'],
      targets: [{ scope: 'global', agentId: 'universal' }],
      conflictPolicy: 'overwrite'
    })
    assert.equal(plan.plans[0]?.action, 'install')

    const installed = await worker.request('skills.install', {
      previewId: preview.previewId,
      selectedSkills: ['hello-skill'],
      targets: [{ scope: 'global', agentId: 'universal' }],
      conflictPolicy: 'overwrite'
    })
    assert.equal(installed.results[0]?.status, 'installed')
    assert.equal(installed.state.skills.length, 1)

    const search = await worker.request('skills.search', { query: 'hello' })
    assert.equal(search.skills[0]?.installed, true)

    const content = await worker.request('skills.readContent', {
      scope: 'global',
      agentId: 'universal',
      folder: 'hello-skill'
    })
    assert.equal(content.name, 'hello-skill')

    // Rejects non-boolean removeSource / forceRemoveSource over RPC
    await assert.rejects(
      () =>
        worker.request('skills.sync', {
          from: { scope: 'global', agentId: 'universal', folder: 'hello-skill' },
          targets: [{ scope: 'global', agentId: 'codex' }],
          conflictPolicy: 'overwrite',
          removeSource: 'true' as unknown as boolean
        }),
      (err: unknown) => (err as { code?: string }).code === 'invalid_params'
    )
    await assert.rejects(
      () =>
        worker.request('skills.sync', {
          from: { scope: 'global', agentId: 'universal', folder: 'hello-skill' },
          targets: [{ scope: 'global', agentId: 'codex' }],
          conflictPolicy: 'overwrite',
          removeSource: true,
          forceRemoveSource: 1 as unknown as boolean
        }),
      (err: unknown) => (err as { code?: string }).code === 'invalid_params'
    )

    // Sync with removeSource: true moves skill to global:codex and creates 'move' backup
    const moved = await worker.request('skills.sync', {
      from: { scope: 'global', agentId: 'universal', folder: 'hello-skill' },
      targets: [{ scope: 'global', agentId: 'codex' }],
      conflictPolicy: 'overwrite',
      removeSource: true
    })
    assert.deepEqual(JSON.parse(JSON.stringify(moved)), moved)
    assert.equal(moved.results[0]?.status, 'installed')
    assert.equal(moved.sourceRemoved, true)
    assert.ok(moved.sourceBackupId)
    assert.equal(
      moved.state.skills.some((s) => s.scope === 'global' && s.agentId === 'codex' && s.folder === 'hello-skill'),
      true
    )
    assert.equal(
      moved.state.skills.some((s) => s.scope === 'global' && s.agentId === 'universal' && s.folder === 'hello-skill'),
      false
    )
    await worker.request('skills.deleteBackup', { backupId: moved.sourceBackupId! })

    const saved = await worker.request('skills.saveSettings', { defaultScope: 'project' })
    assert.equal(saved.settings.defaultScope, 'project')

    const removed = await worker.request('skills.uninstall', {
      scope: 'global',
      agentId: 'codex',
      folder: 'hello-skill'
    })
    assert.equal(removed.removed, true)

    const backups = await worker.request('skills.listBackups')
    assert.equal(backups.backups.length, 1)

    const restored = await worker.request('skills.restoreBackup', { backupId: removed.backupId })
    assert.equal(restored.restored, true)

    const deleted = await worker.request('skills.deleteBackup', { backupId: removed.backupId })
    assert.equal(deleted.deleted, true)

    await worker.emit('workspace.changed', { context: null })

    assert.deepEqual(
      worker.posts.map((p) => (p.payload as { reason?: string }).reason),
      ['install', 'move', 'settings', 'uninstall', 'restore', 'workspace']
    )
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})
