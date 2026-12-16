import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { cli, env, git, port } from './assistants.mjs'

async function pair(t) {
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

test('首次设置、双向认证、热绑定、项目授权、重启与增量配对', async t => {
  const { hand, brain, tmp, packets, repo, reverse } = await pair(t)
  const root = repo('demo')
  for (const side of [hand, brain]) {
    const output = side.start()
    const pid = side.pid()
    assert.ok(!output.includes(side.token()))
    assert.match(side.setup(), /已在运行/)
    assert.equal(side.pid(), pid)
    const info = await side.post('list')
    assert.ok(info.capabilities.includes('probe'))
    assert.deepEqual(info.projects, [])
  }
  assert.throws(() => hand.run('setup', 'brain'), /冲突/)
  const project = 'demo'
  await assert.rejects(hand.post('invite', { root, trustedExec: true }), /approve-root/)
  await assert.rejects(brain.post('invite', { root }), /Hand/)
  await assert.rejects(hand.post('exec', { project, command: 'pwd' }), /denied/)
  hand.setup('--approve-root', '~/demo/')
  assert.equal((await hand.post('list')).approvedRoot, root)
  const args = { root, project: '', trustedExec: true }
  const first = await hand.post('invite', args)
  const summary = await hand.post('list')
  assert.equal(summary.pendingInvites[0].project, project)
  assert.ok(!JSON.stringify(summary).includes(first.invite))
  await assert.rejects(hand.post('invite', args), /pending/)
  await hand.post('cancelInvite', { project })
  await assert.rejects(brain.post('join', { invite: first.invite }), /rejected/)
  const { invite, expiresAt } = await hand.post('invite', args)
  await assert.rejects(brain.post('join', { invite: invite.replace(String(expiresAt), '1000000000000') }), /expired/)
  await assert.rejects(brain.post('join', { invite, root }), /empty/)
  await assert.rejects(brain.post('join', { invite, trustedExec: true }), /invalid/)
  const main = path.join(tmp, 'Mirrors/demo/main')
  assert.deepEqual(await brain.post('join', { invite, root: '' }), { project, root: main })
  await assert.rejects(brain.post('join', { invite }), /duplicate/)
  await assert.rejects(hand.post('invite', { root, project: 'other' }), /overlapping/)
  const key = fs.readFileSync(hand.home + '/pair-demo.key')
  assert.ok(key.equals(fs.readFileSync(brain.home + '/pair-demo.key')))
  for (const bytes of packets) assert.ok(!bytes.includes(invite) && !bytes.includes(key) && !bytes.includes(key.toString('hex')))
  for (const side of [hand, brain]) {
    const probe = await side.post('probe', { project })
    assert.ok(probe.roundTrip && probe.trustedExec && probe.peerCapabilities.includes('exec'))
  }
  reverse.drop = true
  await assert.rejects(brain.post('probe', { project }), /reverse tunnel/)
  const { task } = await brain.post('prepare', { project, mode: 'persistent' })
  assert.equal(fs.readFileSync(main + '/a', 'utf8'), 'demo')
  const other = await hand.post('invite', { root: repo('second') })
  await assert.rejects(brain.post('join', { invite: other.invite, root: main + '/inside' }), /overlapping/)
  await brain.post('join', { invite: other.invite })
  assert.equal((await brain.post('probe', { project: 'second' })).trustedExec, false)
  const pid = hand.pid()
  hand.setup('--trust', 'second')
  assert.equal(hand.pid(), pid)
  assert.equal((await brain.post('probe', { project: 'second' })).trustedExec, true)
  hand.setup('--restart')
  brain.setup('--restart')
  assert.ok(key.equals(fs.readFileSync(hand.home + '/pair-demo.key')))
  assert.equal((await hand.post('status', { project, task })).task, task)
})

test('确认回包丢失可重新签发，提交回包丢失可重启恢复', async t => {
  const { hand, brain, repo, reverse, forward } = await pair(t)
  hand.start()
  brain.start()
  const root = repo('demo'), project = 'demo'
  const first = await hand.post('invite', { root })
  reverse.drop = true
  await assert.rejects(brain.post('join', { invite: first.invite }))
  assert.equal((await hand.post('list')).projects.length, 0)
  await assert.rejects(brain.post('recover', { project }))
  await hand.post('cancelInvite', { project })
  const next = await hand.post('invite', { root })
  forward.drop = true
  await assert.rejects(brain.post('join', { invite: next.invite }))
  assert.equal((await hand.post('list')).projects.length, 1)
  brain.setup('--restart')
  const info = await brain.post('list')
  assert.equal(info.projects.length, 0)
  assert.equal(info.pendingJoins.length, 2)
  const { id, root: original } = info.pendingJoins[0]
  fs.mkdirSync(original, { recursive: true })
  fs.writeFileSync(original + '/local', 'preserve')
  await assert.rejects(brain.post('recover', { project, id }), /empty/)
  await brain.post('recover', { project, id, root: '~/new/demo/main' })
  assert.equal(fs.readFileSync(original + '/local', 'utf8'), 'preserve')
  assert.ok((await brain.post('probe', { project })).roundTrip)
})

test('旧安装保留端口、关闭选项、项目密钥、命令和已有锁', async t => {
  const { hand, repo } = await pair(t)
  const root = repo('legacy')
  const p = await port(), remote = await port(), api = hand.api
  hand.run('init', 'hand', String(p), String(remote))
  hand.run('bind', 'legacy', root)
  hand.run('allow', 'legacy', 'pwd', '/bin/pwd')
  hand.run('panel', String(api))
  hand.run('auto', 'off')
  const config = hand.home + '/config.json'
  const read = () => fs.readFileSync(config, 'utf8')
  const before = read(), token = hand.token()
  const key = fs.readFileSync(hand.home + '/pair-legacy.key')
  for (const name of ['starting', 'serving', 'control.sock']) {
    const lock = path.join(hand.home, name)
    fs.writeFileSync(lock, 'reserved')
    assert.throws(() => hand.setup())
    assert.equal(fs.readFileSync(lock, 'utf8'), 'reserved')
    assert.equal(read(), before)
    fs.unlinkSync(lock)
  }
  assert.throws(() => hand.start(), /冲突/)
  assert.match(hand.setup(), /保持关闭/)
  assert.equal(read(), before)
  assert.equal((await hand.post('list')).projects[0].trustedExec, undefined)
  hand.setup('--trust', 'legacy')
  const expected = JSON.parse(before)
  expected.projects[0].trustedExec = true
  assert.deepEqual(JSON.parse(read()), expected)
  assert.ok(token === hand.token() && key.equals(fs.readFileSync(hand.home + '/pair-legacy.key')))
  await hand.stop()
  hand.run('panel', 'off')
  assert.throws(() => hand.setup(), /停用/)
  assert.ok(!fs.existsSync(hand.home + '/serving'))
})

test('错误票据、单向断线与对端离线不产生配置', async t => {
  const { hand, brain, repo, reverse } = await pair(t)
  hand.start()
  brain.start()
  const root = repo('demo')
  const { invite } = await hand.post('invite', { root })
  const wrong = invite.slice(0, -1) + (invite.endsWith('a') ? 'b' : 'a')
  await assert.rejects(brain.post('join', { invite: wrong }), /rejected/)
  await assert.rejects(brain.post('join', { invite, root: brain.home + '/mirror' }), /overlapping/)
  reverse.close()
  await assert.rejects(brain.post('join', { invite }), /connection failed/)
  assert.deepEqual((await hand.post('list')).projects, [])
  assert.deepEqual((await brain.post('list')).pendingJoins, [])
  await hand.stop()
  await assert.rejects(brain.post('join', { invite }), /connection failed/)
  assert.deepEqual((await brain.post('list')).projects, [])
})
