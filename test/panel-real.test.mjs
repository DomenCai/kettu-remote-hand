// 面板对真实助手的联调：两个真实助手进程 + 两个 vm 面板，经假 Kettu 宿主转交配对消息和隧道。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { service, temporary, git, write, read, until } from './assistants.mjs'
import { computer, settle, validate } from './panel-harness.mjs'

function real(s) {
  return {
    async fetch(url, init) {
      assert.equal(url, s.url + '/v1')
      const r = await fetch(url, { method: init.method, headers: init.headers, body: init.body, signal: AbortSignal.timeout(init.timeoutMs) })
      return { status: r.status, body: await r.text() }
    }
  }
}

test('面板驱动真实助手：认领、配对、隧道、建镜像、每轮结束写回和全部视图', async t => {
  const dir = temporary(t)
  const hand = await service(path.join(dir, 'hand'))
  const brain = await service(path.join(dir, 'brain'))
  const repo = path.join(dir, 'hand', 'project')
  fs.mkdirSync(repo)
  git(repo, 'init', '-q')
  write(repo, 'a.txt', 'base\n')
  git(repo, 'add', 'a.txt')
  git(repo, 'commit', '-qm', 'init')
  for (const s of [hand, brain]) {
    t.after(() => s.stop())
    await s.start()
    s.setup()
  }

  const bus = new Map()
  // 同一台机器上，隧道的本机端口直接就是对端助手的隧道端口。
  const book = computer('hand-host', 'Book', bus, { apiUrl: hand.url, helper: real(hand) })
  const mini = computer('brain-host', 'Mini', bus, { apiUrl: brain.url, helper: real(brain), forward: (_, port) => port })
  book.start()
  mini.start()
  await until(() => book.storage.token && mini.storage.token)
  // 助手只认面板认领的令牌，查询时用它。
  const overview = async () => (await (await brain.request({ op: 'overview' }, { Authorization: 'Bearer ' + mini.storage.token })).json()).value

  const r = await book.act('pair', 'pair', { values: { host: 'brain-host', level: 'full', projects: '', exec: false } })
  assert.equal(r.error, undefined)
  // 镜像端完成配对、开隧道、登记端口并自检通过。
  const ready = await until(async () => {
    const o = await overview()
    const p = o.peers[0]
    return p?.received && p.tunnelPort === hand.port && p.check?.ok ? p : null
  })
  assert.equal(ready.received.level, 'full')
  await until(() => book.storage.pairing?.state === 'done')
  assert.equal(mini.tunnels.length, 1)

  const home = await mini.data('home')
  assert.equal(home.rows.find(r => r.id === 'peer.' + ready.id).badges[0].text, '已连接')
  validate('peer', await mini.data('peer', { peer: ready.id }))

  // 接手项目：建镜像，等首次拉取完成。
  const take = await mini.act('take', 'take', { values: { peer: ready.id, handRoot: repo, name: '' } })
  assert.equal(take.error, undefined)
  const id = take.open.params.mirror
  const mirror = await until(async () => {
    const o = await overview()
    const m = o.mirrors.find(m => m.id === id)
    return m?.state === 'ready' ? m : null
  })
  assert.equal(read(mirror.root, 'a.txt'), 'base\n')
  // 镜像目录用源电脑在 Kettu 里的电脑名，不用它的主机名。
  assert.equal(path.basename(path.dirname(mirror.root)), 'Book')
  assert.ok(fs.existsSync(path.join(mirror.root, 'CLAUDE.local.md')))

  // 镜像里改文件，一轮结束后自动写回源电脑。
  write(mirror.root, 'a.txt', 'from mirror\n')
  write(mirror.root, 'b.txt', 'new\n')
  mini.on('session.turnEnded', { session: { project: mirror.root } })
  await until(() => fs.existsSync(path.join(repo, 'b.txt')) && read(repo, 'a.txt') === 'from mirror\n')

  // 源电脑改动，会话开始时拉到镜像。
  write(repo, 'c.txt', 'from hand\n')
  mini.on('session.started', { session: { project: mirror.root } })
  await until(() => fs.existsSync(path.join(mirror.root, 'c.txt')))

  // 用真实数据渲染全部镜像视图。
  const detail = await mini.data('mirror', { mirror: id })
  assert.equal(detail.badges[0].text, '就绪')
  const log = await mini.data('log', { mirror: id })
  assert.ok(log.rows.length >= 2)
  validate('entry', await mini.data('entry', log.rows[0].actions[0].open.params))
  validate('changes', await mini.data('changes', { mirror: id }))
  validate('jobs', await mini.data('jobs', { mirror: id }))
  validate('home', await book.data('home'))

  // 源电脑改为按项目授权：对方收到通知后自检并取回新权限。
  const g = await book.act('grant', 'grant', { params: { peer: (await book.data('home')).rows.find(r => r.id.startsWith('peer.')).id.slice(5) }, values: { level: 'projects', projects: repo, exec: false } })
  assert.equal(g.error, undefined)
  await until(async () => {
    const o = await overview()
    return o.peers[0].received?.level === 'projects'
  })
  await settle()

  // 「本机」一行用 Kettu 里的电脑名，不用主机名。
  assert.equal((await mini.data('home')).rows[0].title, '本机 · Mini')

  // 镜像文件夹被删掉：标为失效，下一步提示移除；移除后助手不再有这条镜像和它的同步数据。
  fs.rmSync(mirror.root, { recursive: true, force: true })
  let home2 = await mini.data('home')
  assert.deepEqual(home2.rows.find(r => r.id === 'mirror.' + id).badges.map(b => b.text), ['目录已删除'])
  assert.equal(home2.rows.find(r => r.id === 'next').title, '移除失效的镜像')
  const detail2 = await mini.data('mirror', { mirror: id })
  assert.equal(detail2.badges[0].text, '目录已删除')
  assert.ok(detail2.actions.find(a => a.id === 'remove').destructive)
  const removed = await mini.act('mirror', 'remove', { params: { mirror: id } })
  assert.match(removed.notice, /已移除镜像/)
  assert.deepEqual((await overview()).mirrors, [])
  assert.equal(fs.existsSync(path.join(brain.home, id)), false)
})
