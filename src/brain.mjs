import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { setImmediate as yieldTurn, setTimeout as delay } from 'node:timers/promises'
import { allowed } from './files.mjs'
import { check, inside, publicMirror, size } from './state.mjs'
import { details, diff, dirId, forget, initialize, patches, pretty, sessionDiff, status, sync, validateSync } from './sync.mjs'
import { remote } from './wire.mjs'

function create(peer, { handRoot, name = path.basename(handRoot) }) {
  const access = peer.received
  check(access && (access.level === 'full' || access.projects.some(p => p.root === handRoot)),
    '未获该项目授权', 'forbidden')
  const valid = s => typeof s === 'string' && s.trim() && !/[/\\\x00-\x1f]/.test(s) && s !== '.' && s !== '..'
  // 目录名用对方在 Kettu 里的电脑名（面板同步过来），去掉不能出现在文件名里的字符。
  const folder = peer.name.replace(/[/\\\x00-\x1f]/g, '-')
  check(valid(folder) && valid(name), '镜像名称无效')
  const id = randomBytes(8).toString('hex')
  const parent = path.join(os.homedir(), 'Mirrors', folder)
  fs.mkdirSync(parent, { recursive: true })
  let root = path.join(fs.realpathSync(parent), name)
  if (fs.lstatSync(root, { throwIfNoEntry: false })) root += '-' + id.slice(0, 6)
  fs.mkdirSync(root)
  // 镜像不是 Git 仓库：在这里跑 git 会直接报错，agent 只能用 hand_exec 回源电脑执行。CLAUDE.local.md 不参与同步。
  fs.writeFileSync(path.join(root, 'CLAUDE.local.md'), [
    '这是源电脑 ' + peer.name + ':' + handRoot + ' 的镜像，不是 Git 仓库。',
    '开工先 hand_sync。跑测试或派发到源电脑前先 hand_sync（direction="push"）。',
    '二进制只在源电脑。用 hand_view 看图，新增或替换二进制用 hand_exec。',
    '测试、构建、Git 一律用 hand_exec，不可用就报告，不要在镜像里执行。',
    '冲突用 hand_diff 查看，用 hand_resolve 处理。', ''
  ].join('\n'))
  const m = { id, peer: peer.id, root, rootId: dirId(root), handRoot, state: 'creating', autoSync: true,
    counts: { push: 0, pull: 0, conflict: 0, notWritten: 0, binary: 0, skipped: 0 }, lastSync: null }
  initialize(m)
  return m
}

function logPage(log, before, count, budget = 250000) {
  if (typeof before === 'number') log = log.filter(e => e.at < before)
  else if (before != null) {
    const i = log.findIndex(e => e.id === before)
    check(i >= 0, '日志游标无效')
    log = log.slice(i + 1)
  }
  const entries = []
  for (const e of log.slice(0, count)) {
    budget -= size(e) + 1
    if (budget < 0) break
    entries.push(e)
  }
  return { entries, more: entries.length < log.length }
}

export function brain(state) {
  const queues = new Map()
  function find(cwd) {
    check(typeof cwd === 'string' && path.isAbsolute(cwd), '请指定绝对路径')
    if (!fs.existsSync(cwd)) return
    const actual = fs.realpathSync(cwd)
    return state.mirrors.find(m => inside(m.root, actual))
  }
  async function call(m, msg, timeout) {
    const peer = state.peer(m.peer)
    const value = await remote(peer, { ...msg, root: m.handRoot, mirror: m.id }, timeout)
    check(state.peers.includes(peer), '配对已删除', 'revoked')
    return value
  }
  function enqueue(m, args) {
    validateSync(args)
    let q = queues.get(m.id)
    if (!q) {
      q = { tail: Promise.resolve(), pending: new Map() }
      queues.set(m.id, q)
    }
    const key = JSON.stringify([args.direction, args.paths])
    if (!args.resolution && q.pending.has(key)) return q.pending.get(key)
    const task = q.tail.then(async () => {
      await yieldTurn()
      if (!args.resolution) q.pending.delete(key)
      return sync(m, msg => call(m, msg), state.save, args)
    })
    // 后台请求的错误写入 lastSync 和日志，不能阻塞下一次同步。
    q.tail = task.catch(() => {})
    if (!args.resolution) q.pending.set(key, task)
    return task
  }
  function start(args, trigger) {
    check(typeof args.handRoot === 'string' && path.isAbsolute(args.handRoot) && !/[\x00-\x1f]/.test(args.handRoot),
      '源项目必须是绝对路径')
    let id = args.peer
    if (id === undefined && trigger === 'agent') {
      const peers = state.peers.filter(p => p.received)
      check(peers.length === 1, '请指定源设备 peer')
      id = peers[0].id
    }
    const mirror = create(state.peer(id), args)
    state.mirrors.push(mirror)
    state.save()
    const task = enqueue(mirror, { trigger, direction: 'pull' })
    return { mirror, task }
  }

  async function jobs(m, msg, timeout = 15000) {
    const data = await call(m, msg, timeout)
    const list = msg.op === 'jobs' ? data.jobs : [data]
    const others = state.jobs.filter(j => j.mirror !== m.id || (msg.op !== 'jobs' && j.job !== msg.job))
    for (const { job, command, started, status } of list) {
      if (status === 'running') others.push({ mirror: m.id, job, command, started, status })
    }
    if (JSON.stringify(others) !== JSON.stringify(state.jobs)) {
      state.jobs = others
      state.save()
    }
    return data
  }

  async function panel(msg) {
    const { op, direction, trigger } = msg
    if (op === 'mirrorCreate') return { mirror: structuredClone(start(msg, 'panel').mirror) }
    if (op === 'syncPath') {
      check(['session', 'turn'].includes(trigger))
      check(msg.session === undefined || (typeof msg.session === 'string' && msg.session.length <= 128), '会话 ID 无效')
      const m = find(msg.path)
      // 记下镜像当前在跑的 Kettu 会话：agent 自己发起的推送也归到这个会话。
      if (m && msg.session && m.session !== msg.session) {
        m.session = msg.session
        state.save()
      }
      if (!m?.autoSync) return { queued: false }
      enqueue(m, { direction, trigger, session: msg.session })
      return { queued: true }
    }
    const m = state.mirrors.find(item => item.id === msg.mirror)
    check(m, '找不到镜像', 'unknown_mirror')
    if (op === 'mirrorRemove') {
      // 只删助手里的记录和同步数据；镜像文件夹留给用户处理，避免删掉还没写回的改动。
      await queues.get(m.id)?.tail
      queues.delete(m.id)
      state.mirrors = state.mirrors.filter(x => x !== m)
      state.jobs = state.jobs.filter(j => j.mirror !== m.id)
      state.save()
      forget(m)
      return { root: m.root }
    }
    if (op === 'autoSync') {
      check(typeof msg.enabled === 'boolean')
      m.autoSync = msg.enabled
      state.save()
      return {}
    }
    if (op === 'sync') {
      enqueue(m, { direction, trigger: 'panel' })
      return { queued: true }
    }
    if (op === 'mirror' || op === 'syncLog') {
      const { changes, log } = details(m)
      if (op === 'syncLog') return logPage(log, msg.before, 50)
      const recent = logPage(log, null, 20, 128000).entries
      let budget = 256 * 1024 - size(recent) - size(m) - 128
      const end = changes.findIndex(c => (budget -= size(c) + 1) < 0)
      return { mirror: publicMirror(m), changes: end < 0 ? changes : changes.slice(0, end), log: recent }
    }
    if (op === 'fileDiff') return diff(m, req => call(m, req, 10000), msg.path)
    if (op === 'sessionChanges') {
      // 按 Kettu 会话汇总从镜像推送到源电脑的改动，最近的会话在前。
      const sessions = new Map()
      for (const e of details(m).log) {
        if (!e.session || !e.pushed?.length) continue
        const s = sessions.get(e.session) ?? { session: e.session, first: e.at, last: e.at, pushes: 0, files: new Set() }
        s.first = Math.min(s.first, e.at)
        s.last = Math.max(s.last, e.at)
        s.pushes++
        for (const p of e.pushed) s.files.add(p)
        sessions.set(e.session, s)
      }
      return { sessions: [...sessions.values()].slice(0, 100).map(s => ({ ...s, files: [...s.files].slice(0, 200) })) }
    }
    if (op === 'sessionDiff') {
      check(typeof msg.session === 'string' && msg.session.length <= 128, '会话 ID 无效')
      return sessionDiff(m, msg.session)
    }
    if (op === 'pushPatches') {
      // 一次同步推送的补丁，整理成给人看的格式。
      check(typeof msg.entry === 'string', '请指定同步记录')
      const e = details(m).log.find(x => x.id === msg.entry)
      check(e, '找不到同步记录', 'not_found')
      const files = Object.entries(patches(m, e.id)).map(([path, raw]) => ({ path, ...pretty(raw) }))
      return { files }
    }
    if (op === 'jobs') return jobs(m, { op })
    if (op === 'job' || op === 'cancel') {
      const result = await jobs(m, { op: op === 'job' ? 'wait' : op, job: msg.job })
      if (op === 'cancel') return { job: result.job, status: result.status }
      const { more, next, ...record } = result
      return record
    }
    check(false, '未知操作')
  }

  async function tool(op, args, cwd) {
    if (op === 'mirror') {
      const { mirror, task } = start(args, 'agent')
      await Promise.race([task, delay(110000, null, { ref: false })])
      return { mirror, next: '用 Kettu register_project 注册该路径：' + mirror.root }
    }
    const m = find(cwd)
    check(m, '请在镜像目录内调用', 'unknown_mirror')
    const request = msg => call(m, msg)
    if (op === 'info') {
      const { name, hostId, received } = state.peer(m.peer)
      return { mirror: m, name, hostId, handRoot: m.handRoot, received }
    }
    if (op === 'status') return status(m, request)
    if (op === 'sync') return enqueue(m, { direction: args.direction ?? 'both', paths: args.paths, trigger: 'agent' })
    if (op === 'diff') return diff(m, request, args.path)
    if (op === 'resolve') {
      check(allowed(args.path))
      return enqueue(m, { direction: 'both', trigger: 'agent', paths: [args.path], resolution: args })
    }
    if (op === 'view') {
      check(allowed(args.path))
      return request({ op, path: args.path })
    }
    check(['jobs', 'exec', 'cancel', 'wait'].includes(op))
    if (op === 'exec' && args.job === undefined) args.job = Date.now() + '-' + randomUUID()
    return jobs(m, { ...args, op })
  }
  async function running() {
    const ids = new Set(state.jobs.map(j => j.mirror))
    const active = await Promise.allSettled([...ids].map(id =>
      jobs(state.mirrors.find(m => m.id === id), { op: 'jobs' }, 3000)))
    const confirmed = [...ids].filter((_, i) => active[i].status === 'fulfilled')
    return state.jobs.filter(j => confirmed.includes(j.mirror))
  }
  for (const m of state.mirrors) {
    if (m.state === 'creating') enqueue(m, { trigger: 'agent', direction: 'pull' })
  }
  return { panel, tool, running }
}
