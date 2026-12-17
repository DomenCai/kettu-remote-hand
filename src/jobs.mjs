import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { once, EventEmitter } from 'node:events'
import { check, hash, saveJSON } from './state.mjs'

const active = new Map()
const pattern = /^\d{13}-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const maxLog = 2 << 20
const page = 16384
const lifetime = 86400000
const isJob = id => typeof id === 'string' && pattern.test(id)
const file = (home, id) => path.join(home, id + '.job')
const busy = c => active.has(c.root)
let stopping = false

function validateJob({ op, job, command, cwd, timeoutMs, waitMs, stdoutOffset, stderrOffset }) {
  check(isJob(job), '任务 ID 无效')
  if (op === 'exec') {
    check(typeof command === 'string' && command.trim() && !command.includes('\0') &&
      Buffer.byteLength(command) <= 32768, '命令无效')
    check(cwd === undefined || (typeof cwd === 'string' && cwd.length <= 500 &&
      !/[\\\x00-\x1f]/.test(cwd) && cwd.split('/').every(p => p && p !== '..' && p !== '.')), '命令目录无效或经过链接')
  }
  for (const [name, value, min, max] of [['timeoutMs', timeoutMs, 1, 1800000], ['waitMs', waitMs, 0, 5000],
    ['stdoutOffset', stdoutOffset, 0, maxLog], ['stderrOffset', stderrOffset, 0, maxLog]]) {
    check(value === undefined || (Number.isInteger(value) && value >= min && value <= max), name + ' 需为 ' + min + '–' + max + ' 之间的整数')
  }
}

// 先持久化占位，再启动。只信任本进程持有的 ChildProcess，磁盘不记录 PID。
function history(home) {
  const records = []
  const running = new Set([...active.values()].map(a => a.record.job))
  for (const name of fs.readdirSync(home)) {
    if (!name.endsWith('.job') || !isJob(name.slice(0, -4))) continue
    if (running.has(name.slice(0, -4))) {
      records.push({ target: path.join(home, name), size: 0, started: Date.now() })
      continue
    }
    const target = path.join(home, name)
    const { size, mtimeMs } = fs.statSync(target)
    if (Date.now() - mtimeMs > lifetime) fs.unlinkSync(target)
    else records.push({ target, size, started: mtimeMs })
  }
  return records.sort((a, b) => b.started - a.started)
}

export function startCleanup(home) {
  history(home)
  setInterval(() => history(home), 3600000).unref()
}

export function shutdown() {
  stopping = true
  for (const job of active.values()) job.stop('cancelled')
}

function login(command) {
  const shell = os.userInfo().shell || '/bin/sh'
  const env = {}
  for (const key of ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_CTYPE', 'TMPDIR']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  env.SHELL = shell
  env.PATH = [env.PATH, path.join(os.homedir(), '.local/share/mise/shims'),
    path.join(os.homedir(), '.local/bin'), path.join(os.homedir(), 'Library/pnpm'),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':')
  return { argv: [shell, '-lc', command], env }
}

function launch(c, record, { argv, env }, dir, timeoutMs) {
  const target = file(c.home, record.job)
  fs.writeFileSync(target, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true })
  const child = spawn(argv[0], argv.slice(1), {
    cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe']
  })
  const events = new EventEmitter()
  let reason, drain, failed = false
  function killGroup() {
    if (!child.pid) return
    try { process.kill(-child.pid, 'SIGKILL') } catch (e) {
      if (e.code !== 'ESRCH') failed = true
    }
  }
  // 脱离进程组的子进程可能仍持有管道，不能无限等待 close。
  function finishPipes() {
    drain ??= setTimeout(() => {
      for (const stream of [child.stdout, child.stderr]) {
        if (!stream.destroyed) {
          record.truncated = true
          stream.destroy()
        }
      }
    }, 500)
  }
  function stop(state) {
    if (reason || child.exitCode !== null || child.signalCode !== null) return
    reason = state
    killGroup()
    finishPipes()
  }
  const timer = setTimeout(() => stop('timeout'), timeoutMs)
  active.set(c.root, { record, stop, events })
  for (const key of ['stdout', 'stderr']) {
    const stream = child[key]
    let remaining = maxLog
    stream.setEncoding('utf8')
    stream.on('data', text => {
      if (remaining) {
        const bytes = Buffer.byteLength(text)
        if (bytes <= remaining) {
          record[key] += text
          remaining -= bytes
          return
        }
        const buf = Buffer.from(text)
        while (remaining && (buf[remaining] & 0xc0) === 0x80) remaining--
        record[key] += buf.toString('utf8', 0, remaining)
        text = buf.toString('utf8', remaining)
        remaining = 0
      }
      record.truncated = true
      const tail = key + 'Tail'
      record[tail] = ((record[tail] ?? '') + text).slice(-4096).replace(/^[\udc00-\udfff]/, '')
    })
    stream.on('error', () => stop('failed'))
  }
  child.on('error', () => { failed = true })
  // 主进程退出时也清掉继承管道的后台子进程。
  child.once('exit', () => {
    clearTimeout(timer)
    killGroup()
    finishPipes()
  })
  child.once('close', (exit, signal) => {
    clearTimeout(timer)
    clearTimeout(drain)
    active.delete(c.root)
    record.status = reason ?? (failed ? 'failed' : 'exited')
    record.exit = failed ? null : exit
    record.signal = signal
    try { saveJSON(target, record) } catch { record.status = 'unknown' }
    events.emit('done')
  })
  return events
}

function chunk(text, offset = 0) {
  check(offset <= text.length && !/[\udc00-\udfff]/.test(text.charAt(offset)), '日志偏移无效')
  return text.slice(offset, offset + page).replace(/[\ud800-\udbff]$/, '')
}

export async function jobRequest(c, request) {
  const { op, job, command, cwd, timeoutMs = 300000, waitMs = op === 'wait' ? 0 : 500,
    stdoutOffset = 0, stderrOffset = 0 } = request
  if (op === 'jobs') {
    const jobs = []
    for (const { target } of history(c.home)) {
      const { peer, root, mirror, command, started, job, status, exit, signal } = JSON.parse(fs.readFileSync(target, 'utf8'))
      if (peer !== c.peer || root !== c.root || mirror !== c.mirror) continue
      const live = active.get(root)?.record.job === job
      jobs.push({ job, command, started, exit, signal, status: !live && status === 'running' ? 'unknown' : status })
    }
    return { jobs }
  }
  validateJob(request)
  const target = file(c.home, job)
  const digest = hash(JSON.stringify([command, cwd, timeoutMs]))
  let record
  if (fs.existsSync(target)) {
    record = JSON.parse(fs.readFileSync(target, 'utf8'))
    check(record.peer === c.peer && record.mirror === c.mirror && record.root === c.root, '无权读取该任务', 'forbidden')
    if (op === 'exec') check(record.digest === digest, '任务 ID 已被其他命令使用', 'conflict')
  } else {
    check(op === 'exec' && Math.abs(Date.now() - Number(job.slice(0, 13))) <= 60000,
      '任务不存在或已过期，请先检查源电脑', 'not_found')
    check(!stopping && !busy(c) && active.size < 4, '源电脑正在执行其他任务', 'busy')
    const records = history(c.home)
    let bytes = records.reduce((sum, r) => sum + r.size, 0)
    while (records.length >= 256 || bytes > 128 << 20) {
      const oldest = records.pop()
      check(Date.now() - oldest.started > 120000, '任务历史已满，请稍后再试', 'busy')
      fs.unlinkSync(oldest.target)
      bytes -= oldest.size
    }
    const dir = cwd ? path.join(c.root, cwd) : c.root
    check(fs.existsSync(dir) && fs.realpathSync(dir) === dir && fs.statSync(dir).isDirectory(), '命令目录无效或经过链接')
    record = { peer: c.peer, root: c.root, mirror: c.mirror, command, job, digest, started: Date.now(),
      status: 'running', stdout: '', stderr: '', exit: null, signal: null, truncated: false }
    launch(c, record, login(command), dir, timeoutMs)
  }
  const live = active.get(c.root)
  if (live?.record.job === job) {
    record = live.record
    if (op === 'cancel') live.stop('cancelled')
    if (waitMs) {
      check(live.events.listenerCount('done') < 8, '等待者过多', 'busy')
      await once(live.events, 'done', { signal: AbortSignal.timeout(waitMs) }).catch(e => {
        if (e.name !== 'AbortError') throw e
      })
    }
  } else if (record.status === 'running') record.status = 'unknown'
  const stdout = chunk(record.stdout, stdoutOffset), stderr = chunk(record.stderr, stderrOffset)
  const next = { stdoutOffset: stdoutOffset + stdout.length, stderrOffset: stderrOffset + stderr.length }
  const more = next.stdoutOffset < record.stdout.length || next.stderrOffset < record.stderr.length
  const { status, exit, signal, truncated, started } = record
  const tail = key => record[key + 'Tail'] ?? (record[key].length > page
    ? record[key].slice(-4096).replace(/^[\udc00-\udfff]/, '') : '')
  const stdoutTail = tail('stdout'), stderrTail = tail('stderr')
  return { command: record.command, job, started, status, exit, signal, stdout, stderr, next, more, truncated, stdoutTail, stderrTail }
}
