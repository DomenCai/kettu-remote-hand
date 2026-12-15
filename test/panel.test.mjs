import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import fs from 'node:fs'

const json = name => JSON.parse(fs.readFileSync(name, 'utf8'))
const plugin = json('plugin.json')
const ext = plugin.extensions['sh.kettu']
const code = fs.readFileSync(ext.script, 'utf8')
const mapping = { hostId: 'mini', localPort: 43802, remotePort: 43801 }
const unrelated = { ...mapping, id: 'other', localHost: '127.0.0.1', localPort: 44000 }

function sandbox() {
  const settings = Object.fromEntries(ext.settings.map(s => [s.key, s.default ?? 'mini']))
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
          calls.push(structuredClone([name, ...args]))
          const [key, value] = args
          switch (name) {
            case 'storage.get': return storage[key] ?? null
            case 'storage.set':
              if (app.storageFailure) throw Error('disk full')
              storage[key] = structuredClone(value)
              return null
            case 'settings.get': return settings[key]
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
    tick(ms, elapsed = ms) {
      const [entry] = timers
      assert.equal(entry?.[1].ms, ms)
      timers.delete(entry[0])
      now += elapsed
      return entry[1].fn()
    },
    idle: () => assert.equal(timers.size, 0),
    ensure: (args = {}) => api.ensure_tunnel(args),
    event: () => handlers['session.started']({}),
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
  assert.equal(plugin.version, '0.2.0')
  assert.equal(plugin.version, json('package.json').version)
  assert.match(plugin.$schema, /1\.1\.0\/plugin\.schema/)
  assert.match(json('mcp.json').$schema, /1\.1\.0\/mcp\.schema/)
  assert.deepEqual(ext.permissions, ['remote.hosts', 'remote.forward', 'sessions.summary', 'tools'])
  assert.deepEqual(ext.events, ['session.started'])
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
  assert.match(panel.text, /自动连接已开启.*复用/)
  assert.match(panel.text, /手动启动助手/)
  assert.equal(panel.actions.length, 3)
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
  assert.match((await s.panel()).text, /填写对端/)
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
  assert.equal(s.opens().length, 1)
})
