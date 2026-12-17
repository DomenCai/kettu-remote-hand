import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
const mcp = fileURLToPath(new URL('../src/mcp.mjs', import.meta.url))
export const write = (dir, name, content) => fs.writeFileSync(path.join(dir, name), content)
export const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8')
export const exists = (dir, name) => fs.existsSync(path.join(dir, name))
export const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=test', '-c',
  'user.email=test@localhost', ...args], { cwd, encoding: 'utf8',
  env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim()

async function port() {
  const s = net.createServer().listen(0, '127.0.0.1')
  await once(s, 'listening')
  const n = s.address().port
  s.close()
  return n
}

export async function until(fn) {
  for (let i = 0; i < 200; i++) {
    const result = await fn()
    if (result) return result
    await delay(50)
  }
  assert.fail('等待助手超时')
}

export function temporary(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync('/tmp/rh-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  return tmp
}

export async function service(dir) {
  fs.mkdirSync(dir)
  const home = path.join(dir, 'rh')
  const env = { ...process.env, HOME: dir, REMOTE_HAND_HOME: home, REMOTE_HAND_NO_LAUNCHD: '1',
    REMOTE_HAND_PORT: String(await port()), REMOTE_HAND_PANEL_PORT: String(await port()) }
  const url = 'http://127.0.0.1:' + env.REMOTE_HAND_PANEL_PORT
  const token = randomBytes(32).toString('hex')
  const auth = { Authorization: 'Bearer ' + token }
  let child
  async function start() {
    child = spawn(process.execPath, [cli, 'serve'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'inherit'] })
    await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => false)]).then(ok => assert.ok(ok))
  }
  async function stop(signal = 'SIGTERM') {
    if (!child || child.exitCode !== null || child.signalCode) return
    const exit = once(child, 'exit')
    child.kill(signal)
    await exit
  }
  function run(cwd, ...args) {
    try {
      return JSON.parse(execFileSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 << 20 }))
    } catch (e) {
      throw Error(e.stderr || e.message)
    }
  }
  const tool = (cwd, name, args = {}) => run(cwd, 'hand_' + name, JSON.stringify(args))
  function stdio(cwd, requests) {
    const input = requests.map((req, id) => JSON.stringify({ jsonrpc: '2.0', id, ...req })).join('\n') + '\n'
    const lines = execFileSync(process.execPath, [mcp], { cwd, env, input, encoding: 'utf8', maxBuffer: 32 << 20 })
    return lines.trim().split('\n').map(line => JSON.parse(line)).sort((a, b) => a.id - b.id).map(r => r.result)
  }
  function request(data, headers = auth, route = '/v1', method = 'POST') {
    return fetch(url + route, { method, headers: { 'Content-Type': 'application/json', ...headers },
      body: method === 'GET' ? undefined : JSON.stringify(data) })
  }
  async function api(op, args = {}, code) {
    const r = await request({ op, ...args }, op === 'claim' ? {} : auth)
    const text = await r.text()
    assert.equal(r.status, 200, text)
    const result = JSON.parse(text)
    assert.equal(result.code, code, text)
    return result.value
  }
  function setup(...flags) {
    return run(dir, 'setup', ...flags)
  }
  return { home, dir, token, auth, start, stop, port: Number(env.REMOTE_HAND_PORT), url, setup, api,
    request, run, tool, stdio, claim: () => api('claim', { token }) }
}

export async function fixture(t) {
  const dir = temporary(t)
  const hand = await service(path.join(dir, 'hand'))
  const brain = await service(path.join(dir, 'brain'))
  const repo = path.join(dir, 'project')
  fs.mkdirSync(repo)
  git(repo, 'init', '-q')
  write(repo, 'a', 'base\n')
  git(repo, 'add', 'a')
  git(repo, 'commit', '-qm', 'init')
  for (const s of [hand, brain]) {
    t.after(() => s.stop())
    await s.start()
    s.setup()
    s.device = (await s.claim()).device
  }
  return { hand, brain, repo, dir }
}

export async function pair({ hand, brain }, access = { level: 'full' }, tamper = false) {
  const h = { hostId: 'brain-host', hostName: 'brain' }, b = { hostId: 'hand-host' }
  const m1 = await hand.api('pairStart', { ...h, ...access })
  // 模拟宿主中转时重新序列化对象。
  m1.message = Object.fromEntries(Object.entries(m1.message).reverse())
  const m2 = await brain.api('pairAccept', { ...b, ...m1 })
  if (tamper) {
    const bad = structuredClone(m2)
    bad.message.reply.port++
    await hand.api('pairComplete', { ...h, ...bad }, 'invalid')
  }
  const { message, peer } = await hand.api('pairComplete', { ...h, ...m2 })
  assert.equal(peer.id, brain.device.id)
  if (tamper) {
    const bad = structuredClone(message)
    bad.access.level = 'full'
    await brain.api('pairConfirm', { ...b, message: bad }, 'invalid')
  }
  const result = await brain.api('pairConfirm', { ...b, message })
  assert.equal(result.peer.id, hand.device.id)
  assert.deepEqual(result.peer.received, access)
  await brain.api('tunnel', { peer: hand.device.id, localPort: hand.port })
  return result.peer
}
