async function mapping() {
  const hostId = (await kettu.call('settings.get', 'host')).trim()
  const localPort = Number(await kettu.call('settings.get', 'local'))
  const remotePort = Number(await kettu.call('settings.get', 'remote'))
  return { hostId, localPort, remotePort }
}

function matches(t, m) {
  return t.hostId === m.hostId && t.localHost === '127.0.0.1' &&
    t.localPort === m.localPort && t.remotePort === m.remotePort
}

kettu.on('view.data', async () => {
  const actions = [
    { id: 'connect', label: '建立或复用隧道', primary: true },
    { id: 'refresh', label: '刷新主机与隧道' },
    { id: 'close', label: '关闭本插件全部隧道', destructive: true }
  ]
  try {
    const m = await mapping()
    const hosts = await kettu.call('remote.hosts.list')
    const tunnels = await kettu.call('remote.forward.list')
    const rows = [
      '请先在两端手动启动助手。隧道状态不代表助手已就绪。',
      '配置  ' + m.localPort + ' → ' + (m.hostId || '请设置主机 ID') + ':' + m.remotePort,
      ...tunnels.map(t => '已开  ' + t.localPort + ' → ' + t.hostId + ':' + t.remotePort),
      ...hosts.filter(h => !h.isSelf).map(h => (h.online ? '在线 ' : '离线 ') + h.name + '  ' + h.id)
    ]
    return { text: rows.join('\n').slice(0, 500), actions }
  } catch (e) {
    return { text: String(e).slice(0, 500), actions }
  }
})

let busy = false
kettu.on('view.action', async ({ action }) => {
  if (busy) return { error: '正在操作隧道' }
  busy = true
  try {
    if (action === 'refresh') return { notice: '已刷新' }
    const tunnels = await kettu.call('remote.forward.list')
    if (action === 'close') {
      for (const t of tunnels) await kettu.call('remote.forward.close', t.id)
      return { notice: '已关闭' }
    }
    if (action !== 'connect') throw Error('未知操作')
    const m = await mapping()
    const hosts = await kettu.call('remote.hosts.list')
    if (!hosts.some(h => h.id === m.hostId && !h.isSelf && h.online))
      throw Error('请在插件设置中填写在线对端的主机 ID')
    if (![m.localPort, m.remotePort].every(p => Number.isInteger(p) && p > 0 && p <= 65535))
      throw Error('端口须为 1–65535 的整数')
    if (tunnels.some(t => matches(t, m))) return { notice: '已复用隧道' }
    if (tunnels.length) throw Error('映射已更改，请先关闭旧隧道')
    const opened = await kettu.call('remote.forward.open', m)
    if (!matches(opened, m)) {
      await kettu.call('remote.forward.close', opened.id)
      throw Error('宿主返回了不同的映射，已关闭')
    }
    return { notice: '已建立隧道' }
  } catch (e) {
    return { error: String(e).slice(0, 300) }
  } finally {
    busy = false
  }
})
