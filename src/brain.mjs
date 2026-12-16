import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { batchSize, check, describe, equal, git, index, mirrorFiles, patch, read, revision,
  validate, verify, write } from './files.mjs'
import { atRoot, load, mirror, save, taskId, tasks } from './state.mjs'

function cached(c, file) {
  return verify(file, fs.readFileSync(path.join(c.cache, file.hash), 'utf8'))
}

function cache(c, file, text) {
  verify(file, text)
  const target = path.join(c.cache, file.hash)
  const temp = target + '.' + randomUUID()
  fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o600 })
  fs.renameSync(temp, target)
}

async function fetchFiles(c, peer, task, files) {
  validate(files)
  const missing = new Map()
  for (const file of files) {
    if (!fs.existsSync(path.join(c.cache, file.hash))) missing.set(file.hash, file)
    else cached(c, file)
  }
  let batch = [], size = 0, batches = 0, bytes = 0
  async function flush() {
    const texts = await peer({ op: 'pull', task, files: batch })
    for (const [i, file] of batch.entries()) cache(c, file, texts[i])
    batches++
    bytes += size
    batch = []
    size = 0
  }
  for (const file of missing.values()) {
    if (batch.length === 256 || size + file.size > batchSize) await flush()
    batch.push(file)
    size += file.size
  }
  if (batch.length) await flush()
  return { batches, bytes, transferred: missing.size }
}

function current(dir, file) {
  const entry = read(dir, file.name)
  check(entry && equal(describe(entry), file), 'mirror changed, check status')
  return entry
}

function vacant(c) {
  check(fs.readdirSync(c.root).every(name => name === '.git') &&
    !git(c.root, ['ls-files', '-z']) && !git(c.root, ['ls-tree', 'HEAD']),
  'existing main is not empty, preserve it and use isolated mode')
  return revision(c.root)
}

// 缓存完并复核源快照后才碰镜像。常驻首批中断时只补缺失文件，不覆盖已有内容。
async function install(c, peer, task, data) {
  const { dir, mode, rev, files, skipped } = data
  const persistent = mode === 'persistent'
  const expected = index(files)
  atRoot(dir)
  check(dir === (persistent ? c.root : path.join(c.tasks, task)), 'wrong worktree')
  const marker = 'Snapshot ' + task
  const committed = git(dir, ['log', '-1', '--format=%s']).trim() === marker
  if (!committed) {
    if (persistent) check(revision(dir) === data.start, 'mirror HEAD changed')
    const staged = git(dir, ['ls-files', '-z']).split('\0').filter(Boolean)
    check(staged.every(name => expected.has(name)), 'unexpected mirror index, check initial sync')
    for (const file of mirrorFiles(dir)) {
      check(equal(file, expected.get(file.name)), 'initial sync interrupted, check mirror')
    }
    for (const file of files) {
      if (!read(dir, file.name)) write(dir, cached(c, file), null)
      else current(dir, file)
    }
    if (files.length) git(dir, ['--literal-pathspecs', 'add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'],
      files.map(f => f.name).join('\0') + '\0')
    git(dir, ['commit', '--allow-empty', '-m', marker])
  }
  const head = persistent ? revision(dir) : git(dir, ['rev-parse', 'HEAD']).trim()
  const done = { dir, mode, head, createdAt: Date.now() }
  mirror(c, task, done)
  await peer({ op: 'activate', task, displayPath: dir })
  save(c, task, done)
  return { project: c.project, task, mode, path: dir, main: c.root, rev, count: files.length, skipped }
}

function persistentTask(c, pending = false) {
  const found = tasks(c, pending).filter(t => t.mode === 'persistent')
  check(found.length <= 1, 'ambiguous persistent task')
  return found[0]?.task
}

async function prepare(c, peer, mode) {
  const persistent = mode === 'persistent'
  const existing = persistent && persistentTask(c, true)
  if (existing) {
    const data = load(c, existing, true)
    if (data.pending) return install(c, peer, existing, data)
    mirror(c, existing, data)
    const { rev } = await peer({ op: 'inspect', action: 'status', task: existing, files: mirrorFiles(data.dir) })
    if (!data.createdAt) await peer({ op: 'activate', task: existing, displayPath: data.dir })
    return { project: c.project, task: existing, mode, path: data.dir, main: c.root, rev, reused: true }
  }
  atRoot(c.root)
  const start = persistent && vacant(c)
  const { task, rev, skipped, files } = await peer({ op: 'begin', mode })
  taskId(task)
  const stats = await fetchFiles(c, peer, task, files)
  await peer({ op: 'confirm', task })
  const dir = persistent ? c.root : path.join(c.tasks, task)
  if (persistent) check(vacant(c) === start, 'mirror HEAD changed')
  else {
    atRoot(c.tasks)
    check(!fs.lstatSync(dir, { throwIfNoEntry: false }), 'task exists')
    // 从空根提交开始，无论常驻工作区或索引里有什么都不带入。
    const first = git(c.root, ['rev-list', '--max-parents=0', 'HEAD']).trim()
    check(/^[a-f0-9]{40,64}$/.test(first), 'ambiguous mirror history')
    git(c.root, ['worktree', 'add', '--detach', '--no-checkout', dir, first])
  }
  const data = { dir, rev, mode, files, skipped, start, pending: true }
  save(c, task, data)
  return { ...await install(c, peer, task, data), ...stats }
}

function preview(c, dir, files, changes, previous) {
  validate(previous)
  const base = index(previous)
  let size = 0
  for (const row of changes) {
    if (['ignored', 'hand-only'].includes(row.state)) continue
    const before = base.get(row.name)
    const after = files.get(row.name)
    if (!before && row.state === 'deletion unsupported' && after) continue
    size += (before?.size ?? 0) + (after?.size ?? 0)
    check(size <= 8 << 20, 'diff too large, select fewer paths')
    if (before?.text !== undefined) cache(c, before, before.text)
    row.patch = patch(before && cached(c, before), after && current(dir, after))
  }
}

async function execute(c, peer, { op, task, mode = 'isolated', paths, review }) {
  if (op === 'prepare') return prepare(c, peer, mode)
  const data = load(c, task)
  const dir = mirror(c, task, data)
  const files = mirrorFiles(dir)
  const brain = index(files)
  const request = { task, files, paths, action: op }
  const result = await peer({ ...request, op: 'inspect' })
  const { rev, changes } = result
  const response = { task, rev, changes, written: [] }
  if (op === 'status') return response
  if (op === 'diff') {
    preview(c, dir, brain, changes, result.previous)
    return { ...response, review: result.review }
  }
  const commit = { ...request, op: 'commit', review: result.review }
  if (op === 'apply') {
    if (review !== undefined) check(review === result.review && changes.length === paths.length &&
      changes.every(row => row.state === 'ready'), 'stale review or not ready')
    mirror(c, task, data)
    let size = 0
    commit.texts = []
    const ready = new Set(changes.filter(row => row.state === 'ready').map(row => row.name))
    for (const name of paths) {
      const file = brain.get(name)
      const { text } = current(dir, file)
      cache(c, file, text)
      if (!ready.has(name)) continue
      size += file.size
      check(size <= batchSize, 'apply over 4 MiB, split paths')
      commit.texts.push(text)
    }
    return peer(commit)
  }
  check(op === 'refresh' && data.mode === 'persistent', 'refresh requires persistent task')
  if (!result.pull.length) return { ...response, batches: 0, bytes: 0, transferred: 0 }
  const stats = await fetchFiles(c, peer, task, result.pull)
  const latest = await peer({ ...request, op: 'inspect' })
  check(latest.review === result.review, 'source changed during refresh, check status')
  mirror(c, task, data)
  const written = []
  for (const file of result.pull) {
    const entry = read(dir, file.name)
    check(equal(entry && describe(entry), brain.get(file.name)), 'mirror changed during refresh, check status')
  }
  for (const file of result.pull) {
    const before = brain.get(file.name)
    if (!equal(before, file)) {
      write(dir, cached(c, file), before)
      written.push(file.name)
    }
  }
  await peer(commit)
  return { ...response, changes: changes.filter(row => !['same', 'hand-only'].includes(row.state)), written, ...stats }
}

// 防止并发首建两个常驻任务，也让 refresh 与同项目写回有确定次序。
export function brain(c, peer, request) {
  // 查询和取消只依赖已绑定的任务，允许命令切换分支后继续取回结果。
  if (['wait', 'cancel', 'jobs'].includes(request.op)) return peer(request)
  if (['run', 'exec'].includes(request.op)) {
    const dir = mirror(c, request.task, load(c, request.task))
    return peer({ ...request, files: mirrorFiles(dir) })
  }
  const next = (c.queue ?? Promise.resolve()).then(() => execute(c, peer, request))
  c.queue = next.catch(() => {})
  return next
}

export function taskAt(c, cwd) {
  if (cwd === c.root) return persistentTask(c)
  if (path.dirname(cwd) === c.tasks) {
    const id = path.basename(cwd)
    if (tasks(c).some(t => t.task === id && t.path === cwd)) return id
  }
}
