import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import fs from 'node:fs'

const json = name => JSON.parse(fs.readFileSync(name, 'utf8'))
const plugin = json('plugin.json')
const ext = plugin.extensions['sh.kettu']
const code = fs.readFileSync(ext.script, 'utf8')
const mapping = { hostId: 'mini', localPort: 43802, remotePort: 43801 }

test('Kettu manifest, settings and tunnel lifecycle', async () => {
  assert.match(plugin.$schema, /1\.1\.0\/plugin\.schema/)
  assert.match(json('mcp.json').$schema, /1\.1\.0\/mcp\.schema/)
  assert.deepEqual(ext.permissions, ['remote.hosts', 'remote.forward'])
  assert.equal(ext.views[0].pane, true)
  const settings = Object.fromEntries(ext.settings.map(s => [s.key, s.default ?? '']))
  const handlers = {}
  const calls = []
  const hosts = [{ id: 'mini', name: 'Mac mini', online: false }]
  let tunnels = []
  let failure = false
  let mismatch = false
  const kettu = {
    on(name, fn) { handlers[name] = fn },
    async call(name, ...args) {
      calls.push([name, ...args])
      switch (name) {
        case 'settings.get': return settings[args[0]]
        case 'remote.hosts.list': return hosts
        case 'remote.forward.list': return [...tunnels]
        case 'remote.forward.open': {
          if (failure) throw Error('port busy')
          const opened = { ...args[0], id: 't1', localHost: '127.0.0.1', createdAt: Date.now() }
          if (mismatch) opened.localPort++
          tunnels.push(opened)
          return opened
        }
        case 'remote.forward.close':
          tunnels = tunnels.filter(t => t.id !== args[0])
          return null
        default: throw Error(name)
      }
    }
  }
  vm.runInNewContext(code, { kettu })
  const action = action => handlers['view.action']({ action, view: ext.views[0].id })
  const data = await handlers['view.data']({ view: ext.views[0].id })
  assert.match(data.text, /mini/)
  assert.equal(data.actions.length, 3)
  assert.ok((await action('connect')).error)
  settings.host = 'mini'
  assert.ok((await action('connect')).error)
  hosts[0].online = true
  settings.local = '0'
  assert.ok((await action('connect')).error)
  settings.local = '43802'
  assert.equal(calls.filter(c => c[0] === 'remote.forward.open').length, 0)
  failure = true
  assert.match((await action('connect')).error, /port busy/)
  failure = false
  mismatch = true
  assert.ok((await action('connect')).error)
  assert.equal(tunnels.length, 0)
  mismatch = false
  const results = await Promise.all([action('connect'), action('connect')])
  assert.equal(results.filter(r => r.notice).length, 1)
  assert.match((await action('connect')).notice, /复用/)
  assert.equal(tunnels.length, 1)
  const opens = calls.filter(c => c[0] === 'remote.forward.open')
  assert.equal(opens.length, 3)
  assert.deepEqual(structuredClone(opens[2]), ['remote.forward.open', mapping])
  settings.remote = '43803'
  assert.ok((await action('connect')).error)
  assert.ok((await action('close')).notice)
  assert.deepEqual(calls.at(-1), ['remote.forward.close', 't1'])
  assert.equal(tunnels.length, 0)
  assert.ok((await action('close')).notice)
  assert.ok(calls.some(c => c.length === 1 && c[0] === 'remote.hosts.list'))
  assert.ok(calls.some(c => c.length === 1 && c[0] === 'remote.forward.list'))
})
