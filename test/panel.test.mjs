// 面板脚本测试：在 vm 里运行 sh.kettu/main.js，用按面板接口实现的假助手和假 Kettu 宿主驱动。
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import fs from 'node:fs'

const plugin = JSON.parse(fs.readFileSync('plugin.json', 'utf8'))
const ext = plugin.extensions['sh.kettu']
const code = fs.readFileSync(ext.script, 'utf8')
const kinds = Object.fromEntries(ext.views.map(v => [v.id, v.kind]))
const icons = new Set(['alert', 'bell', 'branch', 'bug', 'calendar', 'chart', 'check', 'clock', 'code', 'comment', 'database', 'file', 'flag', 'folder', 'globe', 'info', 'link', 'list', 'lock', 'mail', 'play', 'plus', 'pull-request', 'reload', 'rocket', 'search', 'settings', 'sparkles', 'star', 'tag', 'tool', 'trash', 'user'])
const tick = () => new Promise(resolve => setImmediate(resolve))
const settle = async () => { for (let i = 0; i < 20; i++) await tick() }

// 假助手：只实现面板用到的接口语义，配对消息是不透明字符串。
function assistant(device) {
  const a = {
    device, token: null, window: true, ops: [], peers: [], mirrors: [], jobs: [], pending: null,
    handle(op, body) {
      a.ops.push(op === 'claim' ? { op } : body)
      const peer = id => a.peers.find(p => p.id === id)
      switch (op) {
        case 'overview': return { value: { version: '0.5.0', device: a.device, peers: a.peers, mirrors: a.mirrors, jobs: a.jobs } }
        case 'pairStart':
          if (a.peers.some(p => p.hostId === body.hostId)) return { error: 'already paired', code: 'invalid' }
          a.pending = body
          return { value: { message: 'M1:' + a.device.id + ':' + body.level } }
        case 'pairAccept': return { value: { message: 'M2:' + a.device.id + '|' + body.message } }
        case 'pairComplete': {
          const [, other] = /^M2:([^|]+)\|/.exec(body.message)
          const p = { id: other, hostId: body.hostId, name: a.pending.hostName, pairedAt: 1, port: 43811, tunnelPort: null, check: null, received: null,
            granted: a.pending.level === 'full' ? { level: 'full' } : { level: 'projects', projects: a.pending.projects } }
          a.peers.push(p)
          return { value: { peer: p, message: 'M3:' + a.device.id + ':' + JSON.stringify(p.granted) } }
        }
        case 'pairConfirm': {
          const [, id, grant] = /^M3:([^:]+):(.*)$/.exec(body.message)
          const p = { id, hostId: body.hostId, name: 'peer ' + id, pairedAt: 1, port: 43811, tunnelPort: null, check: null, granted: null, received: JSON.parse(grant) }
          a.peers.push(p)
          return { value: { peer: p } }
        }
        case 'tunnel': peer(body.peer).tunnelPort = body.localPort; return { value: {} }
        case 'check': {
          const p = peer(body.peer)
          p.check = { ok: true, at: 5, error: null }
          return { value: { ...p.check, ...p.received } }
        }
        case 'grant': peer(body.peer).granted = body.level === 'full' ? { level: 'full' } : { level: 'projects', projects: body.projects }; return { value: {} }
        case 'revoke': a.peers = a.peers.filter(p => p.id !== body.peer); return { value: {} }
        case 'mirrorCreate': {
          const m = { id: 'm1', peer: body.peer, root: '/Users/me/Mirrors/book/app', handRoot: body.handRoot, state: 'creating', autoSync: true,
            counts: { push: 1, pull: 0, conflict: 1, notWritten: 0, binary: 2, skipped: 0 }, lastSync: null }
          a.mirrors.push(m)
          return { value: { mirror: m } }
        }
        case 'mirror': {
          const m = a.mirrors.find(m => m.id === body.mirror)
          if (!m) return { error: 'no mirror', code: 'unknown_mirror' }
          return { value: { mirror: m, changes: [{ path: 'src/a.js', state: 'conflict' }, { path: 'logo.png', state: 'notWritten', reason: 'binary' }], log: [] } }
        }
        case 'fileDiff': return { value: { path: body.path, state: 'conflict', diff: '-a\n+b ```' } }
        case 'syncLog': return { value: { entries: [{ id: 'e2', at: 4, trigger: 'turn', direction: 'both', ok: true, error: null, pushed: ['a'], pulled: [], conflicts: [], notWritten: [] }], more: true } }
        case 'sync': return { value: { queued: true } }
        case 'syncPath': return { value: { queued: a.mirrors.some(m => body.path.startsWith(m.root)) } }
        case 'autoSync': a.mirrors.find(m => m.id === body.mirror).autoSync = body.enabled; return { value: {} }
        case 'jobs': return { value: { jobs: [{ job: 'j1', command: 'npm test', started: 3, status: 'running' }] } }
        case 'job': return { value: { job: 'j1', command: 'npm test', started: 3, status: 'running', stdout: 'ok', stderr: '', stdoutTail: '', stderrTail: '', truncated: false } }
        case 'cancel': return { value: { status: 'cancelled' } }
        default: return { error: 'unknown op ' + op, code: 'invalid' }
      }
    },
    fetch(url, init) {
      assert.equal(url, 'http://127.0.0.1:43813/v1')
      assert.equal(init.method, 'POST')
      const body = JSON.parse(init.body)
      const auth = init.headers.Authorization
      if (body.op === 'claim') {
        assert.equal(auth, undefined)
        if (a.token || !a.window) return reply({ error: 'claim closed', code: 'forbidden' })
        a.token = body.token
        return reply({ value: { device: a.device } })
      }
      if (!a.token || auth !== 'Bearer ' + a.token) return { status: 403, body: '{"error":"denied"}' }
      const { op, ...args } = body
      return reply(a.handle(op, args))
    }
  }
  const reply = value => ({ status: 200, body: JSON.stringify(value) })
  return a
}

// 假 Kettu 宿主：一台电脑上的插件脚本。bus 把 remote.stream 投递给同名主机。
function computer(hostId, name, bus, { apiUrl = 'http://127.0.0.1:43813' } = {}) {
  const pc = {
    hostId, name, storage: {}, tunnels: [], calls: [], status: null, handlers: {}, exports: {},
    settings: { apiUrl }, helper: assistant({ id: 'dev-' + hostId, name }),
    offline: false, timers: new Map(),
    on(event, input) { return pc.handlers[event](input) },
    data: (view, params = {}) => pc.handlers['view.data']({ view, params, locale: 'zh-CN' }).then(v => validate(view, structuredClone(v))),
    act: (view, action, extra = {}) => pc.handlers['view.action']({ view, action, params: {}, locale: 'zh-CN', ...extra }).then(structuredClone)
  }
  let n = 0
  const kettu = {
    on(name, fn) { pc.handlers[name] = fn },
    async call(name, ...args) {
      pc.calls.push([name, ...args])
      const [key, value] = args
      switch (name) {
        case 'settings.get': return pc.settings[key] ?? ''
        case 'storage.get': return pc.storage[key] ?? null
        case 'storage.set': pc.storage[key] = structuredClone(value); return null
        case 'storage.delete': delete pc.storage[key]; return null
        case 'random.bytes': return (hostId + (++n)).padEnd(key * 2, 'a').replace(/[^a-f0-9]/g, 'b').slice(0, key * 2)
        case 'status.set': pc.status = key; return null
        case 'network.fetch':
          if (pc.helperDown) throw new Error('ECONNREFUSED')
          return pc.helper.fetch(key, value)
        case 'remote.hosts.list': return [...bus.values()].map(o => ({ id: o.hostId, name: o.name, platform: 'darwin', online: !o.offline, isSelf: o === pc }))
        case 'remote.forward.list': return structuredClone(pc.tunnels)
        case 'remote.forward.open': {
          const t = { id: 't' + (++n), hostId: key.hostId, remotePort: key.remotePort, localHost: '127.0.0.1', localPort: 50000 + n, createdAt: 1 }
          pc.tunnels.push(t)
          return t
        }
        case 'remote.forward.close': pc.tunnels = pc.tunnels.filter(t => t.id !== key); return null
        case 'remote.stream.send': {
          const to = bus.get(key.hostId)
          if (!to || to.offline) throw new Error('host offline')
          assert.ok(JSON.stringify(key.payload).length < 256 * 1024)
          setImmediate(() => to.handlers['remote.message']({ fromHostId: hostId, channel: key.channel, payload: structuredClone(key.payload) }))
          return null
        }
        default: throw new Error('unexpected call ' + name)
      }
    }
  }
  bus.set(hostId, pc)
  pc.start = () => vm.runInNewContext(code, {
    kettu, exports: pc.exports,
    setTimeout(fn, ms) { const id = ++n; pc.timers.set(id, { fn, ms }); return id },
    clearTimeout(id) { pc.timers.delete(id) }
  })
  return pc
}

// 按 Kettu 的视图校验规则检查关键约束。
function validate(view, v) {
  const kind = kinds[view]
  const action = a => {
    assert.ok(a.id && a.label, view + ' 动作缺 id 或 label')
    if (a.icon) assert.ok(icons.has(a.icon), '未知图标 ' + a.icon)
    if (a.open) {
      assert.ok(kinds[a.open.view], '打开未知视图 ' + a.open.view)
      const params = Object.entries(a.open.params ?? {})
      assert.ok(params.length <= 8)
      for (const [, value] of params) assert.ok(typeof value === 'string' && value.length <= 200, '参数过长')
    }
  }
  for (const a of v.actions ?? []) action(a)
  assert.ok((v.actions ?? []).filter(a => a.primary).length <= 1)
  if (kind === 'list') {
    assert.ok(Array.isArray(v.rows))
    assert.equal(new Set(v.rows.map(r => r.id)).size, v.rows.length, '行 id 重复')
    for (const r of v.rows) {
      assert.ok(r.id.length <= 128 && r.title)
      if (r.icon) assert.ok(icons.has(r.icon), '未知图标 ' + r.icon)
      assert.ok((r.badges ?? []).length <= 4 && (r.actions ?? []).length <= 4)
      ;(r.actions ?? []).forEach(action)
    }
  } else if (kind === 'form') {
    assert.ok(v.fields.length > 0, '表单至少一个字段')
    assert.ok(!v.submit.open)
    for (const f of v.fields) {
      if (f.type === 'choice' && f.value !== undefined) assert.ok(f.options.some(o => o.value === f.value), f.key + ' 的值不在选项里')
    }
  } else {
    assert.equal(kind, 'detail')
    assert.ok((v.fields ?? []).length <= 50)
    if (v.body) assert.ok(v.body.length <= 20000)
  }
  return v
}

test('首次打开自动认领令牌，令牌失效后重新认领一次', async () => {
  const bus = new Map()
  const pc = computer('mini', 'Mac mini', bus)
  pc.start()
  await settle()
  assert.match(pc.storage.token, /^[a-f0-9]{64}$/)
  assert.equal(pc.helper.token, pc.storage.token)
  const home = await pc.data('home')
  assert.equal(home.rows[0].title, '本机 · Mac mini')

  // 本机助手重置了面板令牌并重新打开认领窗口。
  pc.helper.token = null
  await pc.act('home', 'refresh')
  assert.equal(pc.helper.token, pc.storage.token)
  assert.ok(pc.status.startsWith('远程助手 · '))
})

test('认领窗口关闭或助手未运行时给出设置提示', async () => {
  const bus = new Map()
  const pc = computer('mini', 'Mac mini', bus)
  pc.helper.window = false
  pc.start()
  await settle()
  let home = await pc.data('home')
  assert.match(home.rows[0].subtitle, /hand_setup/)

  pc.helperDown = true
  home = await pc.data('home')
  assert.match(home.rows[0].subtitle, /hand_setup 安装并启动/)

  const empty = computer('book', 'Book', new Map(), { apiUrl: '' })
  empty.start()
  await settle()
  home = await empty.data('home')
  assert.match(home.rows[0].subtitle, /43813/)
})

test('信任档没有默认值，必须显式选择', async () => {
  const bus = new Map()
  const book = computer('book', 'Book', bus)
  computer('mini', 'Mac mini', bus)
  book.start()
  await settle()
  const form = await book.data('pair')
  const level = form.fields.find(f => f.key === 'level')
  assert.equal(level.options[0].value, 'unset')
  assert.match(level.description, /完全信任.*任意命令/)
  const r = await book.act('pair', 'pair', { values: { host: 'mini', level: 'unset', projects: '', exec: false } })
  assert.match(r.error, /信任档/)
  const r2 = await book.act('pair', 'pair', { values: { host: 'mini', level: 'projects', projects: '', exec: false } })
  assert.match(r2.error, /至少填写一个/)
})

test('配对经 remote.stream 自动完成，镜像端建立隧道并自检', async () => {
  const bus = new Map()
  const book = computer('book', 'Book', bus)
  const mini = computer('mini', 'Mac mini', bus)
  book.start()
  mini.start()
  await settle()

  const r = await book.act('pair', 'pair', { values: { host: 'mini', level: 'projects', projects: '/Users/me/app\n /Users/me/web ', exec: true } })
  assert.equal(r.open.view, 'home')
  await settle()

  assert.equal(book.storage.pairing.state, 'done')
  assert.deepEqual(book.helper.peers[0].granted, { level: 'projects', projects: [{ root: '/Users/me/app', exec: true }, { root: '/Users/me/web', exec: true }] })
  const peer = mini.helper.peers[0]
  assert.equal(peer.received.level, 'projects')
  // 镜像端对源电脑开隧道并告知助手本地端口。
  assert.equal(mini.tunnels.length, 1)
  assert.deepEqual([mini.tunnels[0].hostId, mini.tunnels[0].remotePort], ['book', 43811])
  assert.equal(peer.tunnelPort, mini.tunnels[0].localPort)
  assert.equal(peer.check.ok, true)
  // 源电脑不需要隧道。
  assert.equal(book.tunnels.length, 0)

  const home = await mini.data('home')
  const row = home.rows.find(r => r.id === 'peer.' + peer.id)
  assert.equal(row.badges[0].text, '已连接')
  const bookHome = await book.data('home')
  assert.ok(bookHome.rows.some(r => r.id === 'pairing' && r.badges[0].text === '已完成'))
})

test('对方没装插件时配对显示失败原因', async () => {
  const bus = new Map()
  const book = computer('book', 'Book', bus)
  const mini = computer('mini', 'Mac mini', bus)
  mini.offline = true
  book.start()
  await settle()
  await book.act('pair', 'pair', { values: { host: 'mini', level: 'full', projects: '', exec: false } })
  assert.equal(book.storage.pairing.state, 'failed')
  const home = await book.data('home')
  assert.match(home.rows.find(r => r.id === 'pairing').subtitle, /安装并启用本插件/)
})

test('镜像端拒绝配对时把错误回传给源电脑', async () => {
  const bus = new Map()
  const book = computer('book', 'Book', bus)
  const mini = computer('mini', 'Mac mini', bus)
  book.start()
  mini.start()
  await settle()
  mini.helper.handle = () => ({ error: 'device mismatch', code: 'invalid' })
  await book.act('pair', 'pair', { values: { host: 'mini', level: 'full', projects: '', exec: false } })
  await settle()
  assert.equal(book.storage.pairing.state, 'failed')
  assert.match(book.storage.pairing.error, /对方：device mismatch/)
})

test('修改授权后通知对方刷新，撤销后关闭隧道', async () => {
  const bus = new Map()
  const book = computer('book', 'Book', bus)
  const mini = computer('mini', 'Mac mini', bus)
  book.start()
  mini.start()
  await settle()
  await book.act('pair', 'pair', { values: { host: 'mini', level: 'full', projects: '', exec: false } })
  await settle()
  const id = book.helper.peers[0].id
  validate('grant', await book.data('grant', { peer: id }))

  const checks = () => mini.helper.ops.filter(o => o.peer && Object.keys(o).length === 1).length
  const before = checks()
  const r = await book.act('grant', 'grant', { params: { peer: id }, values: { level: 'projects', projects: '/Users/me/app', exec: false } })
  assert.equal(r.notice, '授权已更新')
  await settle()
  assert.ok(checks() > before, '对方收到 refresh 后重新自检')

  const grants = await book.data('grants', { peer: id })
  assert.equal(grants.rows[0].badges[0].text, '仅同步文件')
  await book.act('grants', 'toggle', { params: { peer: id }, row: '0' })
  assert.equal(book.helper.peers[0].granted.projects[0].exec, true)
  const last = await book.act('grants', 'remove', { params: { peer: id }, row: '0' })
  assert.match(last.error, /至少保留一个项目/)

  // 镜像端那边撤销对方授权后，下一次核对关闭隧道。
  mini.helper.peers[0].received = null
  await mini.act('home', 'refresh')
  assert.equal(mini.tunnels.length, 0)
})

test('会话事件只触发同步，不等待结果', async () => {
  const bus = new Map()
  const mini = computer('mini', 'Mac mini', bus)
  mini.start()
  await settle()
  const ret = mini.on('session.beforeSend', { session: { project: '/Users/me/Mirrors/book/app' } })
  assert.equal(ret, undefined)
  mini.on('session.turnEnded', { session: { project: '/Users/me/Mirrors/book/app' } })
  mini.on('session.started', { session: { project: 'relative' } })
  await settle()
  const syncs = mini.helper.ops.filter(o => o.path)
  assert.deepEqual(syncs, [
    { path: '/Users/me/Mirrors/book/app', direction: 'pull', trigger: 'session' },
    { path: '/Users/me/Mirrors/book/app', direction: 'both', trigger: 'turn' }
  ])
})

test('接手项目、镜像详情、差异、日志和命令视图', async () => {
  const bus = new Map()
  const book = computer('book', 'Book', bus)
  const mini = computer('mini', 'Mac mini', bus)
  book.start()
  mini.start()
  await settle()
  await book.act('pair', 'pair', { values: { host: 'mini', level: 'full', projects: '', exec: false } })
  await settle()
  const peer = mini.helper.peers[0].id

  const take = await mini.data('take')
  assert.equal(take.fields[0].value, peer)
  assert.match(take.fields[1].description, /完全信任/)
  const bad = await mini.act('take', 'take', { values: { peer, handRoot: 'app', name: '' } })
  assert.match(bad.error, /绝对路径/)
  const r = await mini.act('take', 'take', { values: { peer, handRoot: '/Users/me/app', name: '' } })
  assert.deepEqual(r.open, { view: 'mirror', params: { mirror: 'm1' } })

  const home = await mini.data('home')
  const row = home.rows.find(r => r.id === 'mirror.m1')
  assert.deepEqual(row.badges.map(b => b.text), ['首次拉取中', '1 个冲突', '1 待推送'])

  const detail = await mini.data('mirror', { mirror: 'm1' })
  assert.match(detail.body, /冲突：`src\/a.js`/)
  assert.match(detail.body, /不写回（二进制）：`logo.png`/)
  assert.equal((await mini.act('mirror', 'sync', { params: { mirror: 'm1' } })).notice, '已开始同步，稍后刷新查看结果')
  await mini.act('mirror', 'autoSync', { params: { mirror: 'm1' } })
  assert.equal(mini.helper.mirrors[0].autoSync, false)

  const changes = await mini.data('changes', { mirror: 'm1' })
  assert.equal(changes.rows.length, 2)
  const diff = await mini.data('diff', changes.rows[0].actions[0].open.params)
  assert.ok(diff.body.startsWith('````diff\n'), '内容含 ``` 时用更长的围栏')
  const stale = await mini.data('diff', { mirror: 'm1', index: '9' })
  assert.match(stale.body, /已过期/)

  const log = await mini.data('log', { mirror: 'm1' })
  assert.ok(log.actions.some(a => a.open?.params.before === 'e2'))
  const entry = await mini.data('entry', log.rows[0].actions[0].open.params)
  assert.match(entry.body, /推送到源电脑/)

  const jobs = await mini.data('jobs', { mirror: 'm1' })
  const job = await mini.data('job', jobs.rows[0].actions[0].open.params)
  assert.ok(job.actions.some(a => a.id === 'cancel' && a.destructive))
  assert.equal((await mini.act('job', 'cancel', { params: { mirror: 'm1', job: 'j1' } })).notice, '命令状态：已取消')

  const missing = await mini.data('mirror', { mirror: 'nope' })
  assert.equal(missing.title, '无法读取')
  const noForm = await mini.data('pair')
  assert.equal(noForm.submit.disabled, true, '没有可配对电脑时表单不可提交')
})

test('ensure_tunnel 工具返回各源电脑的隧道状态', async () => {
  const bus = new Map()
  const book = computer('book', 'Book', bus)
  const mini = computer('mini', 'Mac mini', bus)
  book.start()
  mini.start()
  await settle()
  await book.act('pair', 'pair', { values: { host: 'mini', level: 'full', projects: '', exec: false } })
  await settle()
  book.offline = true
  mini.tunnels = []
  const r = await mini.exports.ensure_tunnel({})
  assert.deepEqual(structuredClone(r.tunnels.map(t => t.state)), ['offline'])
  await assert.rejects(() => mini.exports.ensure_tunnel({ x: 1 }))
})
