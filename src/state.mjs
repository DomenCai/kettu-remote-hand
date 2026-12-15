import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { check, git, revision } from './files.mjs'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
export function taskId(id) {
  check(typeof id === 'string' && uuid.test(id), 'invalid task')
  return id
}

export function saveJSON(file, data) {
  const temp = file + '.' + randomUUID()
  fs.writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
  fs.renameSync(temp, file)
}

function record(c, task) {
  return path.join(c.home, taskId(task) + '.json')
}

export function save(c, task, data) {
  saveJSON(record(c, task), { root: c.root, project: c.project, ...data })
}

export function load(c, task, pending = false) {
  const file = record(c, task)
  check(fs.existsSync(file), 'unknown task')
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  check(data.root === c.root && data.project === c.project, 'wrong project')
  check(pending || !data.pending, 'initial sync incomplete, prepare again')
  return { mode: 'isolated', ...data }
}

export function tasks(c, pending = false) {
  const list = []
  for (const name of fs.readdirSync(c.home)) {
    if (!name.endsWith('.json') || !uuid.test(name.slice(0, -5))) continue
    const task = name.slice(0, -5)
    const data = JSON.parse(fs.readFileSync(record(c, task), 'utf8'))
    if (data.project !== c.project || data.root !== c.root || (data.pending && !pending)) continue
    list.push({ task, mode: data.mode ?? 'isolated', createdAt: data.createdAt,
      path: c.role === 'hand' ? data.displayPath : data.dir })
  }
  return list.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
}

export function atRoot(root) {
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
  check(fs.lstatSync(path.join(root, '.git')).isDirectory() &&
    fs.readFileSync(path.join(root, '.git', 'remote-hand'), 'utf8') === c.project &&
    !git(root, ['remote']).trim(), 'use a dedicated local mirror')
  fs.mkdirSync(c.tasks, { recursive: true })
  atRoot(c.tasks)
  c.cache = path.join(c.home, 'objects-' + c.project)
  fs.mkdirSync(c.cache, { recursive: true })
  atRoot(c.cache)
}

export function mirror(c, task, data) {
  const { dir, head, mode } = data
  atRoot(c.root)
  atRoot(dir)
  if (mode === 'persistent') {
    check(dir === c.root && revision(dir) === head, 'mirror HEAD changed')
  } else {
    check(dir === path.join(c.tasks, task), 'wrong worktree')
    const metadata = path.join(c.root, '.git', 'worktrees', task)
    check(fs.readFileSync(path.join(dir, '.git'), 'utf8').trim() === 'gitdir: ' + metadata &&
      fs.readFileSync(path.join(metadata, 'HEAD'), 'utf8').trim() === head, 'mirror HEAD changed')
  }
  return dir
}
