import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { once, EventEmitter } from 'node:events'
import { check, hash } from './files.mjs'
import { saveJSON } from './state.mjs'

const active = new Map()
const pattern = /^\d{13}-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const maxLog = 2 << 20
const page = 16384
const lifetime = 86400000
const isJob = id => typeof id === 'string' && pattern.test(id)
const file = (home, id) => path.join(home, id + '.job')
export const busy = c => active.has(c.root)
let stopping = false

export function validateJob({ op, job, command, cwd, timeoutMs, waitMs, stdoutOffset, stderrOffset }) {
  check(isJob(job), 'invalid job')
  if (op === 'exec') {
    check(typeof command === 'string' && command.trim() && !command.includes('\0') &&
      Buffer.byteLength(command) <= 32768, 'invalid command')
    check(cwd === undefined || (typeof cwd === 'string' && cwd.length <= 500 &&
      !/[\\\x00-\x1f]/.test(cwd) && cwd.split('/').every(p => p && p !== '..' && p !== '.')), 'invalid cwd')
  }
  for (const [value, min, max] of [[timeoutMs, 1, 1800000], [waitMs, 0, 5000],
    [stdoutOffset, 0, maxLog], [stderrOffset, 0, maxLog]]) {
    check(value === undefined || (Number.isInteger(value) && value >= min && value <= max), 'invalid duration or offset')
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
  const target = record.job && file(c.home, record.job)
  if (target) fs.writeFileSync(target, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true })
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
    const limit = target ? maxLog : 65536
    let remaining = limit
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
    if (target) {
      try { saveJSON(target, record) } catch { record.status = 'unknown' }
    }
    events.emit('done')
  })
  return events
}

function chunk(text, offset = 0) {
  check(offset <= text.length && !/[\udc00-\udfff]/.test(text.charAt(offset)), 'invalid log offset')
  return text.slice(offset, offset + page).replace(/[\ud800-\udbff]$/, '')
}

export async function jobRequest(c, request, verify) {
  const { task, op, job, command, cwd, timeoutMs = 300000, waitMs = op === 'wait' ? 0 : 500,
    stdoutOffset = 0, stderrOffset = 0 } = request
  if (op === 'run') {
    check(typeof command === 'string' && Object.hasOwn(c.commands ?? {}, command), 'command denied')
    const argv = c.commands[command]
    check(Array.isArray(argv) && argv.length && argv.every(s => typeof s === 'string') &&
      path.isAbsolute(argv[0]), 'bad command config')
    check(!stopping && !busy(c) && active.size < 4, 'Hand busy, check running job')
    verify()
    const result = { stdout: '', stderr: '' }
    const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' }
    await once(launch(c, result, { argv, env }, c.root, 15000), 'done')
    check(result.status === 'exited', 'command failed or timed out, check Hand before retrying')
    const { exit, signal, stdout, stderr } = result
    if (result.truncated) return result
    return { exit, signal, stdout, stderr }
  }
  check(c.role === 'hand' && c.trustedExec === true, 'trusted execution disabled, configure trust on Hand')
  if (op === 'jobs') {
    const jobs = []
    for (const { target } of history(c.home)) {
      const { project, root, task: owner, started, job, status, exit, signal } = JSON.parse(fs.readFileSync(target, 'utf8'))
      if (project !== c.project || root !== c.root || owner !== task) continue
      const live = active.get(root)?.record.job === job
      jobs.push({ job, started, exit, signal, status: !live && status === 'running' ? 'unknown' : status })
    }
    return { task, jobs }
  }
  check(isJob(job), 'invalid job')
  const target = file(c.home, job)
  const digest = hash(JSON.stringify([command, cwd, timeoutMs]))
  let record
  if (fs.existsSync(target)) {
    record = JSON.parse(fs.readFileSync(target, 'utf8'))
    check(record.project === c.project && record.task === task && record.root === c.root, 'wrong job owner')
    if (op === 'exec') check(record.digest === digest, 'job already used for another command')
  } else {
    check(op === 'exec' && Math.abs(Date.now() - Number(job.slice(0, 13))) <= 60000,
      'unknown or expired job, check Hand before any new execution')
    check(!stopping && !busy(c) && active.size < 4, 'Hand busy, check running job')
    const records = history(c.home)
    let bytes = records.reduce((sum, r) => sum + r.size, 0)
    while (records.length >= 256 || bytes > 128 << 20) {
      const oldest = records.pop()
      check(Date.now() - oldest.started > 120000, 'job history full, try later')
      fs.unlinkSync(oldest.target)
      bytes -= oldest.size
    }
    const dir = cwd ? path.join(c.root, cwd) : c.root
    check(fs.realpathSync(dir) === dir && fs.statSync(dir).isDirectory(), 'invalid cwd')
    verify()
    record = { project: c.project, root: c.root, task, job, digest, started: Date.now(),
      status: 'running', stdout: '', stderr: '', exit: null, signal: null, truncated: false }
    launch(c, record, login(command), dir, timeoutMs)
  }
  const live = active.get(c.root)
  if (live?.record.job === job) {
    record = live.record
    if (op === 'cancel') live.stop('cancelled')
    if (waitMs) {
      check(live.events.listenerCount('done') < 8, 'too many waiters')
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
    ? record[key].slice(-4096).replace(/^[\udc00-\udfff]/, '') : undefined)
  const stdoutTail = tail('stdout'), stderrTail = tail('stderr')
  return { task, job, started, status, exit, signal, stdout, stderr, next, more, truncated, stdoutTail, stderrTail }
}
