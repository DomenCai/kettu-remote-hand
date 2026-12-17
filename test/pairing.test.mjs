import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fixture, pair, read, service, temporary, until } from './assistants.mjs'

test('认领窗口、令牌重置、认证边界和状态权限', async t => {
  const s = await service(path.join(temporary(t), 'one'))
  t.after(() => s.stop())
  await s.start()
  await s.api('claim', { token: s.token }, 'forbidden')
  assert.equal(s.setup().apiUrl, s.url)
  const { device } = await s.claim()
  assert.match(device.id, /^[a-f0-9]{32}$/)
  // 认领一次即关窗；再次安装重新开窗，新面板认领会替换旧令牌（重装插件后面板令牌会丢）。
  await s.api('claim', { token: 'b'.repeat(64) }, 'forbidden')
  s.setup()
  const fresh = await s.request({ op: 'claim', token: 'c'.repeat(64) }, {})
  assert.equal((await fresh.json()).value.device.id, device.id)
  assert.equal((await s.request({ op: 'overview' })).status, 403)
  await s.api('claim', { token: s.token }, 'forbidden')
  s.setup()
  await s.claim()
  assert.equal(read(s.home, 'state.json').includes(s.token), false)
  for (const [headers, url, method] of [[{}], [{ ...s.auth, Origin: '' }], [s.auth, '/'], [s.auth, '/v1', 'GET'],
    [{ Authorization: 'Bearer ' + '0'.repeat(64) }]]) {
    const r = await s.request({ op: 'overview' }, headers, url, method)
    assert.equal(r.status, 403)
    assert.equal(await r.text(), '{"error":"denied"}')
  }
  s.setup('--reset-panel')
  assert.equal((await s.request({ op: 'overview' })).status, 403)
  await s.api('claim', { token: 'a'.repeat(64) })
  assert.equal(fs.statSync(s.home).mode & 0o777, 0o700)
  for (const name of fs.readdirSync(s.home)) assert.equal(fs.statSync(path.join(s.home, name)).mode & 0o777, 0o600)
})

test('四步配对、防篡改、项目授权、实时改档、撤销和忘记', async t => {
  const f = await fixture(t)
  const { hand, brain, repo, dir } = f
  const peer = hand.device.id
  const access = { level: 'projects', projects: [{ root: repo, exec: false }] }
  await hand.api('pairStart', { hostId: 'brain-host' }, 'invalid')
  await pair(f, access, true)
  await hand.api('pairStart', { hostId: 'brain-host', level: 'full' }, 'invalid')
  assert.deepEqual(await brain.api('peerProjects', { peer }), access)
  await brain.api('mirrorCreate', { peer, handRoot: dir }, 'forbidden')
  const { mirror } = await brain.api('mirrorCreate', { peer, handRoot: repo })
  assert.equal(mirror.state, 'creating')
  await until(async () => (await brain.api('overview')).mirrors[0].state === 'ready')
  const exec = cwd => brain.tool(mirror.root, 'exec', { command: 'pwd', cwd, waitMs: 5000 })
  assert.throws(() => exec(), /forbidden/)
  await hand.api('grant', { peer: brain.device.id, level: 'full' })
  assert.equal((await brain.api('check', { peer })).level, 'full')
  // 完全信任时，源电脑面板上报的项目列表只留 Git 根目录，镜像端经自检取回。
  assert.deepEqual((await hand.api('knownProjects', { roots: [repo, dir, '/nope', 'relative'] })).known, [repo])
  assert.deepEqual((await brain.api('peerProjects', { peer })).known, [repo])
  assert.equal(exec().stdout.trim(), repo)
  fs.symlinkSync(dir, path.join(repo, 'outside'))
  assert.throws(() => exec('outside'), /链接/)
  assert.throws(() => exec('../'), /目录/)
  await hand.api('grant', { peer: brain.device.id, ...access })
  assert.throws(() => exec(), /forbidden/)
  await hand.api('revoke', { peer: brain.device.id })
  assert.throws(() => brain.tool(mirror.root, 'status'), /revoked/)
  await brain.api('peerProjects', { peer }, 'revoked')
  assert.equal((await brain.api('check', { peer })).ok, false)
  await brain.api('forget', { peer })
  assert.equal((await brain.api('overview')).mirrors[0].state, 'error')
  assert.equal(read(mirror.root, 'a'), 'base\n')
})
test('隧道拒绝重放包和跨请求复用的响应', async t => {
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  const f = await fixture(t)
  await pair(f)
  const { brain, hand } = f
  const peer = hand.device.id
  let packet, response
  const send = body => fetch('http://127.0.0.1:' + hand.port, { method: 'POST', body })
  const proxy = createServer(async (req, res) => {
    const chunks = []
    for await (const part of req) chunks.push(part)
    if (!packet) {
      packet = Buffer.concat(chunks)
      response = Buffer.from(await (await send(packet)).arrayBuffer())
    }
    res.end(response)
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => proxy.close())
  await brain.api('tunnel', { peer, localPort: proxy.address().port })
  assert.equal((await brain.api('check', { peer })).ok, true)
  assert.equal((await send(packet)).status, 403)
  assert.equal((await brain.api('check', { peer })).ok, false)
  await brain.api('tunnel', { peer, localPort: null })
  await brain.api('peerProjects', { peer }, 'offline')
})
