import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { allowed, check, equal, git, ignored, mirrorFiles, patch, read, revision, run,
  snapshot, validate, write } from './files.mjs'

export function taskId(id) {
  check(typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id), 'invalid task')
  return id
}

function record(c, task) {
  return path.join(c.home, taskId(task) + '.json')
}

function save(c, task, data) {
  const file = record(c, task)
  const temp = file + '.' + randomUUID()
  fs.writeFileSync(temp, JSON.stringify({ root: c.root, project: c.project, ...data }), { flag: 'wx', mode: 0o600 })
  fs.renameSync(temp, file)
}

function load(c, task) {
  const file = record(c, task)
  check(fs.existsSync(file), 'unknown task')
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  check(data.root === c.root && data.project === c.project, 'wrong project')
  return data
}

function atRoot(root) {
  check(fs.realpathSync(root) === root && fs.statSync(root).isDirectory(), 'root changed')
}

export function initialize(c) {
  if (c.role === 'hand') return revision(c.root)
  const root = c.root
  fs.mkdirSync(root, { recursive: true })
  atRoot(root)
  if (!fs.readdirSync(root).length) {
    git(root, ['init', '-b', 'main', '--template='])
    git(root, ['commit', '--allow-empty', '-m', 'Remote Hand'])
    fs.writeFileSync(path.join(root, '.git', 'remote-hand'), c.project)
  }
  check(fs.readFileSync(path.join(root, '.git', 'remote-hand'), 'utf8') === c.project &&
    !git(root, ['remote']).trim(), 'use a dedicated local mirror')
  const tasks = path.join(path.dirname(root), 'tasks')
  fs.mkdirSync(tasks, { recursive: true })
  atRoot(tasks)
  check(root !== tasks, 'invalid mirror root')
  c.tasks = tasks
}

function checkout(c, { task, files, rev, skipped }) {
  validate(files)
  const dir = path.join(c.tasks, taskId(task))
  atRoot(c.root)
  atRoot(c.tasks)
  check(!fs.lstatSync(dir, { throwIfNoEntry: false }), 'task exists')
  git(c.root, ['worktree', 'add', '--detach', '--no-checkout', dir, 'main'])
  try {
    for (const { name, text, mode } of files) {
      const file = path.join(dir, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text, { mode, flag: 'wx' })
    }
    git(dir, ['add', '-f', '--all'])
    git(dir, ['commit', '--allow-empty', '-m', 'Snapshot ' + task])
    save(c, task, { dir, head: git(dir, ['rev-parse', 'HEAD']).trim() })
    return { project: c.project, task, path: dir, main: c.root, rev, count: files.length, skipped }
  } catch (error) {
    git(c.root, ['worktree', 'remove', '--force', dir])
    throw error
  }
}

const index = files => new Map(files.map(f => [f.name, f]))

// Hand 持有每个任务的权威基线。检查、写文件和推进基线均同步执行，中间不让出事件循环。
function hand(c, { op, task, files, paths, command }) {
  atRoot(c.root)
  if (op === 'snapshot') {
    const data = snapshot(c.root)
    task = randomUUID()
    save(c, task, data)
    return { task, ...data }
  }
  const data = load(c, task)
  check(revision(c.root) === data.rev, 'branch drift, prepare again')
  if (op === 'run') return run(c.root, c.commands ?? {}, command)
  check(['status', 'diff', 'apply'].includes(op), 'operation denied')
  validate(files)
  const base = index(data.files)
  const brain = index(files)
  const all = [...new Set([...base.keys(), ...brain.keys()])]
  const names = paths ?? all
  check(Array.isArray(names) && names.every(name => allowed(name) && (base.has(name) || brain.has(name))) &&
    new Set(names).size === names.length, 'invalid paths')
  if (op === 'apply') check(paths?.length > 0, 'explicit paths required')
  const skip = ignored(c.root, names)
  const pending = []
  const changes = []
  for (const name of names) {
    const before = base.get(name)
    const next = brain.get(name)
    const current = read(c.root, name)
    let state
    if (skip.has(name)) state = 'ignored'
    else if (!next) state = 'deletion unsupported'
    else if (next.mode !== (before?.mode ?? 0o644)) state = 'mode unsupported'
    else if (equal(next, before)) state = equal(current, before) ? 'clean' : 'hand-only'
    else if (equal(current, next)) state = 'same'
    else if (!equal(current, before)) state = 'conflict'
    else if (!fs.existsSync(path.dirname(path.join(c.root, name)))) state = 'missing parent'
    else state = 'ready'

    if (state !== 'clean') {
      const row = { name, state }
      if (op === 'diff' && !equal(next, before) && state !== 'ignored') row.patch = patch(before, next)
      changes.push(row)
    }
    if (op === 'apply') {
      check(['ready', 'same', 'clean'].includes(state), state + ': ' + name)
      if (state === 'ready') pending.push({ next, current })
      base.set(name, next)
    }
  }
  if (op === 'apply') {
    data.files = [...base.values()]
    validate(data.files)
    check(revision(c.root) === data.rev, 'branch drift')
    for (const { next, current } of pending) write(c.root, next, current)
    save(c, task, data)
  }
  return { task, rev: data.rev, changes, written: pending.map(p => p.next.name) }
}

async function brain(c, peer, request) {
  const { op, task } = request
  if (op === 'prepare') return checkout(c, await peer({ op: 'snapshot' }))
  check(['status', 'diff', 'apply', 'run'].includes(op), 'operation denied')
  const { dir, head } = load(c, task)
  atRoot(dir)
  check(dir === path.join(c.tasks, task), 'wrong worktree')
  const metadata = path.join(c.root, '.git', 'worktrees', task)
  check(fs.readFileSync(path.join(dir, '.git'), 'utf8').trim() === 'gitdir: ' + metadata &&
    fs.readFileSync(path.join(metadata, 'HEAD'), 'utf8').trim() === head, 'mirror HEAD changed')
  return peer({ ...request, files: op === 'run' ? undefined : mirrorFiles(dir) })
}

export function remote(c, peer, request) {
  return c.role === 'hand' ? hand(c, request) : brain(c, peer, request)
}

export function local(c, peer, { cwd, op, args }) {
  check(Object.hasOwn(fields, op) && args && typeof args === 'object' && !Array.isArray(args) &&
    Object.keys(args).every(k => fields[op].includes(k)), 'invalid arguments')
  const request = { op, ...args }
  if (op === 'apply' || Object.hasOwn(args, 'paths')) {
    check(Array.isArray(args.paths) && args.paths.length && args.paths.every(allowed), 'invalid paths')
  }
  if (op === 'run') check(typeof args.command === 'string', 'command required')
  atRoot(cwd)
  if (op === 'prepare') {
    check(cwd === c.root || cwd === c.controller, 'prepare requires project root')
  } else if (c.role === 'hand') {
    check(cwd === c.root, 'wrong cwd')
    taskId(args.task)
  } else {
    check(path.dirname(cwd) === c.tasks && !Object.hasOwn(args, 'task'), 'requires task cwd without task argument')
    request.task = taskId(path.basename(cwd))
  }
  if (c.role === 'brain') return brain(c, peer, request)
  return op === 'run' ? hand(c, request) : peer(request)
}

export const fields = {
  prepare: [], status: ['task'], diff: ['task', 'paths'], apply: ['task', 'paths'], run: ['task', 'command']
}
