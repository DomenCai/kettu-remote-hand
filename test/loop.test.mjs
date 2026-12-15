import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const cli = path.join(root, 'src/cli.mjs')
const spec = JSON.parse(fs.readFileSync(path.join(root, 'mcp.json'))).mcpServers['remote-hand']
const env = home => ({ ...process.env, REMOTE_HAND_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' })
function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@localhost', ...args],
    { cwd, env: env(''), encoding: 'utf8' }).trim()
}

async function port() {
  const socket = net.createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const n = socket.address().port
  socket.close()
  return n
}

function processAt(t, cwd, home, cmd, args) {
  const child = spawn(cmd, args, { cwd, env: env(home), stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      const exit = once(child, 'exit')
      child.kill()
      await exit
    }
  })
  return { child, lines: createInterface({ input: child.stdout })[Symbol.asyncIterator]() }
}

async function start(t, home, config, key) {
  fs.mkdirSync(home, { mode: 0o700 })
  fs.writeFileSync(path.join(home, 'pair.key'), key, { mode: 0o600 })
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config))
  const { lines } = processAt(t, root, home, process.execPath, [cli, 'serve'])
  assert.equal((await lines.next()).value, 'ready ' + config.role + ' ' + config.port)
}

async function mcp(t, home, cwd) {
  const { child, lines } = processAt(t, cwd, home, spec.command, spec.args.map(a => a.replace('$' + '{PLUGIN_ROOT}', root)))
  let id = 0
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, id: ++id, params }) + '\n')
    const answer = JSON.parse((await lines.next()).value)
    assert.equal(answer.id, id)
    assert.ok(!answer.error)
    return answer.result
  }
  assert.equal((await rpc('initialize', { protocolVersion: '2025-06-18' })).protocolVersion, '2025-06-18')
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  assert.equal((await rpc('tools/list')).tools.length, 5)
  return async (op, args = {}) => {
    const res = await rpc('tools/call', { name: 'hand_' + op, arguments: args })
    if (res.isError) throw Error(res.content[0].text)
    return JSON.parse(res.content[0].text)
  }
}

test('real Hand / Brain / stdio MCP', { timeout: 30000 }, async t => {
  const tmp = fs.realpathSync(fs.mkdtempSync('/tmp/krh-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const hand = path.join(tmp, 'hand')
  const brain = path.join(tmp, 'brain')
  const project = path.join(tmp, 'repo')
  const main = path.join(tmp, 'demo/main')
  const file = name => path.join(project, name)
  const put = (name, text) => fs.writeFileSync(file(name), text)
  const get = name => fs.readFileSync(file(name), 'utf8')
  fs.mkdirSync(project)
  git(project, 'init', '-b', 'main')
  put('a', 'committed\n')
  put('b', 'original')
  put('.env.dev', 'excluded')
  put('private.key', 'excluded')
  put('.gitignore', 'temp*\n')
  git(project, 'add', 'a', 'b', '.env.dev', '.gitignore')
  git(project, 'commit', '-m', 'initial')
  put('a', 'staged\n')
  git(project, 'add', 'a')
  put('a', 'dirty\n')
  put('untracked', 'mine')
  put('temp.txt', 'ignored')
  put('binary', Buffer.from([0, 255]))
  fs.mkdirSync(file('node_modules'))
  put('node_modules/m', 'dependency')
  fs.symlinkSync('a', file('link'))
  const index = fs.readFileSync(file('.git/index'))
  const key = randomBytes(32)
  const h = await port(), b = await port()
  const config = { project: 'demo', role: 'hand', root: project, port: h, peerPort: b,
    commands: { pwd: ['/bin/pwd'] } }
  await start(t, hand, config, key)
  await start(t, brain, { project: 'demo', role: 'brain', root: main, port: b, peerPort: h }, key)
  const handCall = await mcp(t, hand, project)
  const brainCall = await mcp(t, brain, main)
  const one = await handCall('prepare')
  const two = await brainCall('prepare')
  assert.equal(one.main, main)
  assert.notEqual(one.path, two.path)
  assert.equal(git(main, 'remote'), '')
  assert.equal(git(main, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 3)
  assert.deepEqual(fs.readdirSync(one.path).sort(), ['.git', 'a', 'b', 'untracked'])
  assert.equal(git(one.path, 'status', '--porcelain'), '')
  assert.equal(git(one.path, 'show', 'HEAD:a'), 'dirty')
  const first = await mcp(t, brain, one.path)
  const second = await mcp(t, brain, two.path)
  const cliStatus = execFileSync(process.execPath, [cli, 'status'], { cwd: two.path, env: env(brain) })
  assert.deepEqual(JSON.parse(cliStatus).changes, [])
  const edit = (name, text) => fs.writeFileSync(path.join(one.path, name), text)
  const apply = (...paths) => first('apply', { paths })
  const bad = await mcp(t, brain, tmp)
  await assert.rejects(bad('prepare'), /root/)
  await assert.rejects(bad('run', { command: 'pwd' }), /cwd/)
  await assert.rejects(first('status', { task: two.task }), /cwd/)
  await assert.rejects(first('run', { command: 'pwd', cwd: project }), /arguments/)
  await assert.rejects(first('run', { command: 'sh' }), /denied/)
  await assert.rejects(first('run', { command: 'pwd', argv: ['x'] }), /arguments/)
  assert.equal((await first('run', { command: 'pwd' })).stdout.trim(), project)
  for (const name of ['../a', '/tmp/x', '.git/config', 'a/../../b', '.env', 'private.key', 'node_modules/m'])
    await assert.rejects(apply(name), /paths/)
  edit('a', 'one\n')
  edit('b', 'wait')
  assert.equal(fs.readFileSync(path.join(two.path, 'a'), 'utf8'), 'dirty\n')
  assert.equal((await first('status')).changes.length, 2)
  const diff = await handCall('diff', { task: one.task, paths: ['a'] })
  assert.match(diff.changes[0].patch, /-dirty\n\+one/)
  assert.deepEqual((await apply('a')).written, ['a'])
  assert.equal(get('a'), 'one\n')
  assert.equal(get('b'), 'original')
  edit('a', 'again\n')
  await apply('a')
  assert.equal(get('a'), 'again\n')
  put('b', 'local')
  edit('new', 'created')
  await assert.rejects(apply('new', 'b'), /conflict/)
  assert.ok(!fs.existsSync(file('new')))
  assert.equal(get('b'), 'local')
  await handCall('apply', { task: one.task, paths: ['new'] })
  assert.equal(get('new'), 'created')
  fs.unlinkSync(path.join(one.path, 'new'))
  await assert.rejects(apply('new'), /deletion unsupported/)
  assert.equal(get('new'), 'created')
  edit('new', 'created')
  edit('same', 'identical')
  put('same', 'identical')
  assert.deepEqual((await apply('same')).written, [])
  edit('same', 'updated')
  await apply('same')
  assert.equal(get('same'), 'updated')
  fs.chmodSync(path.join(one.path, 'new'), 0o755)
  await assert.rejects(apply('new'), /mode unsupported/)
  fs.chmodSync(path.join(one.path, 'new'), 0o644)
  edit('temp2', 'ignored')
  await assert.rejects(apply('temp2'), /ignored/)
  edit('link', 'unsafe')
  await assert.rejects(apply('link'), /unsupported file/)
  fs.unlinkSync(path.join(one.path, 'link'))
  fs.symlinkSync(tmp, file('escape'))
  fs.mkdirSync(path.join(one.path, 'escape'))
  edit('escape/file', 'unsafe')
  await assert.rejects(apply('escape/file'), /unsafe|git failed/)
  assert.ok(!fs.existsSync(path.join(tmp, 'file')))
  fs.symlinkSync(file('a'), path.join(one.path, 'bad'))
  await assert.rejects(apply('bad'), /unsupported file/)
  fs.unlinkSync(path.join(one.path, 'bad'))
  edit('untracked', 'winner1')
  fs.writeFileSync(path.join(two.path, 'untracked'), 'winner2')
  const race = await Promise.allSettled([apply('untracked'), second('apply', { paths: ['untracked'] })])
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1)
  assert.match(race.find(r => r.status === 'rejected').reason.message, /conflict/)
  assert.match(get('untracked'), /^winner[12]$/)
  assert.deepEqual(fs.readFileSync(file('.git/index')), index)
  git(two.path, 'switch', '-q', '-c', 'other')
  await assert.rejects(second('apply', { paths: ['b'] }), /mirror HEAD/)
  git(project, 'symbolic-ref', 'HEAD', 'refs/heads/other')
  git(project, 'update-ref', 'HEAD', 'main')
  await assert.rejects(apply('a'), /branch drift/)
  assert.equal(get('a'), 'again\n')
  assert.equal(git(project, 'show', ':a'), 'staged')
  for (const [id, pair] of [['demo', randomBytes(32)], ['different', key]]) {
    const wrong = path.join(tmp, id + '-bad')
    const otherMain = path.join(tmp, id + '-bad-repo/main')
    await start(t, wrong, { role: 'brain', project: id, root: otherMain, port: await port(), peerPort: h }, pair)
    await assert.rejects((await mcp(t, wrong, otherMain))('prepare'), /rejected/)
  }
})
