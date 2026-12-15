// 一个脚本实例只管理本机设置中的一条回环映射。
const interval = 15000
let timer, running, last
let generation = 0
let delay = 0
let preference = Promise.resolve()
let preferenceError = ''
let hosts = []

async function mapping() {
  const [host, local, remote] = await Promise.all(
    ['host', 'local', 'remote'].map(key => kettu.call('settings.get', key))
  )
  const port = value => /^\d+$/.test(value.trim()) ? Number(value) : 0
  return { hostId: host.trim(), localPort: port(local), remotePort: port(remote) }
}

function same(a, b) {
  return a && b && a.hostId === b.hostId &&
    a.localPort === b.localPort && a.remotePort === b.remotePort
}

function matches(t, m) {
  return t.localHost === '127.0.0.1' && same(t, m)
}

function invalid(m) {
  if (!m.hostId || m.hostId.length > 128) return '请在插件设置中填写对端主机 ID'
  if (![m.localPort, m.remotePort].every(p => Number.isInteger(p) && p > 0 && p <= 65535))
    return '端口须为 1–65535 的整数'
  return ''
}

async function reconcile(version, status) {
  await preference
  status.paused = !!preferenceError || (await kettu.call('storage.get', 'paused')) === true
  const m = status.mapping = await mapping()
  const previous = await kettu.call('storage.get', 'managed')
  const tunnels = await kettu.call('remote.forward.list')
  if (version !== generation) return

  // 宿主重启可能重新分配隧道 ID，只对当前列表里完整匹配的映射操作。
  const active = tunnels.find(t => matches(t, m))
  for (const t of tunnels) {
    if ((matches(t, previous) && !matches(t, m)) || (status.paused && matches(t, m))) {
      await kettu.call('remote.forward.close', t.id)
    }
  }
  if (preferenceError) throw Error(preferenceError)
  if (status.paused) return ['paused', '已手动暂停，仅面板「连接并恢复自动」可恢复']

  hosts = await kettu.call('remote.hosts.list')
  if (version !== generation) return
  const problem = invalid(m)
  if (problem) return ['invalid', problem]
  const host = hosts.find(h => h.id === m.hostId && !h.isSelf)
  if (!host || !host.online) {
    if (active) await kettu.call('remote.forward.close', active.id)
    return ['retry', host ? '对端离线' : '未找到已配对的对端']
  }

  if (tunnels.some(t => t.localPort === m.localPort && !matches(t, m) && !matches(t, previous)))
    return ['retry', '本地端口已有其他映射，未操作该隧道']

  // 打开前记住目标。即使重载时设置已变，也能回收上一条映射。
  if (!same(previous, m)) await kettu.call('storage.set', 'managed', m)
  if (version !== generation) return
  if (active) return ['mapped', '已复用回环映射']
  const opened = await kettu.call('remote.forward.open', m)
  if (!matches(opened, m)) {
    await kettu.call('remote.forward.close', opened.id)
    throw Error('宿主返回了不同的映射，已关闭')
  }
  // 打开期间若暂停或改配置，下一轮先核对并清理旧映射，不发布过期结果。
  if (version === generation && !same(m, await mapping())) generation++
  return ['mapped', '已建立回环映射']
}

async function pump() {
  try {
    for (;;) {
      const version = generation
      const status = { paused: null, assistantChecked: false }
      let result
      try {
        result = await reconcile(version, status)
      } catch (error) {
        result = ['retry', String(error).slice(0, 180)]
      }
      if (version !== generation) continue
      const [state, reason] = result
      delay = state === 'retry' ? Math.min(delay * 2 || 2000, 60000) : 0
      last = { ...status, state, reason, retryAt: delay ? Date.now() + delay : null }
      if (state === 'mapped' || state === 'retry') timer = setTimeout(startCheck, delay || interval)
      return last
    }
  } finally {
    running = null
  }
}

// 宿主触发前已移除一次性定时器。无论系统时钟如何变化，到时必须进入下一轮。
function startCheck() {
  if (running) return running
  clearTimeout(timer)
  running = pump()
  return running
}

function check() {
  if (!running && last?.state === 'retry') return Promise.resolve(last)
  return startCheck()
}

function changed() {
  generation++
  delay = 0
  last = null
  return check()
}

function manual(paused) {
  // 暂停的持久化不等待正在进行的网络请求。连续点击按接收顺序写入。
  preference = preference.then(async () => {
    try {
      await kettu.call('storage.set', 'paused', paused)
      preferenceError = ''
    } catch (error) {
      preferenceError = '无法保存开关，本次已暂停，重载前请重试。' + String(error)
    }
  })
  return changed()
}

kettu.on('session.started', check)
kettu.on('settings.changed', changed)
exports.ensure_tunnel = (args = {}) => {
  if (Object.keys(args).length) throw Error('只允许检查本机配置，不接受参数')
  return check()
}

kettu.on('view.data', async () => {
  const { paused, mapping: m, reason, retryAt } = await check()
  const mode = paused === null ? '状态未知' : paused ? '自动连接已暂停' : '自动连接已开启'
  const rows = [
    mode + ' · ' + reason,
    ...(retryAt ? [Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)) + ' 秒后重试'] : []),
    '仅核对隧道。请在两端手动启动助手。',
    ...(m ? ['配置  ' + m.localPort + ' → ' + (m.hostId || '未设置') + ':' + m.remotePort] : []),
    ...hosts.filter(h => !h.isSelf).map(h => (h.online ? '在线 ' : '离线 ') + h.name + '  ' + h.id)
  ]
  return {
    text: rows.join('\n').slice(0, 500),
    actions: [
      { id: 'connect', label: '连接并恢复自动', primary: true },
      { id: 'refresh', label: '刷新主机与隧道' },
      { id: 'close', label: '关闭并暂停自动连接', destructive: true }
    ]
  }
})

kettu.on('view.action', async ({ action }) => {
  if (action === 'refresh') {
    await check()
    return { notice: '已刷新' }
  }
  if (action !== 'connect' && action !== 'close') return { error: '未知操作' }
  const { state, reason } = await manual(action === 'close')
  return state === 'mapped' || state === 'paused' ? { notice: reason } : { error: reason }
})

// Kettu 按需加载 QuickJS。加载即检查，事件、面板和工具共享同一个进行中的请求。
check()
