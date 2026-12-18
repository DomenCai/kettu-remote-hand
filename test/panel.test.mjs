// 面板脚本测试：用按面板接口实现的假助手驱动 sh.kettu/main.js。
import test from 'node:test'
import assert from 'node:assert/strict'
import { computer as host, settle, validate } from './panel-harness.mjs'

// 假助手：只实现面板用到的接口语义，配对消息是不透明字符串。
function assistant(device) {
  const a = {
    device, token: null, window: true, ops: [], peers: [], mirrors: [], jobs: [], pending: null,
    handle(op, body) {
      a.ops.push(op === 'claim' ? { op } : body)
      const peer = id => a.peers.find(p => p.id === id)
      switch (op) {
        case 'overview': return { value: { version: a.version ?? '0.5.8', device: a.device, peers: a.peers, mirrors: a.mirrors, jobs: a.jobs } }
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
        case 'rename': peer(body.peer).name = body.name; return { value: {} }
        case 'sessionChanges': return { value: { sessions: [{ session: 's1', first: 1, last: 2, pushes: 2, files: ['lib/a.dart', 'README.md'] }] } }
        case 'sessionDiff': return { value: {
          files: [
            { path: 'README.md', kind: 'modified', add: 0, del: 1, text: '@@ 第 140 行 @@\n 激活\n-<!-- remote hand test -->' },
            { path: 'lib/new.dart', kind: 'added', add: 90, del: 0, more: 10, text: '+void main() {}' },
            { path: 'old.txt', kind: 'deleted', add: 0, del: 12, text: '' }],
          pushes: [{ at: 2, trigger: 'turn', pushed: ['README.md', 'lib/new.dart'] }, { at: 1, trigger: 'agent', pushed: ['old.txt'] }] } }
        case 'pushPatches': return { value: { files: [{ path: 'lib/a.dart', add: 1, del: 1, text: '@@ 第 1 行 @@\n-a\n+b' }] } }
        case 'upgrade': return a.upgradeFails ? { error: '未知操作', code: 'invalid' } : { value: { started: true } }
        case 'knownProjects': a.known = body.roots; return { value: { known: body.roots } }
        case 'peerProjects': return { value: { projects: [], ...peer(body.peer).received, known: a.peerKnown ?? [] } }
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
        case 'syncLog': return { value: { entries: [{ id: 'e9', at: 4, trigger: 'turn', direction: 'both', ok: true, error: null, pushed: ['a'], pulled: [], conflicts: [], notWritten: [] }], more: true } }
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

const computer = (hostId, name, bus, options = {}) => host(hostId, name, bus, { helper: assistant({ id: 'dev-' + hostId, name }), ...options })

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
  assert.match(home.rows[0].subtitle, /认领窗口已关闭/)

  pc.helperDown = true
  home = await pc.data('home')
  assert.match(home.rows[0].subtitle, /安装本机助手/)
  assert.deepEqual(home.actions.map(a => a.id), ['install', 'open.install', 'refresh'])
  // 一键安装：面板开会话让 agent 调用 hand_setup。
  assert.match((await pc.act('home', 'install')).notice, /批准 hand_setup/)
  assert.deepEqual(pc.started.map(s => [s.title, /hand_setup/.test(s.prompt)]), [['安装 Remote Hand 本机助手', true]])

  // 安装页：同样的一键安装，没有 agent 时用按本版本查找插件目录的终端命令（带复制按钮的代码块）。
  const install = await pc.data('install')
  assert.deepEqual(install.actions.map(a => a.id), ['install', 'check'])
  assert.match(install.body, /```sh\n\(ls -td [^`]*"version": "0\.5\.8"[^`]*src\/cli\.mjs" setup[^`]*\)\n```/)
  assert.match((await pc.act('install', 'check')).error, /安装本机助手/)
  pc.helperDown = false
  pc.helper.window = true
  assert.deepEqual(await pc.act('install', 'check'), { open: { view: 'home' }, notice: '本机助手已就绪' })

  const empty = computer('book', 'Book', new Map(), { apiUrl: '' })
  empty.start()
  await settle()
  home = await empty.data('home')
  assert.match(home.rows[0].subtitle, /43813/)
})

test('插件已更新、助手还是旧版时，请助手自己更新；不支持时给出原因和入口', async () => {
  const bus = new Map()
  const pc = computer('mini', 'Mac mini', bus)
  pc.helper.version = '0.5.3'
  pc.start()
  await settle()
  let self = (await pc.data('home')).rows[0]
  assert.deepEqual(pc.helper.ops.filter(o => o.version), [{ version: '0.5.8' }])
  assert.equal(self.badges[0].text, '正在更新')

  const old = computer('book', 'Book', new Map())
  old.helper.version = '0.5.2'
  old.helper.upgradeFails = true
  old.start()
  await settle()
  self = (await old.data('home')).rows[0]
  assert.equal(self.badges[0].text, '版本不一致')
  assert.match(self.subtitle, /0\.5\.2 还不支持自动更新/)
  assert.equal(self.actions[0].open.view, 'install')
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
  // 第三台在线电脑也装了插件：应答只回给发起方，它不受影响。
  const pad = computer('pad', 'Pad', bus)
  book.start()
  mini.start()
  pad.start()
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
  assert.ok(home.rows.some(r => r.id === 'inbound' && r.badges[0].text === '已完成'))
  assert.equal(mini.helper.peers.length, 1)
  assert.equal(peer.hostId, 'book')
  // 助手记下的对方电脑名同步成 Kettu 里的名字，新镜像按它建目录。
  assert.equal(peer.name, 'Book')
  // 在 Kettu 里改名后，刷新面板时同步给助手。
  book.name = 'MacBook'
  await mini.act('home', 'refresh')
  assert.equal(mini.helper.peers[0].name, 'MacBook')
  assert.deepEqual([pad.helper.peers.length, pad.storage.pairing ?? null], [0, null])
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

test('发起方的 Kettu 过旧（fromHostId 是设备 id）时，镜像端说明原因', async () => {
  const bus = new Map()
  const book = computer('book', 'Book', bus)
  const mini = computer('mini', 'Mac mini', bus)
  book.oldKettu = true
  book.start()
  mini.start()
  await settle()
  await book.act('pair', 'pair', { values: { host: 'mini', level: 'full', projects: '', exec: false } })
  await settle()
  assert.equal(mini.storage.inbound.state, 'failed')
  assert.match(mini.storage.inbound.error, /0\.1\.83/)
  assert.equal(mini.helper.peers.length, 0)
  assert.equal(book.storage.pairing.state, 'waiting')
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
  const ret = await mini.on('session.beforeSend', { sessionId: 's1', session: { project: '/Users/me/Mirrors/book/app' } })
  assert.equal(ret, undefined, '不是镜像项目时不附加说明')
  mini.on('session.turnEnded', { sessionId: 's1', session: { project: '/Users/me/Mirrors/book/app' } })
  mini.on('session.started', { session: { project: 'relative' } })
  await settle()
  const syncs = mini.helper.ops.filter(o => o.path)
  assert.deepEqual(syncs, [
    { path: '/Users/me/Mirrors/book/app', direction: 'pull', trigger: 'session', session: 's1' },
    { path: '/Users/me/Mirrors/book/app', direction: 'both', trigger: 'turn', session: 's1' }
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

  // 源电脑把 Kettu 里开过会话的项目报给自己的助手；镜像端从对方取回后可直接选。
  book.sessions = [{ project: '/Users/me/app' }, { project: '/Users/me/app' }, { project: '/tmp/scratch' }]
  await book.act('home', 'refresh')
  assert.deepEqual(book.helper.known, ['/Users/me/app', '/tmp/scratch'])
  assert.equal((await book.data('home')).rows.find(r => r.id === 'next').title, '去对方电脑镜像项目')
  assert.equal((await mini.data('home')).rows.find(r => r.id === 'next').title, '镜像一个项目')

  mini.helper.peerKnown = ['/Users/me/app']
  const take = await mini.data('take')
  assert.deepEqual(take.fields[0].options.map(o => o.label), ['手动填写路径', 'Book · app'])
  assert.equal(take.fields[0].value, '0')
  assert.ok(!take.fields.some(f => f.key === 'peer'), '只有一台源电脑时不用选')
  const bad = await mini.act('take', 'take', { values: { project: 'manual', handRoot: 'app', name: '' } })
  assert.match(bad.error, /绝对路径/)
  const r = await mini.act('take', 'take', { values: { project: '0', handRoot: '', name: '' } })
  assert.deepEqual(r.open, { view: 'mirror', params: { mirror: 'm1' } })
  assert.deepEqual(mini.helper.ops.at(-1), { peer, handRoot: '/Users/me/app' })
  // 建好镜像后请用户确认加成 Kettu 项目；镜像页的按钮可以再加，已是项目时不再弹确认。
  assert.deepEqual(mini.projects, ['/Users/me/Mirrors/book/app'])
  assert.match(r.notice, /已添加为 Kettu 项目/)
  assert.match((await mini.act('mirror', 'project', { params: { mirror: 'm1' } })).notice, /已经是 Kettu 项目/)

  let home = await mini.data('home')
  const row = home.rows.find(r => r.id === 'mirror.m1')
  assert.deepEqual(row.badges.map(b => b.text), ['首次拉取中', '1 个冲突', '1 待推送'])
  assert.equal(home.rows.find(r => r.id === 'next').title, '在镜像项目里开会话')

  // 镜像会话的第一条消息附上镜像说明（对所有 agent 有效），同一会话只附一次。
  const project = '/Users/me/Mirrors/book/app/lib'
  const first = await mini.on('session.beforeSend', { sessionId: 's1', session: { project } })
  assert.equal(first.attach.length, 1)
  assert.match(first.attach[0].text, /hand_exec/)
  assert.match(first.attach[0].text, /Book 的 \/Users\/me\/app/)
  assert.equal(await mini.on('session.beforeSend', { sessionId: 's1', session: { project } }), undefined)
  assert.ok((await mini.on('session.beforeSend', { sessionId: 's2', session: { project } })).attach)
  await settle()
  home = await mini.data('home')
  assert.equal(home.rows.find(r => r.id === 'next').badges[0].text, '用法')

  const detail = await mini.data('mirror', { mirror: 'm1' })
  assert.match(detail.body, /冲突：`src\/a.js`/)
  assert.match(detail.body, /不写回（二进制）：`logo.png`/)
  assert.match(detail.body, /```text\n\/Users\/me\/Mirrors\/book\/app\n```/)
  assert.equal((await mini.act('mirror', 'sync', { params: { mirror: 'm1' } })).notice, '已开始同步，稍后刷新查看结果')
  await mini.act('mirror', 'autoSync', { params: { mirror: 'm1' } })
  assert.equal(mini.helper.mirrors[0].autoSync, false)

  // 会话改动：按 Kettu 会话列出，点进去是这次对话推送到源电脑的补丁。
  mini.sessions = [{ id: 's1', title: '改登录页', project: '/Users/me/Mirrors/book/app' }]
  const sessions = await mini.data('sessions', { mirror: 'm1' })
  assert.equal(sessions.rows[0].title, '改登录页')
  assert.match(sessions.rows[0].subtitle, /2 次推送 · 2 个文件/)
  const talk = await mini.data('entry', sessions.rows[0].actions[0].open.params)
  assert.equal(talk.title, '改登录页')
  assert.equal(talk.subtitle, '改了 3 个文件 · +90 −13 · 最近推送 ' + talk.subtitle.split('最近推送 ')[1])
  // 先是总表，再是每个文件的净差异，最后是推送记录。
  assert.match(talk.body, /^\| 文件 \| 变化 \| 行数 \|\n\|---\|---\|---\|\n\| `README.md` \| 修改 \| −1 \|\n\| `lib\/new.dart` \| 新增 \| \+90 \|\n\| `old.txt` \| 删除 \| −12 \|/)
  assert.match(talk.body, /#### `README.md` · 修改 · −1\n\n```diff\n@@ 第 140 行 @@\n 激活\n-<!-- remote hand test -->\n```/)
  assert.match(talk.body, /还有 10 行未显示/)
  assert.match(talk.body, /#### `old.txt` · 删除 · −12\n\n删除了 12 行。/)
  assert.match(talk.body, /\*\*推送记录\*\*\n\n- .* · 一轮结束 · `README.md`、`lib\/new.dart`\n- .* · agent · `old.txt`$/)
  assert.ok(!/推送前|推送后|No newline/.test(talk.body))
  assert.ok(detail.actions.some(a => a.open?.view === 'sessions'))

  const changes = await mini.data('changes', { mirror: 'm1' })
  assert.equal(changes.rows.length, 2)
  const diff = await mini.data('diff', changes.rows[0].actions[0].open.params)
  assert.ok(diff.body.startsWith('````diff\n'), '内容含 ``` 时用更长的围栏')
  const stale = await mini.data('diff', { mirror: 'm1', index: '9' })
  assert.match(stale.body, /已过期/)

  const log = await mini.data('log', { mirror: 'm1' })
  assert.ok(log.actions.some(a => a.open?.params.before === 'e9'))
  const entry = await mini.data('entry', log.rows[0].actions[0].open.params)
  assert.match(entry.body, /推送到源电脑/)
  assert.match(entry.body, /#### `lib\/a.dart` · 修改 · \+1 −1\n\n```diff\n@@ 第 1 行 @@\n-a\n\+b\n```/, '同步记录里也能看到这次推送的差异')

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
