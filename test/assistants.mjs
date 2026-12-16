import http from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const cli = path.join(root, 'src/cli.mjs')
const env = home => ({ ...process.env, REMOTE_HAND_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' })
function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@localhost', ...args],
    { cwd, env: env(cwd), encoding: 'utf8' }).trim()
}

async function port() {
  const socket = net.createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const n = socket.address().port
  socket.close()
  return n
}

function processAt(t, cwd, home, cmd, args, extra = {}) {
  const child = spawn(cmd, args, { cwd, env: { ...env(home), ...extra }, stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      const exit = once(child, 'exit')
      child.kill()
      await exit
    }
  })
  return { child, lines: createInterface({ input: child.stdout })[Symbol.asyncIterator]() }
}

function cliAt(entry, home, cwd, ...args) {
  return JSON.parse(execFileSync(process.execPath, [entry, ...args], { cwd, env: env(home), encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'] }))
}

async function fixture(t, names, entry = cli) {
  const tmp = fs.realpathSync(fs.mkdtempSync('/tmp/krh-'))
  const hand = path.join(tmp, 'hand'), brain = path.join(tmp, 'brain')
  const h = await port(), b = await port(), api = await port()
  const repo = name => path.join(tmp, name)
  const main = name => path.join(tmp, 'mirrors', name, 'main')
  const setup = (home, ...args) => cliAt(entry, home, tmp, ...args)
  setup(hand, 'init', 'hand', h, b)
  setup(brain, 'init', 'brain', b, h)
  for (const name of names) {
    fs.mkdirSync(repo(name))
    git(repo(name), 'init', '-b', 'main')
    fs.writeFileSync(path.join(repo(name), 'a'), name)
    git(repo(name), 'add', 'a')
    git(repo(name), 'commit', '-m', 'initial')
    const { keyFile } = setup(hand, 'bind', name, repo(name))
    fs.copyFileSync(keyFile, path.join(brain, path.basename(keyFile)))
    setup(brain, 'bind', name, main(name))
  }
  setup(hand, 'allow', names[0], 'pwd', '/bin/pwd')
  const { apiUrl, tokenFile } = setup(hand, 'panel', api)
  const token = fs.readFileSync(tokenFile, 'utf8')
  async function http(data, auth = token) {
    const res = await fetch(apiUrl + '/v1', { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: 'Bearer ' + auth }, body: JSON.stringify(data) })
    const output = await res.text()
    assert.ok(!output.includes(token))
    const result = JSON.parse(output)
    if (result.error) throw Error(result.error)
    return result.value
  }
  async function serve(home, extra) {
    const { child, lines } = processAt(t, tmp, home, process.execPath, [entry, 'serve'], extra)
    assert.match((await lines.next()).value, /^ready /)
    return async () => {
      const exit = once(child, 'exit')
      child.kill()
      await exit
    }
  }
  const stopHand = await serve(hand)
  const stopBrain = await serve(brain)
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const settings = { apiUrl, apiToken: token, local: String(b), remote: String(h), host: 'mini' }
  return { tmp, hand, brain, repo, main, http, serve, stopHand, stopBrain, setup, settings }
}

export { root, cli, env, git, port, processAt, fixture }

export async function pair(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync('/tmp/krhp-'))
  const read = name => fs.readFileSync(name, 'utf8')
  const packets = []
  const h = await port(), b = await port()
  const bridge = async target => {
    const proxy = http.createServer(async (req, res) => {
      const drop = proxy.drop
      proxy.drop = false
      const data = []
      for await (const part of req) data.push(part)
      packets.push(Buffer.concat(data))
      try {
        const reply = await fetch('http://127.0.0.1:' + target, { method: 'POST', headers: { Connection: 'close' }, body: packets.at(-1) })
        const bytes = Buffer.from(await reply.arrayBuffer())
        packets.push(bytes)
        if (drop) res.destroy()
        else res.writeHead(reply.status).end(bytes)
      } catch { res.destroy() }
    }).listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    t.after(() => proxy.close())
    return proxy
  }
  const forward = await bridge(h), reverse = await bridge(b)
  const side = async (role, listen, proxy) => {
    const home = path.join(tmp, role), api = await port()
    const lock = path.join(home, 'serving')
    const run = (...args) => execFileSync(process.execPath, [cli, ...args], {
      cwd: tmp, env: { ...env(home), HOME: tmp }, encoding: 'utf8', stdio: 'pipe'
    })
    const setup = (...args) => run('setup', role, ...args)
    const stop = async () => {
      if (!fs.existsSync(lock)) return
      process.kill(Number(read(lock)), 'SIGTERM')
      for (let i = 0; i < 200 && fs.existsSync(lock); i++) await delay(20)
      assert.ok(!fs.existsSync(lock))
    }
    const start = () => setup('--ports', String(listen), String(proxy.address().port), String(api))
    const post = async (op, args = {}) => {
      const token = read(home + '/api.token')
      const response = await fetch('http://127.0.0.1:' + api + '/v1', { method: 'POST',
        headers: { Connection: 'close', Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ op, ...args }) })
      const output = await response.text()
      assert.ok(!output.includes(token))
      const { value, error } = JSON.parse(output)
      if (error) throw Error(error)
      return value
    }
    return { home, api, run, setup, start, stop, post, pid: () => read(lock), token: () => read(home + '/api.token') }
  }
  const hand = await side('hand', h, reverse), brain = await side('brain', b, forward)
  t.after(async () => {
    await Promise.all([hand.stop(), brain.stop()])
    fs.rmSync(tmp, { recursive: true })
  })
  function repo(name) {
    const root = path.join(tmp, name)
    fs.mkdirSync(root)
    git(root, 'init', '-b', 'main')
    fs.writeFileSync(root + '/a', name)
    git(root, 'add', 'a')
    git(root, 'commit', '-m', 'init')
    return root
  }
  return { hand, brain, tmp, forward, reverse, packets, repo }
}
