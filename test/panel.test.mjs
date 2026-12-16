import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import fs from 'node:fs'
import { patch } from '../src/files.mjs'
import { fixture, pair } from './assistants.mjs'
import { panelFlow } from './panel-flow.mjs'

const json = name => JSON.parse(fs.readFileSync(name, 'utf8'))
const plugin = json('plugin.json')
const ext = plugin.extensions['sh.kettu']
const code = fs.readFileSync(ext.script, 'utf8')
const mapping = { hostId: 'mini', localPort: 43802, remotePort: 43801 }
const unrelated = { ...mapping, id: 'other', localHost: '127.0.0.1', localPort: 44000 }

function sandbox() {
  const settings = Object.fromEntries(ext.settings.map(s => [s.key, s.default ?? (s.key === 'host' ? 'mini' : '')]))
  const hosts = [{ id: 'mini', name: 'Mac mini', online: true }, { id: 'book', name: 'Book', online: true }]
  const storage = {}
  const calls = []
  const tunnels = []
  const timers = new Map()
  let now = 10000, id = 0, handlers, api
  const app = {
    calls, hosts, tunnels, storage, settings,
    opens: () => calls.filter(c => c[0] === 'remote.forward.open'),
    activate() {
      handlers = {}
      api = {}
      timers.clear()
      const kettu = {
        on(name, fn) { handlers[name] = fn },
        async call(name, ...args) {
          if (name !== 'network.fetch') calls.push(structuredClone([name, ...args]))
          const [key, value] = args
          switch (name) {
            case 'storage.get': return storage[key] ?? null
            case 'storage.set':
              if (app.storageFailure) throw Error('disk full')
              storage[key] = structuredClone(value)
              return null
            case 'settings.get':
              assert.notEqual(key, 'apiToken')
              return settings[key]
            case 'settings.secret':
              assert.equal(key, 'apiToken')
              return settings.apiToken || null
            case 'random.bytes': return (++id).toString(16).padStart(key * 2, '0')
            case 'network.fetch': return app.fetch(key, value)
            case 'remote.hosts.list': return structuredClone(hosts)
            case 'remote.forward.list': return structuredClone(tunnels)
            case 'remote.forward.open': {
              if (app.gate) await app.gate.promise
              if (app.failure) throw Error('port busy')
              const opened = { ...key, id: 't' + (++id), localHost: '127.0.0.1', createdAt: now }
              if (app.mismatch) opened.localPort++
              tunnels.push(opened)
              return opened
            }
            case 'remote.forward.close': {
              if (app.closeFailure) throw Error('close failed')
              const index = tunnels.findIndex(t => t.id === key)
              assert.ok(index >= 0)
              tunnels.splice(index, 1)
              return null
            }
            default: throw Error(name)
          }
        }
      }
      vm.runInNewContext(code, {
        kettu, exports: api, Date: { now: () => now },
        setTimeout(fn, ms) {
          assert.equal(timers.size, 0, '多个重连定时器')
          timers.set(++id, { fn, ms })
          return id
        },
        clearTimeout(key) { timers.delete(key) }
      })
    },
    advance(ms) { now += ms },
    data: entry => handlers['view.data'](entry),
    act: (entry, action, row) => handlers['view.action']({ ...entry, action, row }),
    tick(ms, elapsed = ms) {
      const [entry] = timers
      assert.equal(entry?.[1].ms, ms)
      timers.delete(entry[0])
      now += elapsed
      return entry[1].fn()
    },
    idle: () => assert.equal(timers.size, 0),
    ensure: (args = {}) => api.ensure_tunnel(args),
    event: (name = 'session.started') => handlers[name]({}),
    set(key, value) {
      settings[key] = value
      return handlers['settings.changed']({ key, value })
    },
    action: action => handlers['view.action']({ view: 'tunnels', action }),
    panel: () => handlers['view.data']({ view: 'tunnels' })
  }
  return app
}

const settle = () => new Promise(resolve => setImmediate(resolve))

test('清单、加载即连接、事件和工具并发复用，定时检测断线', async () => {
  assert.equal(plugin.version, '0.4.0')
  assert.equal(plugin.version, json('package.json').version)
  assert.equal(ext.settings.find(s => s.key === 'apiUrl').type, 'url')
  assert.equal(ext.settings.find(s => s.key === 'apiToken').type, 'secret')
  assert.match(plugin.$schema, /1\.1\.0\/plugin\.schema/)
  assert.match(json('mcp.json').$schema, /1\.1\.0\/mcp\.schema/)
  assert.deepEqual(ext.permissions, ['remote.hosts', 'remote.forward', 'sessions.summary', 'tools', 'network.custom'])
  assert.deepEqual(ext.events, ['session.started', 'session.turnEnded', 'session.toolFinished'])
  assert.equal(ext.views[0].pane, true)
  assert.equal(ext.tools[0].name, 'ensure_tunnel')
  assert.deepEqual(ext.tools[0].inputSchema, { type: 'object', properties: {}, additionalProperties: false })
  const s = sandbox()
  s.tunnels.push(unrelated)
  s.activate()
  await settle()
  assert.deepEqual(s.opens(), [['remote.forward.open', mapping]])
  const [result, , panel] = await Promise.all([s.ensure(), s.event(), s.panel(), s.action('refresh')])
  assert.equal(result.state, 'mapped')
  assert.equal(result.assistantChecked, false)
  assert.match(panel.text, /仅已映射.*复用/)
  assert.match(panel.text, /RemoteHand.command/)
  assert.ok(panel.actions.some(a => a.open?.view === 'hosts'))
  assert.throws(() => s.ensure({ hostId: 'book' }), /不接受参数/)
  assert.equal(s.opens().length, 1)
  s.tunnels.pop()
  assert.equal((await s.tick(15000)).state, 'mapped')
  assert.equal(s.opens().length, 2)
  assert.equal(s.tunnels[0], unrelated)
  assert.ok(s.calls.some(c => c.length === 1 && c[0] === 'remote.hosts.list'))
  assert.ok(s.calls.some(c => c.length === 1 && c[0] === 'remote.forward.list'))
})

test('离线后重新上线，失败限频、退避封顶，成功后重置', async () => {
  const s = sandbox()
  s.activate()
  await s.ensure()
  s.hosts[0].online = false
  assert.match((await s.tick(15000)).reason, /离线/)
  assert.equal(s.tunnels.length, 0)
  assert.match((await s.panel()).text, /2 秒后重试/)
  s.hosts[0].online = true
  s.failure = true
  for (const wait of [2000, 4000, 8000, 16000, 32000, 60000]) {
    const count = s.opens().length
    await Promise.all([s.event(), s.ensure(), s.panel()])
    assert.equal(s.opens().length, count)
    assert.match((await s.tick(wait)).reason, /port busy/)
    assert.equal(s.opens().length, count + 1)
  }
  s.failure = false
  assert.equal((await s.tick(60000)).state, 'mapped')
  s.tunnels.pop()
  s.mismatch = true
  assert.match((await s.tick(15000)).reason, /不同的映射/)
  assert.equal(s.tunnels.length, 0)
  s.mismatch = false
  assert.equal((await s.tick(2000)).state, 'mapped')
})

test('定时器提前 1ms 或系统时钟回拨仍继续重试，外部事件保持限频', async () => {
  const s = sandbox()
  s.failure = true
  s.activate()
  await s.ensure()
  assert.equal(s.opens().length, 1)
  await s.tick(2000, 1999)
  assert.equal(s.opens().length, 2)
  await s.event()
  assert.equal(s.opens().length, 2)
  await s.tick(4000, -60000)
  assert.equal(s.opens().length, 3)
  s.failure = false
  assert.equal((await s.tick(8000)).state, 'mapped')
  assert.equal((await s.tick(15000)).state, 'mapped')
  assert.equal(s.opens().length, 4)
})

test('连接期间关闭立即持久化，重载、事件、改配置和工具均不恢复', async () => {
  const s = sandbox()
  s.gate = Promise.withResolvers()
  s.tunnels.push(unrelated)
  s.activate()
  await settle()
  assert.equal(s.opens().length, 1)
  const close = s.action('close')
  await settle()
  assert.equal(s.storage.paused, true)
  s.gate.resolve()
  assert.match((await close).notice, /暂停/)
  assert.deepEqual(s.tunnels, [unrelated])
  s.activate()
  await s.event()
  await s.set('host', 'book')
  assert.equal((await s.ensure()).state, 'paused')
  assert.match((await s.panel()).text, /自动连接已暂停/)
  assert.equal(s.opens().length, 1)
  s.idle()
  await Promise.all([s.action('connect'), s.action('connect'), s.ensure()])
  assert.equal(s.opens().length, 2)
  assert.equal(s.tunnels[1].hostId, 'book')
  assert.equal(s.storage.paused, false)
  await s.action('close')
  assert.deepEqual(s.tunnels, [unrelated])
})

test('连接中改目标，先收旧映射再连接，重载后也能清理', async () => {
  const s = sandbox()
  s.gate = Promise.withResolvers()
  s.activate()
  await settle()
  const change = s.set('host', 'book')
  s.gate.resolve()
  await change
  assert.deepEqual(s.calls.filter(c => /forward\.(open|close)$/.test(c[0])), [
    ['remote.forward.open', mapping],
    ['remote.forward.close', 't1'],
    ['remote.forward.open', { ...mapping, hostId: 'book' }]
  ])
  s.settings.local = '44001'
  s.activate()
  await s.ensure()
  assert.equal(s.tunnels.length, 1)
  assert.equal(s.tunnels[0].localPort, 44001)
  s.closeFailure = true
  assert.match((await s.set('remote', '44002')).reason, /close failed/)
  assert.equal(s.opens().length, 3)
  s.closeFailure = false
  await s.tick(2000)
  assert.equal(s.tunnels.length, 1)
  assert.equal(s.tunnels[0].remotePort, 44002)
})

test('错误配置、自身和无归属端口冲突拒绝连接，不关闭无关隧道', async () => {
  const s = sandbox()
  s.settings.host = ''
  s.activate()
  assert.match((await s.panel()).text, /选择已配对电脑/)
  await s.set('local', '0')
  assert.equal((await s.set('host', 'mini')).state, 'invalid')
  for (const bad of ['0xFF', '65536', '1e2', '65535.5']) assert.equal((await s.set('local', bad)).state, 'invalid')
  s.hosts[0].isSelf = true
  assert.equal((await s.set('local', '43802')).state, 'retry')
  assert.equal(s.opens().length, 0)
  s.hosts[0].isSelf = false
  const existing = { ...unrelated, localPort: 43802, hostId: 'book' }
  s.tunnels.push(existing)
  assert.match((await s.tick(2000)).reason, /其他映射/)
  await s.action('close')
  assert.deepEqual(s.tunnels, [existing])
  assert.equal(s.opens().length, 0)
})

test('暂停关闭失败只重试关闭，写入开关失败不谎报持久化', async () => {
  const s = sandbox()
  s.activate()
  await s.ensure()
  s.closeFailure = true
  assert.match((await s.action('close')).error, /close failed/)
  assert.equal(s.storage.paused, true)
  s.closeFailure = false
  assert.equal((await s.tick(2000)).state, 'paused')
  s.idle()
  s.storageFailure = true
  assert.match((await s.action('connect')).error, /无法保存开关/)
  assert.equal((await s.panel()).actions.find(a => a.primary).id, 'close')
  s.storageFailure = false
  await s.action('close')
  assert.equal(s.storage.paused, true)
  assert.equal(s.opens().length, 1)
})

const home = { view: 'tunnels' }
const hosts = { view: 'hosts' }
const url = 'http://127.0.0.1:43803'
const secret = 'a3'.repeat(32)
const ready = { name: 'src/入口.js', state: 'ready' }
const conflict = { name: 'test.js', state: 'conflict' }
const review = 'one-use-review'
const reply = value => ({ status: 200, headers: {}, body: JSON.stringify({ value }) })
const refused = error => ({ status: 200, body: JSON.stringify({ error }) })

function configured() {
  const s = sandbox()
  Object.assign(s.settings, { apiUrl: url, apiToken: secret })
  s.requests = []
  const projects = [{ project: 'demo', root: '/fake/demo', tasks: [] }]
  s.list = { role: 'hand', version: '0.4.0', projects }
  s.fetch = async (endpoint, init) => {
    if (!init.headers.Authorization) return { status: 403, body: '{"error":"denied"}' }
    const body = JSON.parse(init.body)
    s.requests.push(body)
    assert.equal(endpoint, url + '/v1')
    assert.equal(init.method, 'POST')
    assert.equal(init.headers.Authorization, 'Bearer ' + secret)
    assert.equal(init.headers['Content-Type'], 'application/json')
    assert.ok(init.timeoutMs >= 1000 && init.timeoutMs < 30000)
    if (s.respond) return s.respond(body)
    const { op, task, paths, mode } = body
    if (op === 'list') return reply(s.list)
    if (op === 'prepare') {
      const t = { task: mode === 'persistent' ? 'main' : 'task-a', mode, path: '/fake/' + mode }
      if (!projects[0].tasks.some(old => old.task === t.task)) projects[0].tasks.push(t)
      return reply({ ...t, rev: 'main@abc' })
    }
    const result = { task, rev: 'main@abc', written: [], changes: [ready, conflict] }
    if (op === 'diff') {
      const change = result.changes.find(c => c.name === paths[0])
      return reply({ ...result, review, changes: [{ ...change, patch: patch({ name: change.name, text: '```\n' }, { name: change.name, text: 'hello\n' }) }] })
    }
    if (op === 'apply') result.written = paths
    return reply(result)
  }
  s.activate()
  return s
}

async function projectEntry(s) {
  const result = await s.action('list')
  assert.ok(result.open, result.error)
  const list = await s.data(result.open)
  return list.rows[0].actions[0].open
}

async function prepared(s, mode = 'persistent') {
  const project = await projectEntry(s)
  assert.ok((await s.act(project, mode)).notice)
  const result = await s.act(project, 'prepare.' + mode)
  assert.ok(result.open, result.error)
  const task = result.open
  const changes = (await s.act(task, 'status')).open
  return { project, task, changes }
}

async function previewFile(s) {
  const { changes } = await prepared(s)
  const entry = (await s.act(changes, 'diff', '1')).open
  const view = await s.data(entry)
  return { entry, action: view.actions[0].id }
}

test('可选离线电脑，排除自身，旧设置与选择均可用，换电脑不解除暂停', async () => {
  const s = configured()
  s.hosts.push({ id: 'self', name: 'Self', isSelf: true, online: true })
  s.hosts[1].online = false
  await s.action('close')
  assert.deepEqual(Array.from((await s.data(hosts)).rows, r => r.id), ['mini', 'book'])
  for (const row of ['self', 'unknown']) assert.ok((await s.act(hosts, 'choose', row)).error)
  await s.act(hosts, 'choose', 'book')
  s.activate()
  assert.equal((await s.ensure()).mapping.hostId, 'book')
  assert.equal(s.storage.paused, true)
  assert.ok((await s.action('list')).error)
  assert.equal(s.requests.length, 0)
  s.hosts[1].online = true
  await s.action('connect')
  assert.equal(s.tunnels[0].hostId, 'book')
  await s.set('host', 'old')
  assert.equal((await s.ensure()).mapping.hostId, 'old')
})

test('设置、唤醒和隧道重连不请求助手，拒绝非回环、路径、缺失密钥及其他转发端口', async () => {
  const s = configured()
  await s.event()
  await s.tick(15000)
  for (const bad of ['', 'https://example.com', 'http://localhost:43803', url + '@example.com',
    url + '/other', url + '?x', url + '#x', url + '\n', 'http://127.0.0.1:65536',
    'http://127.0.0.1:43801', 'http://127.0.0.1:43802']) {
    await s.set('apiUrl', bad)
    assert.ok((await s.action('list')).error, bad)
  }
  await s.set('apiUrl', url)
  await s.set('apiToken', '')
  assert.ok((await s.action('list')).error)
  await s.set('apiToken', secret)
  s.tunnels.push({ ...unrelated, localPort: 43803 })
  assert.ok((await s.action('list')).error)
  assert.equal(s.requests.length, 0)
  assert.ok(!JSON.stringify(s.storage).includes(secret))
})

test('只显示授权项目，绑定模式持久化，隐藏和解绑均不触发助手变更', async () => {
  const s = configured()
  s.list.projects.push({ project: 'other', root: '/fake/other', tasks: [] })
  const project = await projectEntry(s)
  assert.ok((await s.act(project, 'prepare.isolated')).error)
  const forged = { ...project, params: { ...project.params, project: 'not-authorized' } }
  assert.ok((await s.act(forged, 'persistent')).error)
  await s.act(project, 'persistent')
  s.activate()
  const bound = (await s.action('list')).open
  assert.deepEqual(Array.from((await s.data(bound)).rows, r => r.title), ['demo'])
  const p = (await s.data(bound)).rows[0].actions[0].open
  assert.ok((await s.data(p)).actions.some(a => a.id === 'prepare.persistent'))
  await s.act(p, 'isolated')
  assert.ok((await s.act(p, 'prepare.persistent')).open)
  assert.equal((await s.data(p)).actions.find(a => a.primary).id, 'prepare.isolated')
  assert.equal(s.storage.bindings.items[0].mode, 'isolated')
  await s.act(p, 'unbind')
  assert.equal((await s.data(bound)).rows.length, 0)
  s.list.projects.shift()
  assert.equal((await projectEntry(s)).params.project, 'other')
  assert.ok((await s.act(p, 'isolated')).error)
  assert.equal(s.requests.filter(r => r.op !== 'list').length, 1)
})

test('常驻复用、任务路径、安全刷新、冲突只读，ready 仅凭同一单文件预览确认写回一次', async () => {
  const s = configured()
  const { project, task } = await prepared(s)
  await s.act(project, 'prepare.persistent')
  const list = (await s.data(project)).actions.find(a => a.open?.view === 'tasks')
  assert.equal((await s.data(list.open)).rows.length, 1)
  const detail = await s.data(task)
  assert.match(detail.subtitle, /本地模式/)
  assert.equal(detail.fields[1].value, '/fake/persistent')
  const changes = (await s.act(task, 'pull')).open
  const rows = (await s.data(changes)).rows
  assert.equal(rows[0].badges[0].text, '双方冲突')
  assert.equal(rows[1].badges[0].text, '可写回')
  const readOnly = (await s.act(changes, 'diff', rows[0].id)).open
  assert.match((await s.data(readOnly)).subtitle, /人工合并/)
  assert.deepEqual(Array.from((await s.data(readOnly)).actions, a => a.id), ['status'])
  assert.ok((await s.act(readOnly, 'apply.' + readOnly.params.preview)).error)
  const file = (await s.act(changes, 'diff', rows[1].id)).open
  const view = await s.data(file)
  assert.match(view.body, /^````diff/)
  const confirm = view.actions[0]
  assert.equal(confirm.destructive, true)
  assert.ok(confirm.confirm.includes(ready.name))
  assert.ok(!JSON.stringify([view, file, s.storage]).includes(review))
  assert.ok(!JSON.stringify([view, file, s.storage]).includes(secret))
  assert.ok(!JSON.stringify(s.storage).includes('/fake'))
  assert.ok((await s.act(file, confirm.id)).notice)
  assert.ok((await s.act(file, confirm.id)).error)
  assert.deepEqual(Array.from((await s.data(file)).actions, a => a.id), ['status'])
  assert.ok(!(await s.data(file)).body)
  assert.match((await s.data(changes)).empty.title, /已写回/)
  assert.ok((await s.act(changes, 'diff', '0')).error)
  assert.deepEqual(s.requests, [
    { op: 'list' },
    { op: 'prepare', project: 'demo', mode: 'persistent' },
    { op: 'status', project: 'demo', task: 'main' },
    { op: 'prepare', project: 'demo', mode: 'persistent' },
    { op: 'refresh', project: 'demo', task: 'main' },
    { op: 'diff', project: 'demo', task: 'main', paths: [conflict.name] },
    { op: 'diff', project: 'demo', task: 'main', paths: [ready.name] },
    { op: 'apply', project: 'demo', task: 'main', paths: [ready.name], review }
  ])
})

test('独立任务不能刷新，拒绝伪造行和绝对路径，活动项目与任务不可由参数替换', async () => {
  const s = configured()
  const { task, changes } = await prepared(s, 'isolated')
  assert.equal((await s.data(task)).actions.some(a => a.id === 'pull'), false)
  assert.ok((await s.act(task, 'pull')).error)
  assert.ok((await s.act(changes, 'diff', '/etc/passwd')).error)
  assert.ok((await s.act({ ...task, params: { ...task.params, task: 'other' } }, 'status')).error)
  assert.equal(s.requests.length, 3)
  for (const name of ['/abs', '../outside', 'C:\\file', 'a/../b', 'a\nb']) {
    s.respond = b => reply({ task: b.task, written: [], changes: [{ name, state: 'ready' }] })
    assert.ok((await s.act(task, 'status')).error)
  }
  assert.ok(s.requests.every(r => !r.paths))
})

test('预览超时、刷新、暂停、改设置、脚本重载后均拒绝旧写回', async () => {
  for (const invalidate of [
    (s) => s.advance(300000),
    (s) => s.action('list'),
    (s) => s.action('close'),
    (s) => s.set('apiUrl', url + '/'),
    (s) => s.activate()
  ]) {
    const s = configured()
    const { entry, action } = await previewFile(s)
    await invalidate(s)
    assert.ok((await s.act(entry, action)).error)
    assert.equal(s.requests.some(r => r.op === 'apply'), false)
  }
})

test('只接受本次预览视图签发的确认，发送前再次检查有效期', async () => {
  const s = configured()
  const { changes } = await prepared(s)
  const entry = (await s.act(changes, 'diff', '1')).open
  assert.ok((await s.act(entry, 'apply.' + entry.params.preview)).error)
  const old = (await s.data(entry)).actions[0].id
  const action = (await s.data(entry)).actions[0].id
  assert.ok((await s.act(entry, old)).error)
  s.advance(299999)
  const pending = s.act(entry, action)
  s.advance(1)
  assert.match((await pending).error, /过期/)
  assert.equal(s.requests.some(r => r.op === 'apply'), false)
})

test('拒绝助手判定过期、超长结果、超时和异常回显，失败后不重发', async () => {
  for (const [respond, reason] of [
    [() => refused('missing or stale review'), /过期/],
    [() => refused('result over 1 MiB, use CLI and check status'), /过大/],
    [() => { throw Error('The response is larger than 256 KB') }, /过大/],
    [() => { throw Error('Timed out ' + secret) }, /超时/],
    [() => refused('unexpected ' + secret), /助手请求失败/],
    [() => reply({ task: 'main', written: [], changes: [] }), /不完整/]
  ]) {
    const s = configured()
    const { entry, action } = await previewFile(s)
    s.respond = respond
    const result = await s.act(entry, action)
    assert.match(result.error, reason)
    if (reason.test('过期')) assert.doesNotMatch(result.error, /结果未知/)
    else assert.match(result.error, /结果未知/)
    assert.ok((await s.act(entry, action)).error)
    await s.tick(15000)
    await s.event()
    assert.ok(!JSON.stringify([result, s.storage, await s.panel()]).includes(secret))
    assert.equal(s.requests.filter(r => r.op === 'apply').length, 1)
  }
})

test('丢失凭证、错文件和过长补丁均无写回入口', async () => {
  const valid = patch(null, { name: ready.name, text: 'one\ntwo\n' })
  for (const [change, token] of [
    [{ ...ready, patch: valid.slice(0, -5) }, review],
    [{ ...ready, patch: valid.replace('b/' + ready.name, 'b/wrong') }, review],
    [{ ...ready, patch: valid.slice(0, -1) }, review],
    [{ ...ready, patch: 'a' }, undefined],
    [{ ...ready, name: 'wrong', patch: 'a' }, review],
    [{ ...ready, patch: 'a'.repeat(20000) }, review],
    [{ ...ready, patch: secret }, review],
    [ready, review]
  ]) {
    const s = configured()
    const { changes } = await prepared(s)
    s.respond = () => reply({ task: 'main', changes: [change], written: [], review: token })
    assert.ok((await s.act(changes, 'diff', '1')).error)
  }
})

test('准备中并发点击及暂停，保留未知结果提示，不因重连重放', async () => {
  const s = configured()
  const project = await projectEntry(s)
  await s.act(project, 'isolated')
  const gate = Promise.withResolvers()
  s.respond = () => gate.promise
  const prepare = () => s.act(project, 'prepare.isolated')
  const pending = prepare()
  await settle()
  assert.ok((await prepare()).error)
  await s.action('close')
  assert.equal(s.storage.paused, true)
  gate.resolve(reply({ task: 'new', mode: 'isolated', path: '/fake/new' }))
  assert.match((await pending).error, /结果未知/)
  await s.action('connect')
  assert.ok((await prepare()).error)
  assert.equal(s.requests.filter(r => r.op === 'prepare').length, 1)
  assert.match((await s.panel()).text, /勿重复操作/)
})

test('面板经真实 HTTP 驱动双端镜像，拒绝过期预览、跨项目与暂停后操作', async t => {
  const pair = await fixture(t, ['alpha', 'beta'])
  const s = sandbox()
  Object.assign(s.settings, pair.settings)
  const sent = []
  let loseResponse = false
  s.fetch = async (url, init) => {
    assert.equal(url, pair.settings.apiUrl + '/v1')
    sent.push(JSON.parse(init.body).op)
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs) })
    const body = await response.text()
    assert.ok(!body.includes(pair.settings.apiToken))
    assert.ok(Buffer.byteLength(body) <= 256 * 1024)
    if (loseResponse && init.headers.Authorization) throw Error('Timed out')
    return { status: response.status, body }
  }
  s.activate()
  await panelFlow(s, pair)
  assert.equal(sent.filter(op => op === 'apply').length, 2)
  const project = await projectEntry(s)
  const tasks = (await s.data(project)).actions.find(a => a.open?.view === 'tasks').open
  const rows = (await s.data(tasks)).rows
  assert.equal(rows[0].title, '常驻镜像')
  assert.equal((await s.data(rows[0].actions[0].open)).fields[1].value, pair.main('alpha'))
  assert.match(rows[1].title, /^独立任务 · [0-9a-f]{8}$/)
  loseResponse = true
  const run = () => s.act(project, 'prepare.isolated')
  assert.match((await run()).error, /超时.*结果未知/)
  loseResponse = false
  assert.ok((await run()).error)
  await s.event()
  await s.tick(15000)
  assert.equal(sent.filter(op => op === 'prepare').length, 4)
  assert.equal((await pair.http({ op: 'list' })).projects[0].tasks.length, 3)
  assert.ok(!JSON.stringify([s.storage, s.calls, await s.panel()]).includes(pair.settings.apiToken))
})

test('首页按电脑和助手状态给出主操作，镜像端明确来源和本机路径', async () => {
  const s = configured()
  const primary = panel => {
    const buttons = panel.actions.filter(a => a.primary)
    assert.equal(buttons.length, 1)
    return buttons[0].id
  }
  await s.set('host', '')
  assert.equal(primary(await s.panel()), 'hosts')
  await s.act(hosts, 'choose', 'mini')
  assert.match((await s.panel()).text, /Mac mini/)
  assert.equal(primary(await s.panel()), 'list')
  s.list.role = 'brain'
  const { task } = await prepared(s)
  const dashboard = await s.panel()
  assert.match(dashboard.text, /镜像电脑（Brain）/)
  const detail = await s.data(dashboard.actions.find(a => a.id === 'task').open)
  assert.equal(detail.fields.find(f => f.label.includes('Hand')).value, 'Mac mini')
  assert.match(detail.fields[1].label, /本机/)
  await s.action('close')
  const paused = await s.panel()
  assert.match(paused.text, /Mac mini/)
  assert.equal(primary(paused), 'connect')
  assert.equal((await s.data(task)).actions[0].open.view, 'tunnels')
})

test('过期预览隐藏补丁并支持重新检查，历史列表不复用旧状态', async () => {
  const s = configured()
  const { entry, action } = await previewFile(s)
  s.advance(300001)
  const old = await s.data(entry)
  assert.ok(!old.body)
  assert.match(old.subtitle, /过期/)
  assert.ok((await s.act(entry, action)).error)
  const result = await s.act(entry, old.actions[0].id)
  assert.equal(result.open.view, 'changes')
  assert.ok(!s.requests.some(r => r.op === 'apply'))
  const stale = await s.data({ view: 'changes', params: entry.params })
  assert.equal(stale.rows.length, 0)
  assert.equal(stale.actions[0].id, 'status')
})

test('新装默认地址、旧助手、显式空地址、错误端口和认证提示', async () => {
  const s = sandbox()
  assert.equal(s.settings.apiUrl, url)
  s.settings.host = ''
  s.activate()
  assert.match((await s.panel()).text, /RemoteHand.command.*apiToken/)
  assert.equal((await s.event('action.run')).open.view, 'tunnels')
  await s.set('apiToken', secret)
  let auth = false
  s.fetch = async (_, init) => {
    if (init.headers.Authorization) auth = true
    return { status: 403, body: '' }
  }
  await s.set('apiUrl', '')
  assert.match((await s.panel()).text, /留空.*43803/)
  await s.set('apiUrl', url)
  assert.match((await s.panel()).text, /启动本机助手/)
  assert.equal(auth, false)
  s.fetch = async () => ({ status: 403, body: '{"error":"denied"}' })
  assert.match((await s.panel()).text, /拒绝认证/)
  const old = configured()
  const dashboard = await old.panel()
  assert.match(dashboard.text, /旧助手.*重新载入/)
  assert.ok(!dashboard.actions.some(a => a.id === 'pair'))
  assert.equal(s.opens().length, 0)
  const before = s.calls.length
  await s.event('session.toolFinished')
  const after = s.calls.length
  assert.ok(after > before)
  await s.event('session.turnEnded')
  assert.equal(s.calls.length, after)
})

test('真实面板双机新装、本机邀请、提交中断恢复、认证和常驻路径', async t => {
  const { hand, brain, repo, forward, reverse } = await pair(t)
  const root = repo('demo')
  const side = async assistant => {
    assistant.start()
    const s = sandbox()
    s.settings.host = ''
    s.settings.apiToken = assistant.token()
    s.settings.apiUrl = 'http://127.0.0.1:' + assistant.api
    s.fetch = async (url, init) => {
      assert.equal(url, s.settings.apiUrl + '/v1')
      const r = await fetch(url, { ...init, headers: { ...init.headers, Connection: 'close' } })
      return { status: r.status, body: await r.text() }
    }
    s.activate()
    return s
  }
  const h = await side(hand), b = await side(brain)
  const open = (view, id) => view.actions.find(a => a.id === id).open
  const send = async () => {
    const entry = open(await h.panel(), 'pair')
    const form = await h.data(entry)
    assert.equal(form.fields[0].value, root)
    const values = Object.fromEntries(form.fields.map(f => [f.key, f.value]))
    assert.equal(values.access, 'exec')
    const result = await h.act({ ...entry, values }, 'invite')
    assert.ok(result.open, result.error)
    const detail = await h.data(result.open)
    assert.match(detail.fields[0].value, /允许任意命令/)
    assert.match(form.submit.confirm, /明文显示/)
    const invite = detail.body.split('\n')[1]
    assert.ok(invite.startsWith('RH1.'))
    assert.ok(!JSON.stringify([result, h.calls, h.storage]).includes(invite))
    return invite
  }
  hand.setup('--approve-root', root)
  await send()
  assert.equal(h.opens().length, 0)
  const pending = open(await h.panel(), 'pending')
  assert.ok((await h.act(pending, 'cancelInvite', 'demo')).open)
  for (const s of [h, b]) await s.act(hosts, 'choose', 'mini')
  const invite = await send()
  const form = open(await b.panel(), 'pair')
  assert.equal((await b.data(form)).fields[1].value, '')
  forward.drop = true
  const failed = await b.act({ ...form, values: { invite, root: '' } }, 'join')
  assert.match(failed.error, /恢复/)
  assert.ok(!JSON.stringify([failed, b.calls, b.storage]).includes(invite))
  const recover = open(await b.panel(), 'pending')
  const row = (await b.data(recover)).rows[0]
  const result = await b.act(recover, 'recover', row.id)
  assert.ok(result.open, result.error)
  const project = await b.data(result.open)
  assert.equal(project.actions.find(a => a.primary).id, 'prepare.persistent')
  assert.match(project.fields[0].value, /Mirrors\/demo\/main$/)
  const prepared = await b.act(result.open, 'prepare.persistent')
  assert.ok(prepared.open, prepared.error)
  const dashboard = await b.panel()
  assert.match(dashboard.text, /双向认证成功.*已信任命令/)
  assert.doesNotMatch(dashboard.text, /仅已映射/)
  const task = open(dashboard, 'task')
  const detail = await b.data(task)
  assert.match(detail.body, /Mirrors\/demo\/main[\s\S]*hand_status.*hand_exec.*禁止回退/)
  assert.equal((await b.data(open(detail, 'jobs'))).rows.length, 0)
  const primary = d => d.actions.find(a => a.primary).id
  assert.match(primary(dashboard), /^pull\./)
  assert.equal((await b.action(primary(dashboard))).open.view, 'changes')
  reverse.drop = true
  await b.action('refresh')
  const broken = await b.panel()
  assert.match(broken.text, /反向认证失败/)
  assert.equal(primary(broken), 'refresh')
  await b.action('refresh')
  assert.match((await b.panel()).text, /双向认证成功/)
  assert.match((await h.panel()).text, /双向认证成功.*已信任命令/)
  hand.setup('--untrust', 'demo')
  assert.match((await h.panel()).text, /双向认证成功.*未开启可信命令/)
  await b.action('refresh')
  assert.match((await b.panel()).text, /未开启可信命令/)
  await b.action('close')
  b.activate()
  assert.equal(primary(await b.panel()), 'connect')
  await b.action('connect')
  assert.match(primary(await b.panel()), /^pull\./)
})

test('命令记录只读首尾与退出码，取消绑定当前项目、任务和一次确认', async () => {
  const s = configured()
  s.list.capabilities = ['jobs']
  const { task } = await prepared(s)
  const job = '1700000000000-12345678-abcd-abcd-abcd-123456789abc'
  const row = { job, started: 9000, status: 'running' }
  s.respond = ({ op, task }) => {
    if (op === 'jobs') return reply({ task, jobs: [row, { ...row, job: 'other', status: 'exited', exit: 9 }] })
    return reply({ task, ...row, stdout: 'start' + 'x'.repeat(10000), stderr: '', stdoutTail: 'last error' })
  }
  const entries = await s.data((await s.data(task)).actions.find(a => a.id === 'jobs').open)
  assert.match(entries.rows[0].title, /运行中.*前启动/)
  assert.match(entries.rows[1].title, /失败.*9/)
  const entry = entries.rows[0].actions[0].open
  const detail = await s.data(entry)
  assert.match(detail.body, /start.*\n.*省略.*\nlast error/)
  const cancel = detail.actions.find(a => a.destructive)
  assert.ok(cancel.confirm.includes(job))
  assert.ok((await s.act({ ...entry, params: { ...entry.params, job: 'other' } }, cancel.id)).error)
  assert.ok((await s.act(entry, cancel.id)).notice)
  assert.ok((await s.act(entry, cancel.id)).error)
  assert.equal(s.requests.filter(r => r.op === 'cancel').length, 1)
})

test('多台电脑保留独立筛选，在线优先且新配对解绑后不会自动恢复', async () => {
  const s = configured()
  s.list.projects[0].paired = true
  await s.act(await projectEntry(s), 'isolated')
  await s.act(hosts, 'choose', 'book')
  await s.act(await projectEntry(s), 'unbind')
  await s.act(hosts, 'choose', 'mini')
  assert.equal((await s.data(await projectEntry(s))).actions.find(a => a.primary).id, 'prepare.isolated')
  s.hosts[0].online = false
  assert.equal((await s.data(hosts)).rows[0].id, 'book')
  await s.act(hosts, 'choose', 'book')
  assert.equal((await s.data(await projectEntry(s))).actions.find(a => a.primary).id, 'persistent')
})

test('选端失败给出下一步，暂停明确保留对端权限', async () => {
  const s = configured()
  await s.ensure()
  s.storageFailure = true
  assert.match((await s.act(hosts, 'choose', 'book')).error, /未能保存电脑选择/)
  s.storageFailure = false
  s.failure = true
  assert.match((await s.act(hosts, 'choose', 'book')).error, /切换映射失败.*端口/)
  s.failure = false
  await s.tick(2000)
  assert.equal((await s.ensure()).mapping.hostId, 'book')
  await s.action('close')
  assert.match((await s.panel()).text, /仅暂停本机映射.*项目权限.*不变/)
})
