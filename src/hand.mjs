import { randomUUID } from 'node:crypto'
import { allowed, batchSize, check, describe, equal, git, hash, ignored, index, read, revision,
  snapshot, validate, verify, write } from './files.mjs'
import { atRoot, load, save } from './state.mjs'
import { busy, jobRequest } from './jobs.mjs'

function branch(rev) {
  return rev.slice(0, rev.lastIndexOf('@'))
}

function sameBranch(root, rev) {
  const now = revision(root)
  check(branch(now) === branch(rev), 'branch drift, return to original branch')
  if (now === rev) return
  try {
    git(root, ['merge-base', '--is-ancestor', rev.split('@').at(-1), 'HEAD'])
  } catch {
    throw Error('branch history changed, check original task')
  }
}

function pull(c, files) {
  validate(files)
  check(files.length <= 256 && files.reduce((n, f) => n + f.size, 0) <= batchSize, 'batch too large')
  check(!ignored(c.root, files.map(f => f.name)).size, 'ignored file')
  return files.map(file => {
    const entry = read(c.root, file.name)
    check(entry && equal(describe(entry), file), 'source changed during transfer')
    return entry.text
  })
}

function state(before, current, next) {
  if (before && (!current || !next)) return 'deletion unsupported'
  if (before && (next.mode !== before.mode || current.mode !== before.mode)) return 'mode unsupported'
  if (equal(next, before)) return equal(current, before) ? 'clean' : 'hand-only'
  if (equal(next, current)) return 'same'
  if (!equal(current, before)) return 'conflict'
  return next.mode === 0o644 ? 'ready' : 'mode unsupported'
}

// 权威基线只由 Hand 推进。每次使用完整路径并集，局部写回也不能把改名误判成新增。
function compare(c, data, { task, files, paths, action }) {
  validate(files)
  const base = index(data.files)
  const brain = index(files)
  const { rev, files: actual } = snapshot(c.root)
  check(branch(rev) === branch(data.rev), 'branch drift')
  const hand = index(actual)
  const all = new Set([...base.keys(), ...brain.keys(), ...hand.keys()])
  validate([...all].map(name => ({ name, mode: 0o644, hash: '0'.repeat(64), size: 0 })))
  const names = paths ?? [...all]
  check(Array.isArray(names) && names.every(name => allowed(name) && all.has(name)) &&
    new Set(names).size === names.length, 'invalid paths')
  if (action === 'apply') check(paths?.length, 'explicit paths required')
  const refresh = action === 'refresh'
  if (refresh) check(data.mode === 'persistent' && !paths, 'refresh requires persistent task')
  const skip = ignored(c.root, [...new Set([...base.keys(), ...names])])
  for (const name of base.keys()) {
    if (!hand.has(name) && !skip.has(name)) {
      check(!read(c.root, name), 'unreliable observation')
    }
    if (refresh || action === 'apply') {
      check(!skip.has(name) && hand.has(name) && brain.has(name), 'deletion unsupported or ignored: ' + name)
    }
  }
  const changes = [], pull = [], previous = [], evidence = []
  for (const name of names) {
    const before = base.get(name), current = hand.get(name), next = brain.get(name)
    if (!current && !before && !skip.has(name)) check(!read(c.root, name), 'unreliable observation')
    const value = skip.has(name) ? 'ignored' : state(before, current, next)
    evidence.push([name, value, before?.hash, before?.mode, current?.hash, current?.mode, next?.hash, next?.mode])
    if (value === 'clean') continue
    changes.push({ name, state: value })
    if (action === 'diff' && value !== 'ignored' && !equal(before, next) && before) previous.push(before)
    if (refresh && ['hand-only', 'same'].includes(value)) pull.push(current)
    if (refresh) check(!value.endsWith('unsupported'), value + ': ' + name)
    if (action === 'apply') check(['ready', 'same'].includes(value), value + ': ' + name)
  }
  const review = hash(JSON.stringify([c.project, task, rev, evidence]))
  return { rev, changes, pull, previous, review }
}

// 助手内同步执行复核、写入和记录更新。中断后已落盘的路径会显示 same。
export function hand(c, request) {
  const { op, task, mode, files, action, paths, review } = request
  atRoot(c.root)
  if (op === 'begin') {
    check(['persistent', 'isolated'].includes(mode))
    const data = snapshot(c.root)
    const id = randomUUID()
    save(c, id, { ...data, mode, pending: true })
    return { task: id, ...data }
  }
  const data = load(c, task, ['pull', 'confirm', 'activate'].includes(op))
  if (['run', 'exec', 'wait', 'cancel', 'jobs'].includes(op)) {
    return jobRequest(c, request, () => {
      sameBranch(c.root, data.rev)
      validate(files)
      const actual = snapshot(c.root)
      const expected = index(files)
      check(actual.files.length === files.length && actual.files.every(f => equal(f, expected.get(f.name))),
        'workspace mismatch, check hand_status and hand_diff, resolve conflicts or explicitly apply/refresh before running')
    })
  }
  sameBranch(c.root, data.rev)
  if (op === 'pull') return pull(c, files)
  if (op === 'confirm') {
    const now = snapshot(c.root)
    check(now.rev === data.rev && JSON.stringify(now.files) === JSON.stringify(data.files), 'source changed, prepare again')
    return {}
  }
  if (op === 'activate') {
    // 对端路径只用于展示，绝不作为 Hand 的目录参数。
    if (!data.pending && data.displayPath) return {}
    const { displayPath } = request
    if (typeof displayPath === 'string' && displayPath.length <= 500 && displayPath.startsWith('/') &&
      !/[\x00-\x1f\x7f\\\u202a-\u202e\u2066-\u2069]/.test(displayPath) &&
      displayPath.slice(1).split('/').every(p => p && p !== '.' && p !== '..')) {
      data.displayPath = displayPath
    }
    if (data.pending) data.createdAt = Date.now()
    save(c, task, { ...data, pending: false })
    return {}
  }
  if (op === 'commit' && action === 'apply') check(!busy(c), 'Hand busy, check running job')
  check(['inspect', 'commit'].includes(op) && ['status', 'diff', 'apply', 'refresh'].includes(action), 'operation denied')
  // 0.2 任务内嵌旧基线，按预览路径读取，写回后逐项转为哈希。
  data.files = data.files.map(f => f.text === undefined ? f : { ...describe(f), text: f.text })
  const result = compare(c, data, request)
  if (op === 'inspect') return result
  check(review === result.review, 'stale review, check diff again')
  const base = index(data.files)
  const brain = index(files)
  const pending = []
  if (action === 'apply') {
    const ready = result.changes.filter(row => row.state === 'ready')
    check(Array.isArray(request.texts) && request.texts.length === ready.length, 'missing content')
    let size = 0
    for (const [i, { name }] of ready.entries()) {
      const file = brain.get(name)
      size += file.size
      check(size <= batchSize, 'apply over 4 MiB, split paths')
      pending.push({ next: verify(file, request.texts[i]), current: base.get(name) })
    }
    for (const name of paths) base.set(name, brain.get(name))
  } else {
    check(action === 'refresh')
    for (const file of result.pull) base.set(file.name, file)
  }
  data.files = [...base.values()]
  validate(data.files)
  check(revision(c.root) === result.rev, 'branch drift')
  for (const { next, current } of pending) write(c.root, next, current)
  save(c, task, { ...data, rev: result.rev })
  return { task, rev: result.rev, changes: result.changes, written: pending.map(p => p.next.name) }
}
