import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { pair, port } from './assistants.mjs'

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
