// 面板测试共用：在 vm 里运行 sh.kettu/main.js 的假 Kettu 宿主，以及按 Kettu 视图规则的校验。
import assert from 'node:assert/strict'
import vm from 'node:vm'
import fs from 'node:fs'

const plugin = JSON.parse(fs.readFileSync('plugin.json', 'utf8'))
const ext = plugin.extensions['sh.kettu']
const code = fs.readFileSync(ext.script, 'utf8')
const kinds = Object.fromEntries(ext.views.map(v => [v.id, v.kind]))
const icons = new Set(['alert', 'bell', 'branch', 'bug', 'calendar', 'chart', 'check', 'clock', 'code', 'comment', 'database', 'file', 'flag', 'folder', 'globe', 'info', 'link', 'list', 'lock', 'mail', 'play', 'plus', 'pull-request', 'reload', 'rocket', 'search', 'settings', 'sparkles', 'star', 'tag', 'tool', 'trash', 'user'])
const tick = () => new Promise(resolve => setImmediate(resolve))
export const settle = async () => { for (let i = 0; i < 20; i++) await tick() }

// 假 Kettu 宿主：一台电脑上的插件脚本。bus 把 remote.stream 投递给同名主机。
// 与 Kettu 0.1.83 起一致：remote.message 的 fromHostId 是发送方的主机 id；oldKettu 为 true 时模拟旧版给设备 id。
// projects 记下 projects.add 收到的目录，projectOutcome 决定用户的选择（默认确认添加）。
// helper 提供 fetch(url, init) → {status, body}；forward(hostId, remotePort) 决定隧道的本机端口。
export function computer(hostId, name, bus, { apiUrl = 'http://127.0.0.1:43813', helper, forward } = {}) {
  const pc = {
    hostId, name, storage: {}, tunnels: [], calls: [], status: null, handlers: {}, exports: {}, projects: [], projectOutcome: 'added',
    settings: { apiUrl }, helper,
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
        // 与真实 Kettu 一致：只列已配对的其他电脑，不含本机。
        case 'remote.hosts.list': return [...bus.values()].filter(o => o !== pc).map(o => ({ id: o.hostId, name: o.name, platform: 'darwin', online: !o.offline }))
        case 'sessions.list': return { sessions: structuredClone(pc.sessions ?? []) }
        case 'sessions.start': (pc.started ??= []).push(key); return { id: 'started-' + pc.started.length, title: key.title ?? null }
        case 'projects.add': {
          const outcome = pc.projects.includes(key.path) ? 'already_registered' : pc.projectOutcome
          if (outcome === 'added') pc.projects.push(key.path)
          return { outcome, added: outcome === 'added', project: ['added', 'already_registered'].includes(outcome) ? { path: key.path, name: key.path.split('/').pop() } : null }
        }
        case 'remote.forward.list': return structuredClone(pc.tunnels)
        case 'remote.forward.open': {
          const t = { id: 't' + (++n), hostId: key.hostId, remotePort: key.remotePort, localHost: '127.0.0.1', localPort: forward ? forward(key.hostId, key.remotePort) : 50000 + n, createdAt: 1 }
          pc.tunnels.push(t)
          return t
        }
        case 'remote.forward.close': pc.tunnels = pc.tunnels.filter(t => t.id !== key); return null
        case 'remote.stream.send': {
          const to = bus.get(key.hostId)
          if (!to || to.offline) throw new Error('host offline')
          assert.ok(JSON.stringify(key.payload).length < 256 * 1024)
          setImmediate(() => to.handlers['remote.message']({ fromHostId: pc.oldKettu ? 'device-' + hostId : hostId, channel: key.channel, payload: structuredClone(key.payload) }))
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
export function validate(view, v) {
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

