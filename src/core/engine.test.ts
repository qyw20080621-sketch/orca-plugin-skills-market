import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { DataChange, Disposable, JsonValue, StorageApi } from 'orca'
import { afterEach, assert, beforeEach, describe, test } from 'orca/testing'
import type { FocusedWorkspaceContext, WorkspaceRow } from './agents.ts'
import { SkillsEngine } from './engine.ts'
import { parseSkillMarkdown } from './frontmatter.ts'
import { hashSkillDirectory, isWithinRoot, validateFolderName, validateRelativeFilePath } from './fs-safe.ts'
import { classifySourceInput, type FetchLike } from './sources.ts'

function createMemoryStorage(initial?: Record<string, JsonValue>): StorageApi {
  const map = new Map<string, JsonValue>(Object.entries(initial ?? {}))
  const listeners = new Set<(change: DataChange) => void>()

  const notify = (key: string) => {
    for (const l of listeners) l({ key })
  }

  return {
    async get(key) {
      return map.has(key) ? structuredClone(map.get(key)!) : null
    },
    async set(key, value) {
      map.set(key, structuredClone(value))
      notify(key)
    },
    async delete(key) {
      map.delete(key)
      notify(key)
    },
    async keys() {
      return Array.from(map.keys())
    },
    onDidChange(listener): Disposable {
      listeners.add(listener)
      return { dispose: () => listeners.delete(listener) }
    }
  }
}

async function writeSkillDir(
  dir: string,
  skillMd: string,
  extraFiles?: Record<string, string | Buffer>
): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'SKILL.md'), skillMd, 'utf8')
  if (extraFiles) {
    for (const [rel, content] of Object.entries(extraFiles)) {
      const target = path.join(dir, ...rel.split('/'))
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, content)
    }
  }
}

describe('frontmatter & fs-safe', () => {
  test('parses valid YAML frontmatter, handles BOM and malformed YAML gracefully', () => {
    const parsed = parseSkillMarkdown(
      '\uFEFF---\nname: my-skill\ndescription: Does cool things\nmetadata:\n  version: 2\n---\n# Hello\nBody text\n'
    )
    assert.equal(parsed.name, 'my-skill')
    assert.equal(parsed.description, 'Does cool things')
    assert.deepEqual(parsed.frontmatter.metadata, { version: 2 })
    assert.match(parsed.body, /# Hello/)

    const malformed = parseSkillMarkdown('---\nname: [unclosed\n---\nFallback body')
    assert.equal(malformed.name, null)
    assert.equal(malformed.description, '')
    assert.deepEqual(malformed.frontmatter, {})

    const noFm = parseSkillMarkdown('# Plain markdown skill')
    assert.equal(noFm.name, null)
    assert.equal(noFm.body, '# Plain markdown skill')
  })

  test('validateFolderName rejects traversal, separators, system, and prototype keys', () => {
    const badNames = [
      '',
      '.',
      '..',
      '.system',
      '../evil',
      'a/b',
      'a\\b',
      'c:foo',
      'bad\0name',
      'bad\nname',
      '__proto__',
      'constructor',
      'prototype',
      'CON',
      'trail.',
      ' lead'
    ]
    for (const bad of badNames) {
      assert.throws(() => validateFolderName(bad))
    }
    assert.equal(validateFolderName('valid-skill_1.0'), 'valid-skill_1.0')
  })

  test('hashSkillDirectory ignores .git and rejects escaping symlinks', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'skills-hash-'))
    try {
      const skillA = path.join(tmp, 'skill-a')
      await writeSkillDir(skillA, '---\nname: a\n---\nhello', {
        'scripts/run.sh': 'echo hi\n',
        '.git/HEAD': 'ref: refs/heads/main\n'
      })
      const h1 = await hashSkillDirectory(skillA)
      assert.equal(h1.filesCount, 2)

      // Changing .git should not change content hash
      await fs.writeFile(path.join(skillA, '.git', 'HEAD'), 'ref: refs/heads/dev\n')
      const h2 = await hashSkillDirectory(skillA)
      assert.equal(h1.hash, h2.hash)

      // Symlink escaping skill root should be rejected (if platform permits symlinks)
      const outside = path.join(tmp, 'secret.txt')
      await fs.writeFile(outside, 'secret')
      try {
        await fs.symlink(outside, path.join(skillA, 'leak.txt'))
        await assert.rejects(() => hashSkillDirectory(skillA), /escapes skill root/i)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        // Windows without Developer Mode may forbid creating symlinks with EPERM
        if (code !== 'EPERM' && code !== 'EACCES') {
          throw err
        }
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })
})

describe('SkillsEngine isolated lifecycle', () => {
  let tmpRoot: string
  let homeDir: string
  let workspaceDir: string
  let stageDir: string
  let codexHome: string
  let claudeDir: string
  let xdgConfig: string
  let storage: StorageApi
  let workspaceCtx: FocusedWorkspaceContext | null
  let workspaceRows: WorkspaceRow[]
  let changes: string[]
  let engine: SkillsEngine

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'skills-engine-'))
    homeDir = path.join(tmpRoot, 'home')
    workspaceDir = path.join(tmpRoot, 'project-alpha')
    stageDir = path.join(tmpRoot, 'stage')
    codexHome = path.join(tmpRoot, 'custom-codex')
    claudeDir = path.join(tmpRoot, 'custom-claude')
    xdgConfig = path.join(tmpRoot, 'custom-xdg')

    await fs.mkdir(homeDir, { recursive: true })
    await fs.mkdir(workspaceDir, { recursive: true })

    storage = createMemoryStorage()
    workspaceCtx = {
      workspaceId: 'ws-1',
      branch: 'main',
      displayName: 'project-alpha'
    }
    workspaceRows = [
      {
        id: 'ws-1',
        kind: 'worktree',
        name: 'project-alpha',
        path: workspaceDir,
        branch: 'main',
        hostId: 'local'
      }
    ]
    changes = []

    engine = new SkillsEngine({
      storage,
      getWorkspaceContext: async () => workspaceCtx,
      listWorkspaces: async () => workspaceRows,
      onChange: (reason) => changes.push(reason),
      homeDir,
      env: {
        CODEX_HOME: codexHome,
        CLAUDE_CONFIG_DIR: claudeDir,
        XDG_CONFIG_HOME: xdgConfig
      },
      stageParentDir: stageDir
    })
  })

  afterEach(async () => {
    await engine.dispose()
    await fs.rm(tmpRoot, { recursive: true, force: true })
  })

  test('scans global + project scopes, respects env overrides, and protects system skills', async () => {
    await writeSkillDir(
      path.join(homeDir, '.agents', 'skills', 'global-one'),
      '---\nname: global-one\ndescription: Shared global\n---\nbody'
    )
    await writeSkillDir(
      path.join(codexHome, 'skills', '.system', 'skill-creator'),
      '---\nname: skill-creator\ndescription: Builtin codex\n---\nsystem'
    )
    await writeSkillDir(
      path.join(homeDir, '.cursor', 'skills-cursor', 'cursor-help'),
      '---\nname: cursor-help\ndescription: Builtin cursor\n---\nsystem'
    )
    await writeSkillDir(
      path.join(homeDir, '.gemini', 'antigravity', 'skills', 'legacy-ag'),
      '---\nname: legacy-ag\ndescription: Legacy antigravity\n---\nlegacy'
    )
    await writeSkillDir(
      path.join(homeDir, '.gemini', 'antigravity', 'skills', 'legacy-ag'),
      '---\nname: legacy-ag\ndescription: Legacy antigravity\n---\nold'
    )
    await fs.writeFile(path.join(workspaceDir, 'AGENTS.md'), '# Agents\n', 'utf8')
    await writeSkillDir(
      path.join(workspaceDir, 'skills', 'repo-bot'),
      '---\nname: repo-bot\ndescription: Project bot skill\n---\nbot'
    )
    await writeSkillDir(
      path.join(workspaceDir, '.claude', 'skills', 'proj-claude'),
      '---\nname: proj-claude\ndescription: Project claude skill\n---\nclaude'
    )

    const state = await engine.getState()
    assert.equal(state.workspace.status, 'ready')

    const findSkill = (scope: 'global' | 'project', agentId: string, folder: string) =>
      state.skills.find((s) => s.scope === scope && s.agentId === agentId && s.folder === folder)

    assert.equal(findSkill('global', 'universal', 'global-one')?.origin, 'external')
    const codexSys = findSkill('global', 'codex', 'skill-creator')
    assert.equal(codexSys?.origin, 'system')
    assert.equal(codexSys?.readOnly, true)

    const cursorSys = findSkill('global', 'cursor', 'cursor-help')
    assert.equal(cursorSys?.origin, 'system')
    assert.equal(cursorSys?.readOnly, true)

    const legacyAg = findSkill('global', 'antigravity', 'legacy-ag')
    assert.equal(legacyAg?.readOnly, true)

    const botSkill = findSkill('project', 'project', 'repo-bot')
    assert.ok(botSkill?.tags.includes('bot-skills'))
    assert.ok(findSkill('project', 'claude', 'proj-claude'))

    // System skills cannot be uninstalled or updated
    await assert.rejects(
      () => engine.uninstall({ scope: 'global', agentId: 'codex', folder: 'skill-creator' }),
      (err: unknown) => (err as { code?: string }).code === 'not_permitted'
    )
    await assert.rejects(
      () => engine.update({ scope: 'global', agentId: 'cursor', folder: 'cursor-help' }),
      (err: unknown) => (err as { code?: string }).code === 'not_permitted'
    )
  })

  test('home, remote, and wsl workspaces disable project scope while keeping global scope working', async () => {
    await writeSkillDir(
      path.join(homeDir, '.agents', 'skills', 'home-global'),
      '---\nname: home-global\ndescription: Always visible\n---\nhi'
    )
    await writeSkillDir(
      path.join(workspaceDir, '.agents', 'skills', 'proj-only'),
      '---\nname: proj-only\ndescription: Should hide when not ready\n---\nhi'
    )

    // Home workspace
    workspaceRows = [
      { id: 'ws-1', kind: 'folder', name: 'Home', path: homeDir, branch: null, hostId: 'local' }
    ]
    let state = await engine.getState()
    assert.equal(state.workspace.status, 'home')
    assert.equal(state.skills.some((s) => s.scope === 'global' && s.folder === 'home-global'), true)
    assert.equal(state.skills.some((s) => s.scope === 'project'), false)

    // Can still install globally when workspace is home!
    const localSrc = path.join(tmpRoot, 'src-global-skill')
    await writeSkillDir(localSrc, '---\nname: new-global\ndescription: Global install\n---\nv1')
    const preview = await engine.previewSource({ input: localSrc })
    const res = await engine.install({
      previewId: preview.previewId,
      selectedSkills: ['src-global-skill'],
      targets: [{ scope: 'global', agentId: 'universal', folderName: 'new-global' }],
      conflictPolicy: 'overwrite'
    })
    assert.equal(res.results[0]?.status, 'installed')
    assert.equal(res.state.skills.some((s) => s.scope === 'global' && s.folder === 'new-global'), true)

    // Remote workspace
    workspaceRows = [
      { id: 'ws-1', kind: 'folder', name: 'Remote', path: '/srv/app', branch: 'main', hostId: 'ssh:box' }
    ]
    state = await engine.getState()
    assert.equal(state.workspace.status, 'remote')
    assert.equal(state.skills.some((s) => s.scope === 'project'), false)

    // WSL workspace
    workspaceRows = [
      {
        id: 'ws-1',
        kind: 'folder',
        name: 'WSL',
        path: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app',
        branch: 'main',
        hostId: 'local'
      }
    ]
    state = await engine.getState()
    assert.equal(state.workspace.status, 'wsl')
    assert.equal(state.skills.some((s) => s.scope === 'project'), false)
  })

  test('skills.sh search sorts by installs desc and flags installed skills', async () => {
    await writeSkillDir(
      path.join(homeDir, '.agents', 'skills', 'react-best'),
      '---\nname: react-best\ndescription: Installed copy\n---\nv1'
    )

    const fetchFn: FetchLike = async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      async json() {
        return {
          skills: [
            { id: 'a/b/low', source: 'a/b', skillId: 'low', name: 'low', installs: 10 },
            {
              id: 'vercel-labs/agent-skills/react-best',
              source: 'vercel-labs/agent-skills',
              skillId: 'react-best',
              name: 'react-best',
              installs: 5000
            },
            { id: 'c/d/mid', source: 'c/d', skillId: 'mid', name: 'mid', installs: 250 }
          ]
        }
      },
      async arrayBuffer() {
        return new ArrayBuffer(0)
      }
    })

    const customEngine = new SkillsEngine({
      storage,
      getWorkspaceContext: async () => workspaceCtx,
      listWorkspaces: async () => workspaceRows,
      homeDir,
      env: { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir, XDG_CONFIG_HOME: xdgConfig },
      stageParentDir: stageDir,
      fetchFn
    })

    try {
      const result = await customEngine.search({ query: 'react' })
      assert.deepEqual(
        result.skills.map((s) => s.skillId),
        ['react-best', 'mid', 'low']
      )
      assert.equal(result.skills[0]?.installed, true)
      assert.deepEqual(result.skills[0]?.installedScopes, ['global'])
      assert.equal(result.skills[1]?.installed, false)
    } finally {
      await customEngine.dispose()
    }
  })

  test('resolves well-known domain index.json and blocks path traversal in files list', async () => {
    const mockFetch: FetchLike = async (url) => {
      if (url === 'https://open.feishu.cn/.well-known/skills/index.json') {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          async json() {
            return {
              skills: [
                {
                  name: 'feishu-doc',
                  description: 'Feishu docs skill',
                  files: ['SKILL.md', 'references/guide.md']
                }
              ]
            }
          },
          async arrayBuffer() {
            return new ArrayBuffer(0)
          }
        }
      }
      if (url === 'https://open.feishu.cn/.well-known/skills/feishu-doc/SKILL.md') {
        const buf = Buffer.from('---\nname: feishu-doc\ndescription: Feishu docs\n---\n# Feishu')
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          async json() {
            return {}
          },
          async arrayBuffer() {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
          }
        }
      }
      if (url === 'https://open.feishu.cn/.well-known/skills/feishu-doc/references/guide.md') {
        const buf = Buffer.from('# Guide')
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          async json() {
            return {}
          },
          async arrayBuffer() {
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
          }
        }
      }
      if (url === 'https://evil.example/.well-known/skills/index.json') {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          async json() {
            return {
              skills: [{ name: 'bad-skill', files: ['../../etc/passwd'] }]
            }
          },
          async arrayBuffer() {
            return new ArrayBuffer(0)
          }
        }
      }
      return {
        ok: false,
        status: 404,
        statusText: 'Not Found',
        async json() {
          return {}
        },
        async arrayBuffer() {
          return new ArrayBuffer(0)
        }
      }
    }

    const wkEngine = new SkillsEngine({
      storage,
      getWorkspaceContext: async () => workspaceCtx,
      listWorkspaces: async () => workspaceRows,
      homeDir,
      env: { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir, XDG_CONFIG_HOME: xdgConfig },
      stageParentDir: stageDir,
      fetchFn: mockFetch
    })

    try {
      const preview = await wkEngine.previewSource({ input: 'open.feishu.cn' })
      assert.equal(preview.sourceKind, 'well-known')
      assert.equal(preview.skills.length, 1)
      assert.equal(preview.skills[0]?.filesCount, 2)

      await assert.rejects(
        () => wkEngine.previewSource({ input: 'evil.example' }),
        (err: unknown) => (err as { code?: string }).code === 'invalid_params'
      )
    } finally {
      await wkEngine.dispose()
    }
  })

  test('git owner/repo preview + conflict policies (skip/rename/overwrite) + sync + readContent', async () => {
    const gitEngine = new SkillsEngine({
      storage,
      getWorkspaceContext: async () => workspaceCtx,
      listWorkspaces: async () => workspaceRows,
      onChange: (r) => changes.push(r),
      homeDir,
      env: { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir, XDG_CONFIG_HOME: xdgConfig },
      stageParentDir: stageDir,
      execGit: async (args, opts) => {
        assert.equal(opts.env.GIT_TERMINAL_PROMPT, '0')
        assert.equal(args[0], 'clone')
        assert.equal(args[1], '--depth')
        assert.equal(args[2], '1')
        assert.equal(args[3], '--')
        assert.equal(args[4], 'https://github.com/acme/agent-skills.git')
        const destRepo = args[5]
        await writeSkillDir(
          path.join(destRepo, 'skills', 'code-review'),
          '---\nname: code-review\ndescription: Upstream review\n---\n# Review v1',
          { 'assets/logo.bin': Buffer.from([0, 1, 2, 3, 255]) }
        )
        return { stdout: '', stderr: '' }
      }
    })

    try {
      const preview = await gitEngine.previewSource({ input: 'acme/agent-skills' })
      assert.equal(preview.sourceKind, 'github')
      assert.equal(preview.resolvedSource, 'acme/agent-skills')
      assert.equal(preview.skills[0]?.skillId, 'code-review')

      // Install fresh
      const firstInstall = await gitEngine.install({
        previewId: preview.previewId,
        selectedSkills: ['code-review'],
        targets: [{ scope: 'global', agentId: 'universal' }],
        conflictPolicy: 'overwrite'
      })
      assert.equal(firstInstall.results[0]?.status, 'installed')
      assert.equal(changes.includes('install'), true)

      // Plan skip / rename / overwrite
      const planSkip = await gitEngine.planInstall({
        previewId: preview.previewId,
        selectedSkills: ['code-review'],
        targets: [{ scope: 'global', agentId: 'universal' }],
        conflictPolicy: 'skip'
      })
      assert.equal(planSkip.plans[0]?.action, 'skip')

      const planRename = await gitEngine.planInstall({
        previewId: preview.previewId,
        selectedSkills: ['code-review'],
        targets: [{ scope: 'global', agentId: 'universal' }],
        conflictPolicy: 'rename'
      })
      assert.equal(planRename.plans[0]?.action, 'rename')
      assert.equal(planRename.plans[0]?.resolvedFolder, 'code-review-2')

      const renamedInstall = await gitEngine.install({
        previewId: preview.previewId,
        selectedSkills: ['code-review'],
        targets: [{ scope: 'global', agentId: 'universal' }],
        conflictPolicy: 'rename'
      })
      assert.equal(renamedInstall.results[0]?.status, 'renamed')
      assert.equal(renamedInstall.results[0]?.folder, 'code-review-2')

      // readContent works strictly on validated skill
      const content = await gitEngine.readContent({
        scope: 'global',
        agentId: 'universal',
        folder: 'code-review'
      })
      assert.equal(content.name, 'code-review')
      assert.equal(content.files.length, 2)

      // Sync to project claude + global codex
      const syncRes = await gitEngine.sync({
        from: { scope: 'global', agentId: 'universal', folder: 'code-review' },
        targets: [
          { scope: 'global', agentId: 'universal' }, // self -> skipped
          { scope: 'project', agentId: 'claude' },
          { scope: 'global', agentId: 'codex' }
        ],
        conflictPolicy: 'overwrite'
      })
      assert.equal(syncRes.results[0]?.status, 'skipped')
      assert.equal(syncRes.results[1]?.status, 'installed')
      assert.equal(syncRes.results[2]?.status, 'installed')
    } finally {
      await gitEngine.dispose()
    }
  })

  test('drift detection, force uninstall, update, and byte-exact snapshot backup/restore', async () => {
    let upstreamVersion = 1
    const binaryBytes = crypto.randomBytes(64)

    const customEngine = new SkillsEngine({
      storage,
      getWorkspaceContext: async () => workspaceCtx,
      listWorkspaces: async () => workspaceRows,
      onChange: (r) => changes.push(r),
      homeDir,
      env: { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir, XDG_CONFIG_HOME: xdgConfig },
      stageParentDir: stageDir,
      execGit: async (args) => {
        const destRepo = args[5]
        await writeSkillDir(
          path.join(destRepo, 'my-tool'),
          `---\nname: my-tool\ndescription: v${upstreamVersion}\n---\n# Version ${upstreamVersion}`,
          { 'bin/data.bin': binaryBytes }
        )
        return { stdout: '', stderr: '' }
      }
    })

    try {
      const preview = await customEngine.previewSource({ input: 'org/my-tool' })
      await customEngine.install({
        previewId: preview.previewId,
        selectedSkills: ['my-tool'],
        targets: [{ scope: 'project', agentId: 'claude' }],
        conflictPolicy: 'overwrite'
      })

      const installedPath = path.join(workspaceDir, '.claude', 'skills', 'my-tool')
      // Local edit causes drift ('modified')
      await fs.writeFile(path.join(installedPath, 'SKILL.md'), '---\nname: my-tool\n---\nLOCAL EDIT')

      const stateModified = await customEngine.getState()
      const modSkill = stateModified.skills.find(
        (s) => s.scope === 'project' && s.agentId === 'claude' && s.folder === 'my-tool'
      )
      assert.equal(modSkill?.origin, 'modified')

      // Uninstall without force rejects with conflict
      await assert.rejects(
        () => customEngine.uninstall({ scope: 'project', agentId: 'claude', folder: 'my-tool' }),
        (err: unknown) => (err as { code?: string }).code === 'conflict'
      )

      // Update without force rejects with conflict
      await assert.rejects(
        () => customEngine.update({ scope: 'project', agentId: 'claude', folder: 'my-tool' }),
        (err: unknown) => (err as { code?: string }).code === 'conflict'
      )

      // Update with force creates backup and pulls v2
      upstreamVersion = 2
      const updRes = await customEngine.update({
        scope: 'project',
        agentId: 'claude',
        folder: 'my-tool',
        force: true
      })
      assert.equal(updRes.updated, true)
      assert.equal(updRes.changed, true)
      assert.ok(updRes.backupId)

      // Updating again when unchanged returns changed: false
      const updSame = await customEngine.update({
        scope: 'project',
        agentId: 'claude',
        folder: 'my-tool'
      })
      assert.equal(updSame.updated, false)
      assert.equal(updSame.changed, false)

      // Uninstall with force creates snapshot and removes directory
      const uninstRes = await customEngine.uninstall({
        scope: 'project',
        agentId: 'claude',
        folder: 'my-tool',
        force: true
      })
      assert.equal(uninstRes.removed, true)
      assert.equal(uninstRes.state.skills.some((s) => s.folder === 'my-tool'), false)

      // Restore the uninstall backup byte-for-byte
      const restoreRes = await customEngine.restoreBackup({ backupId: uninstRes.backupId })
      assert.equal(restoreRes.restored, true)
      const restoredBin = await fs.readFile(path.join(installedPath, 'bin', 'data.bin'))
      assert.equal(Buffer.compare(restoredBin, binaryBytes), 0)
      const restoredMd = await fs.readFile(path.join(installedPath, 'SKILL.md'), 'utf8')
      assert.match(restoredMd, /# Version 2/)

      // Delete backup removes it from listing
      const backupsBefore = (await customEngine.listBackups()).backups
      assert.ok(backupsBefore.length >= 2)
      const delRes = await customEngine.deleteBackup({ backupId: uninstRes.backupId })
      assert.equal(delRes.deleted, true)
      assert.equal(delRes.backups.some((b) => b.id === uninstRes.backupId), false)
    } finally {
      await customEngine.dispose()
    }
  })

  test('local folder import supports tilde expansion and blocks self-overlap', async () => {
    const tildeSkill = path.join(homeDir, 'custom-skills', 'local-pack')
    await writeSkillDir(tildeSkill, '---\nname: local-pack\ndescription: Local\n---\nlocal')

    const preview = await engine.previewSource({ input: '~/custom-skills/local-pack' })
    assert.equal(preview.sourceKind, 'local')
    assert.equal(preview.skills[0]?.skillId, 'local-pack')

    // Local skill installed directly into ~/.agents/skills/self-skill cannot overwrite itself
    const selfSkill = path.join(homeDir, '.agents', 'skills', 'self-skill')
    await writeSkillDir(selfSkill, '---\nname: self-skill\n---\nself')
    const selfPreview = await engine.previewSource({ input: selfSkill })
    const selfInstall = await engine.install({
      previewId: selfPreview.previewId,
      selectedSkills: ['self-skill'],
      targets: [{ scope: 'global', agentId: 'universal' }],
      conflictPolicy: 'overwrite'
    })
    assert.equal(selfInstall.results[0]?.status, 'blocked')
  })

  test('blocks git/SSH option injection, unsafe schemes, private well-known hosts, and cleans up temp clone dir', async () => {
    const unsafeInputs = [
      '--upload-pack=evil',
      'git@-oProxyCommand=calc:org/repo.git',
      'ssh://-oProxyCommand=calc/org/repo.git',
      'ssh://-user@github.com/org/repo.git',
      'ext::sh -c evil',
      'fd::3',
      'file:///tmp/repo',
      'http://github.com/org/repo.git',
      'git://github.com/org/repo.git',
      '-owner/repo',
      'owner/-repo',
      'owner/.git',
      '__proto__/repo',
      'https://user:pass@github.com/org/repo.git',
      'https://localhost/',
      'https://127.0.0.1/.well-known/skills/index.json',
      'http://open.feishu.cn/.well-known/skills/index.json',
      'bad..domain.example'
    ]
    for (const bad of unsafeInputs) {
      assert.throws(
        () => classifySourceInput(bad),
        (err: unknown) => (err as { code?: string }).code === 'invalid_params'
      )
    }

    assert.equal(classifySourceInput('git@github.com:acme/skills.git').kind, 'git')
    assert.equal(classifySourceInput('ssh://git@github.com/acme/skills.git').kind, 'git')
    assert.equal(classifySourceInput('https://github.com/acme/skills.git').kind, 'git')

    // Verify temp clone repo dir is removed immediately after staging & GIT_ALLOW_PROTOCOL is set
    let clonedRepoDir = ''
    const gitEngine = new SkillsEngine({
      storage,
      getWorkspaceContext: async () => workspaceCtx,
      listWorkspaces: async () => workspaceRows,
      homeDir,
      env: { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir, XDG_CONFIG_HOME: xdgConfig },
      stageParentDir: stageDir,
      execGit: async (args, opts) => {
        assert.equal(opts.env.GIT_TERMINAL_PROMPT, '0')
        assert.equal(opts.env.GIT_ALLOW_PROTOCOL, 'https:ssh')
        clonedRepoDir = args[5]
        await writeSkillDir(
          path.join(clonedRepoDir, 'demo-skill'),
          '---\nname: demo-skill\ndescription: Demo\n---\n# Demo'
        )
        return { stdout: '', stderr: '' }
      }
    })
    try {
      const preview = await gitEngine.previewSource({ input: 'acme/demo' })
      assert.equal(preview.skills.length, 1)
      await assert.rejects(() => fs.stat(clonedRepoDir))
    } finally {
      await gitEngine.dispose()
    }
  })

  test('protects Codex .system and Cursor skills-cursor against install/sync overwrite and allows rename', async () => {
    await writeSkillDir(
      path.join(codexHome, 'skills', '.system', 'skill-creator'),
      '---\nname: skill-creator\ndescription: System codex skill\n---\nsystem'
    )
    await writeSkillDir(
      path.join(homeDir, '.cursor', 'skills-cursor', 'cursor-help'),
      '---\nname: cursor-help\ndescription: System cursor skill\n---\nsystem'
    )

    const srcDir = path.join(tmpRoot, 'incoming')
    await writeSkillDir(
      path.join(srcDir, 'skill-creator'),
      '---\nname: skill-creator\ndescription: Attempt overwrite\n---\nnew'
    )
    await writeSkillDir(
      path.join(srcDir, 'cursor-help'),
      '---\nname: cursor-help\ndescription: Attempt overwrite\n---\nnew'
    )

    const preview = await engine.previewSource({ input: srcDir })
    const overwritePlan = await engine.planInstall({
      previewId: preview.previewId,
      selectedSkills: ['skill-creator'],
      targets: [{ scope: 'global', agentId: 'codex' }],
      conflictPolicy: 'overwrite'
    })
    assert.equal(overwritePlan.plans[0]?.action, 'blocked')

    const cursorOverwrite = await engine.install({
      previewId: preview.previewId,
      selectedSkills: ['cursor-help'],
      targets: [{ scope: 'global', agentId: 'cursor' }],
      conflictPolicy: 'overwrite'
    })
    assert.equal(cursorOverwrite.results[0]?.status, 'blocked')

    // Rename policy preserves system skill and installs alongside under -2 suffix
    const codexRename = await engine.install({
      previewId: preview.previewId,
      selectedSkills: ['skill-creator'],
      targets: [{ scope: 'global', agentId: 'codex' }],
      conflictPolicy: 'rename'
    })
    assert.equal(codexRename.results[0]?.status, 'renamed')
    assert.equal(codexRename.results[0]?.folder, 'skill-creator-2')
  })

  test('blocks prototype keys, invalid conflictPolicy, illegal Windows file segments, and intra-batch collisions', async () => {
    assert.throws(() => validateFolderName('bad*name'))
    assert.throws(() => validateRelativeFilePath('dir/CON.txt'))
    assert.throws(() => validateRelativeFilePath('dir/trail.'))
    assert.throws(() => validateRelativeFilePath('dir/bad?file.md'))
    assert.equal(isWithinRoot(tmpRoot, path.join(tmpRoot, '..allowed-file')), true)
    assert.equal(isWithinRoot(tmpRoot, path.join(tmpRoot, '..', 'outside')), false)

    await assert.rejects(
      () => engine.readContent({ scope: 'global', agentId: '__proto__', folder: 'x' }),
      (err: unknown) => (err as { code?: string }).code === 'invalid_params'
    )
    await assert.rejects(
      () => engine.previewSource({ input: 'acme/skills', skillId: 'constructor' }),
      (err: unknown) => (err as { code?: string }).code === 'invalid_params'
    )

    const saved = await engine.saveSettings({
      defaultAgents: ['__proto__', 'constructor', 'prototype', 'codex', 'codex']
    })
    assert.deepEqual(saved.settings.defaultAgents, ['codex'])

    const multiDir = path.join(tmpRoot, 'multi-src')
    await writeSkillDir(path.join(multiDir, 'skill-a'), '---\nname: skill-a\n---\na')
    await writeSkillDir(path.join(multiDir, 'skill-b'), '---\nname: skill-b\n---\nb')
    const preview = await engine.previewSource({ input: multiDir })

    await assert.rejects(
      () =>
        engine.planInstall({
          previewId: preview.previewId,
          selectedSkills: ['skill-a'],
          targets: [{ scope: 'global', agentId: 'universal' }],
          conflictPolicy: 'invalid-policy' as unknown as 'overwrite'
        }),
      (err: unknown) => (err as { code?: string }).code === 'invalid_params'
    )

    // Intra-batch collision when two skills target the exact same folderName
    const batchPlan = await engine.planInstall({
      previewId: preview.previewId,
      selectedSkills: ['skill-a', 'skill-b'],
      targets: [{ scope: 'global', agentId: 'universal', folderName: 'shared-dest' }],
      conflictPolicy: 'overwrite'
    })
    assert.equal(batchPlan.plans[0]?.action, 'install')
    assert.equal(batchPlan.plans[1]?.action, 'blocked')
  })

  test('chunks large backups safely across storage keys, restores byte-exact, cleans up chunks, and preserves IPC JSON cleanliness', async () => {
    // Create a 300 KiB binary payload (> 192 KiB chunk threshold)
    const largeBinary = crypto.randomBytes(300 * 1024)
    const skillPath = path.join(homeDir, '.agents', 'skills', 'big-skill')
    await writeSkillDir(skillPath, '---\nname: big-skill\ndescription: Large skill\n---\n# Big', {
      'assets/weights.bin': largeBinary
    })

    // Verify JSON round-trip cleanliness on getState & readContent (no undefined properties)
    const st = await engine.getState()
    assert.deepEqual(JSON.parse(JSON.stringify(st)), st)
    const content = await engine.readContent({
      scope: 'global',
      agentId: 'universal',
      folder: 'big-skill'
    })
    assert.deepEqual(JSON.parse(JSON.stringify(content)), content)

    // Uninstall creates a chunked backup
    const removed = await engine.uninstall({
      scope: 'global',
      agentId: 'universal',
      folder: 'big-skill'
    })
    const keysAfterBackup = await storage.keys()
    assert.ok(keysAfterBackup.some((k) => k.includes(`${removed.backupId}.chunk.0`)))

    // Restore verifies byte-for-byte equality
    const restored = await engine.restoreBackup({ backupId: removed.backupId })
    assert.equal(restored.restored, true)
    const restoredBytes = await fs.readFile(path.join(skillPath, 'assets', 'weights.bin'))
    assert.equal(Buffer.compare(restoredBytes, largeBinary), 0)

    // Delete backup removes manifest AND all chunk keys
    await engine.deleteBackup({ backupId: removed.backupId })
    const keysAfterDelete = await storage.keys()
    assert.equal(
      keysAfterDelete.some((k) => k.includes(removed.backupId)),
      false
    )

    // Synced external skill can be updated cleanly from its local sync origin
    await engine.sync({
      from: { scope: 'global', agentId: 'universal', folder: 'big-skill' },
      targets: [{ scope: 'global', agentId: 'codex' }],
      conflictPolicy: 'overwrite'
    })
    await fs.writeFile(
      path.join(skillPath, 'SKILL.md'),
      '---\nname: big-skill\ndescription: Updated\n---\n# Big v2',
      'utf8'
    )
    const syncUpdate = await engine.update({
      scope: 'global',
      agentId: 'codex',
      folder: 'big-skill'
    })
    assert.equal(syncUpdate.updated, true)
    assert.equal(syncUpdate.changed, true)
  })

  test('blocks well-known SSRF redirects, enforces case-insensitive system protection on win32, and preserves ledger on partial install failure', async () => {
    // 1. Well-known SSRF redirect to private IP is rejected
    const ssrfFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      url: 'https://169.254.169.254/latest/meta-data/',
      async json() {
        return { skills: [{ name: 'ok', files: ['SKILL.md'] }] }
      },
      async arrayBuffer() {
        return new ArrayBuffer(0)
      }
    })
    const ssrfEngine = new SkillsEngine({
      storage,
      getWorkspaceContext: async () => workspaceCtx,
      listWorkspaces: async () => workspaceRows,
      homeDir,
      env: { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir, XDG_CONFIG_HOME: xdgConfig },
      stageParentDir: stageDir,
      fetchFn: ssrfFetch
    })
    try {
      await assert.rejects(
        () => ssrfEngine.previewSource({ input: 'redirect.example' }),
        (err: unknown) => (err as { code?: string }).code === 'invalid_params'
      )
    } finally {
      await ssrfEngine.dispose()
    }

    // 2. Case-insensitive Codex .system protection on Windows
    if (process.platform === 'win32') {
      await writeSkillDir(
        path.join(codexHome, 'skills', '.system', 'skill-creator'),
        '---\nname: skill-creator\ndescription: Builtin\n---\nsys'
      )
      const incoming = path.join(tmpRoot, 'case-src')
      await writeSkillDir(
        path.join(incoming, 'SKILL-CREATOR'),
        '---\nname: SKILL-CREATOR\ndescription: Case bypass attempt\n---\nnew'
      )
      const pv = await engine.previewSource({ input: incoming })
      const plan = await engine.planInstall({
        previewId: pv.previewId,
        selectedSkills: ['SKILL-CREATOR'],
        targets: [{ scope: 'global', agentId: 'codex' }],
        conflictPolicy: 'overwrite'
      })
      assert.equal(plan.plans[0]?.action, 'blocked')
    }

    // 3. Partial batch failure still persists ledger for succeeded target
    const src = path.join(tmpRoot, 'partial-src')
    await writeSkillDir(
      path.join(src, 'good-skill'),
      '---\nname: good-skill\ndescription: Good\n---\n# Good'
    )
    // Make claude's existing folder a plain file so backup snapshot fails on overwrite
    const claudeSkillsRoot = path.join(claudeDir, 'skills')
    await fs.mkdir(claudeSkillsRoot, { recursive: true })
    await fs.writeFile(path.join(claudeSkillsRoot, 'good-skill'), 'not-a-directory', 'utf8')

    const pv = await engine.previewSource({ input: src })
    const res = await engine.install({
      previewId: pv.previewId,
      selectedSkills: ['good-skill'],
      targets: [
        { scope: 'global', agentId: 'universal' },
        { scope: 'global', agentId: 'claude' }
      ],
      conflictPolicy: 'overwrite'
    })
    assert.equal(res.results[0]?.status, 'installed')
    assert.equal(res.results[1]?.status, 'failed')
    const installedUniversal = res.state.skills.find(
      (s) => s.scope === 'global' && s.agentId === 'universal' && s.folder === 'good-skill'
    )
    assert.equal(installedUniversal?.origin, 'managed')
  })

  test('sync move (removeSource) backs up source, removes dir & ledger, enforces drift/readOnly guards, and preserves source on failure/skip/self', async () => {
    const moveBinary = crypto.randomBytes(48)
    const srcRepo = path.join(tmpRoot, 'move-src-repo')
    await writeSkillDir(
      path.join(srcRepo, 'promote-me'),
      '---\nname: promote-me\ndescription: Project skill to promote\n---\n# Promote v1',
      { 'assets/payload.bin': moveBinary }
    )
    await writeSkillDir(
      path.join(codexHome, 'skills', '.system', 'skill-creator'),
      '---\nname: skill-creator\ndescription: Builtin codex\n---\nsystem'
    )
    await writeSkillDir(
      path.join(homeDir, '.cursor', 'skills-cursor', 'cursor-help'),
      '---\nname: cursor-help\ndescription: Builtin cursor\n---\nsystem'
    )
    await writeSkillDir(
      path.join(homeDir, '.gemini', 'antigravity', 'skills', 'legacy-ag'),
      '---\nname: legacy-ag\ndescription: Legacy antigravity\n---\nlegacy'
    )

    // 1. Install into project:claude so source has a ledger entry
    const pv = await engine.previewSource({ input: srcRepo })
    await engine.install({
      previewId: pv.previewId,
      selectedSkills: ['promote-me'],
      targets: [{ scope: 'project', agentId: 'claude' }],
      conflictPolicy: 'overwrite'
    })
    const projectClaudeDir = path.join(workspaceDir, '.claude', 'skills', 'promote-me')
    const globalUniversalDir = path.join(homeDir, '.agents', 'skills', 'promote-me')
    const globalCodexDir = path.join(codexHome, 'skills', 'promote-me')

    // 2. Rejects duplicate targets and non-boolean removeSource/forceRemoveSource
    await assert.rejects(
      () =>
        engine.sync({
          from: { scope: 'project', agentId: 'claude', folder: 'promote-me' },
          targets: [
            { scope: 'global', agentId: 'universal' },
            { scope: 'global', agentId: 'universal' }
          ],
          conflictPolicy: 'overwrite'
        }),
      (err: unknown) => (err as { code?: string }).code === 'invalid_params'
    )
    await assert.rejects(
      () =>
        engine.sync({
          from: { scope: 'project', agentId: 'claude', folder: 'promote-me' },
          targets: [{ scope: 'global', agentId: 'universal' }],
          conflictPolicy: 'overwrite',
          removeSource: 'yes' as unknown as boolean
        }),
      (err: unknown) => (err as { code?: string }).code === 'invalid_params'
    )
    await assert.rejects(
      () =>
        engine.sync({
          from: { scope: 'project', agentId: 'claude', folder: 'promote-me' },
          targets: [{ scope: 'global', agentId: 'universal' }],
          conflictPolicy: 'overwrite',
          removeSource: true,
          forceRemoveSource: 'yes' as unknown as boolean
        }),
      (err: unknown) => (err as { code?: string }).code === 'invalid_params'
    )

    // 3. Blocks removeSource on read-only/system skills (including legacy antigravity) BEFORE touching targets
    await assert.rejects(
      () =>
        engine.sync({
          from: { scope: 'global', agentId: 'codex', folder: 'skill-creator' },
          targets: [{ scope: 'global', agentId: 'universal' }],
          conflictPolicy: 'overwrite',
          removeSource: true
        }),
      (err: unknown) => (err as { code?: string }).code === 'not_permitted'
    )
    await assert.rejects(
      () =>
        engine.sync({
          from: { scope: 'global', agentId: 'cursor', folder: 'cursor-help' },
          targets: [{ scope: 'global', agentId: 'universal' }],
          conflictPolicy: 'overwrite',
          removeSource: true
        }),
      (err: unknown) => (err as { code?: string }).code === 'not_permitted'
    )
    await assert.rejects(
      () =>
        engine.sync({
          from: { scope: 'global', agentId: 'antigravity', folder: 'legacy-ag' },
          targets: [{ scope: 'global', agentId: 'universal' }],
          conflictPolicy: 'overwrite',
          removeSource: true
        }),
      (err: unknown) => (err as { code?: string }).code === 'not_permitted'
    )
    await assert.rejects(() => fs.stat(path.join(homeDir, '.agents', 'skills', 'skill-creator')))
    await assert.rejects(() => fs.stat(path.join(homeDir, '.agents', 'skills', 'cursor-help')))
    await assert.rejects(() => fs.stat(path.join(homeDir, '.agents', 'skills', 'legacy-ag')))

    // 4. Blocks removeSource on locally modified skill without forceRemoveSource BEFORE copying
    await fs.writeFile(
      path.join(projectClaudeDir, 'SKILL.md'),
      '---\nname: promote-me\ndescription: Edited locally\n---\n# Local edit',
      'utf8'
    )
    await assert.rejects(
      () =>
        engine.sync({
          from: { scope: 'project', agentId: 'claude', folder: 'promote-me' },
          targets: [{ scope: 'global', agentId: 'universal' }],
          conflictPolicy: 'overwrite',
          removeSource: true
        }),
      (err: unknown) => (err as { code?: string }).code === 'conflict'
    )
    await assert.rejects(() => fs.stat(globalUniversalDir))

    // 5. Never deletes source if source itself is listed in targets
    const withSelf = await engine.sync({
      from: { scope: 'project', agentId: 'claude', folder: 'promote-me' },
      targets: [
        { scope: 'project', agentId: 'claude' },
        { scope: 'global', agentId: 'universal' }
      ],
      conflictPolicy: 'overwrite',
      removeSource: true,
      forceRemoveSource: true
    })
    assert.deepEqual(JSON.parse(JSON.stringify(withSelf)), withSelf)
    assert.equal(withSelf.results[0]?.status, 'skipped')
    assert.equal(withSelf.results[1]?.status, 'installed')
    assert.equal(withSelf.sourceRemoved, false)
    assert.equal(withSelf.sourceBackupId, null)
    assert.ok(withSelf.sourceRemovalMessage)
    assert.ok(await fs.stat(projectClaudeDir))

    // Only self target returns skipped and never removes source
    const onlySelf = await engine.sync({
      from: { scope: 'project', agentId: 'claude', folder: 'promote-me' },
      targets: [{ scope: 'project', agentId: 'claude' }],
      conflictPolicy: 'overwrite',
      removeSource: true,
      forceRemoveSource: true
    })
    assert.equal(onlySelf.results[0]?.status, 'skipped')
    assert.equal(onlySelf.sourceRemoved, false)
    assert.ok(await fs.stat(projectClaudeDir))

    // 6. Keeps source intact if all targets are skipped (policy: 'skip' when target exists)
    const allSkipped = await engine.sync({
      from: { scope: 'project', agentId: 'claude', folder: 'promote-me' },
      targets: [{ scope: 'global', agentId: 'universal' }],
      conflictPolicy: 'skip',
      removeSource: true,
      forceRemoveSource: true
    })
    assert.equal(allSkipped.results[0]?.status, 'skipped')
    assert.equal(allSkipped.sourceRemoved, false)
    assert.equal(allSkipped.sourceBackupId, null)
    assert.ok(allSkipped.sourceRemovalMessage)
    assert.ok(await fs.stat(projectClaudeDir))

    // 7. Keeps source intact if a target write fails or is blocked
    await fs.mkdir(path.join(codexHome, 'skills'), { recursive: true })
    await fs.writeFile(globalCodexDir, 'not-a-directory', 'utf8')
    const failedTarget = await engine.sync({
      from: { scope: 'project', agentId: 'claude', folder: 'promote-me' },
      targets: [
        { scope: 'global', agentId: 'universal' },
        { scope: 'global', agentId: 'codex' }
      ],
      conflictPolicy: 'overwrite',
      removeSource: true,
      forceRemoveSource: true
    })
    assert.equal(failedTarget.results[0]?.status, 'overwritten')
    assert.equal(failedTarget.results[1]?.status, 'failed')
    assert.equal(failedTarget.sourceRemoved, false)
    assert.equal(failedTarget.sourceBackupId, null)
    assert.ok(failedTarget.sourceRemovalMessage)
    assert.ok(await fs.stat(projectClaudeDir))
    await fs.rm(globalCodexDir, { force: true })

    // Keeps source intact if any target is blocked (e.g. target is a read-only system skill)
    const blockedSrc = path.join(workspaceDir, '.claude', 'skills', 'skill-creator')
    await writeSkillDir(
      blockedSrc,
      '---\nname: skill-creator\ndescription: Custom project copy\n---\n# Custom'
    )
    const blockedTarget = await engine.sync({
      from: { scope: 'project', agentId: 'claude', folder: 'skill-creator' },
      targets: [
        { scope: 'global', agentId: 'universal' },
        { scope: 'global', agentId: 'codex' }
      ],
      conflictPolicy: 'overwrite',
      removeSource: true
    })
    assert.equal(blockedTarget.results[0]?.status, 'installed')
    assert.equal(blockedTarget.results[1]?.status, 'blocked')
    assert.equal(blockedTarget.sourceRemoved, false)
    assert.equal(blockedTarget.sourceBackupId, null)
    assert.ok(blockedTarget.sourceRemovalMessage)
    assert.ok(await fs.stat(blockedSrc))

    // 8. Successful move with forceRemoveSource: copies cleanly, creates 'move' backup, deletes source & ledger
    const moved = await engine.sync({
      from: { scope: 'project', agentId: 'claude', folder: 'promote-me' },
      targets: [{ scope: 'global', agentId: 'codex' }],
      conflictPolicy: 'overwrite',
      removeSource: true,
      forceRemoveSource: true
    })
    assert.deepEqual(JSON.parse(JSON.stringify(moved)), moved)
    assert.equal(moved.results[0]?.status, 'installed')
    assert.equal(moved.sourceRemoved, true)
    assert.ok(moved.sourceBackupId)
    assert.equal(changes.includes('move'), true)
    await assert.rejects(() => fs.stat(projectClaudeDir))
    assert.equal(
      moved.state.skills.some(
        (s) => s.scope === 'project' && s.agentId === 'claude' && s.folder === 'promote-me'
      ),
      false
    )
    assert.equal(
      moved.state.skills.some(
        (s) => s.scope === 'global' && s.agentId === 'codex' && s.folder === 'promote-me'
      ),
      true
    )

    const moveBackup = moved.state.backups.find((b) => b.id === moved.sourceBackupId)
    assert.equal(moveBackup?.reason, 'move')

    // Verify source ledger entry was cleanly removed from persistent storage
    const storedLedger = (await storage.get('skills.ledger.v1')) as {
      entries?: Record<string, unknown>
    } | null
    assert.equal(Boolean(storedLedger?.entries?.['project:claude:promote-me']), false)
    assert.equal(Boolean(storedLedger?.entries?.['global:codex:promote-me']), true)

    // 9. restoreBackup(sourceBackupId) restores moved source byte-exact and restores ledger entry
    const restored = await engine.restoreBackup({ backupId: moved.sourceBackupId! })
    assert.equal(restored.restored, true)
    const restoredBin = await fs.readFile(path.join(projectClaudeDir, 'assets', 'payload.bin'))
    assert.equal(Buffer.compare(restoredBin, moveBinary), 0)
    const restoredMd = await fs.readFile(path.join(projectClaudeDir, 'SKILL.md'), 'utf8')
    assert.match(restoredMd, /# Local edit/)
    const restoredSkill = restored.state.skills.find(
      (s) => s.scope === 'project' && s.agentId === 'claude' && s.folder === 'promote-me'
    )
    assert.equal(restoredSkill?.origin, 'managed')

    // 10. Blocks sync/move when another agent's root resolves to the exact same directory on disk
    const overlapSkillDir = path.join(homeDir, '.agents', 'skills', 'overlap-skill')
    await writeSkillDir(
      overlapSkillDir,
      '---\nname: overlap-skill\ndescription: Overlap test\n---\n# Keep me'
    )
    const overlapEngine = new SkillsEngine({
      storage,
      getWorkspaceContext: async () => workspaceCtx,
      listWorkspaces: async () => workspaceRows,
      homeDir,
      env: {
        // Points Codex global root (~/.agents/skills) directly onto Shared (.agents) global root
        CODEX_HOME: path.join(homeDir, '.agents'),
        CLAUDE_CONFIG_DIR: claudeDir,
        XDG_CONFIG_HOME: xdgConfig
      },
      stageParentDir: stageDir
    })
    try {
      const overlapRes = await overlapEngine.sync({
        from: { scope: 'global', agentId: 'universal', folder: 'overlap-skill' },
        targets: [{ scope: 'global', agentId: 'codex' }],
        conflictPolicy: 'overwrite',
        removeSource: true
      })
      assert.equal(overlapRes.results[0]?.status, 'blocked')
      assert.equal(overlapRes.sourceRemoved, false)
      assert.ok(await fs.stat(overlapSkillDir))
    } finally {
      await overlapEngine.dispose()
    }
  })
})
