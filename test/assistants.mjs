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
