// 一个脚本实例只管理本机设置中的一条回环映射。
const interval = 15000
let timer, running, last
let generation = 0
let delay = 0
let preference = Promise.resolve()
let preferenceError = ''
let catalog, report, preview, busy
let ticket, probe, checking
const upgrade = '旧助手缺少配对能力。请两端先从原来源更新并重新载入插件，再双击新版 RemoteHand.command 升级助手。'
const launch = '双击包顶层 RemoteHand.command 启动本机助手，核对其输出的面板端口。'
let warning = ''

function apiPort(url) {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(url)
  return match && Number(match[1]) <= 65535 ? Number(match[1]) : 0
}

async function mapping() {
  const [host, local, remote] = await Promise.all(
    ['host', 'local', 'remote'].map(key => kettu.call('settings.get', key))
  )
  const selected = await kettu.call('storage.get', 'computer')
  const hostId = selected?.legacy === host.trim() ? selected.id : host.trim()
  const port = value => /^\d+$/.test(value.trim()) ? Number(value) : 0
  return { hostId, localPort: port(local), remotePort: port(remote) }
}

function same(a, b) {
  return a && b && a.hostId === b.hostId &&
    a.localPort === b.localPort && a.remotePort === b.remotePort
}

function matches(t, m) {
  return t.localHost === '127.0.0.1' && same(t, m)
}

function invalid(m) {
  if (!m.hostId || m.hostId.length > 128) return '未设置对端，请选择已配对电脑'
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
  if (status.paused) return ['paused', '已手动暂停本机映射，项目权限不变。点「连接并恢复自动」恢复']

  const problem = invalid(m)
  if (problem) return ['invalid', problem]
  if (m.localPort === apiPort(await kettu.call('settings.get', 'apiUrl'))) {
    if (active) await kettu.call('remote.forward.close', active.id)
    return ['invalid', '本地隧道不能占用助手面板端口']
  }
  const hosts = await kettu.call('remote.hosts.list')
  if (version !== generation) return
  const host = hosts.find(h => h.id === m.hostId && !h.isSelf)
  status.computer = host?.name?.slice(0, 64)
  if (!host || !host.online) {
    if (active) await kettu.call('remote.forward.close', active.id)
    return ['retry', host ? '对端离线，请唤醒对方电脑并打开 Kettu' : '未找到对端，请重新选择已配对电脑']
  }

  if (tunnels.some(t => t.localPort === m.localPort && !matches(t, m) && !matches(t, previous)))
    return ['retry', '本地端口已有其他映射，未操作该隧道']

  // 打开前记住目标。即使重新载入时设置已变，也能回收上一条映射。
  if (!same(previous, m)) await kettu.call('storage.set', 'managed', m)
  if (version !== generation) return
  if (active) return ['mapped', '已复用回环映射']
  status.reopened = true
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
        status.failed = true
        result = ['retry', String(error).slice(0, 180)]
      }
      if (version !== generation) continue
      const [state, reason] = result
      delay = state === 'retry' ? Math.min(delay * 2 || 2000, 60000) : 0
      if (state !== 'mapped' || last?.state !== 'mapped' || status.reopened) probe = null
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
  catalog = report = preview = null
  ticket = probe = checking = null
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
      preferenceError = '无法保存开关，本次已暂停，重新载入前请重试。' + String(error)
    }
  })
  return changed()
}

let activityAt = 0
function activity() {
  const now = Date.now()
  if (now >= activityAt && now - activityAt < 5000) return
  activityAt = now
  return check()
}
kettu.on('session.started', check)
kettu.on('session.toolFinished', activity)
kettu.on('session.turnEnded', activity)
kettu.on('action.run', async () => {
  await check()
  return { open: { view: 'tunnels' } }
})
kettu.on('settings.changed', changed)
exports.ensure_tunnel = (args = {}) => {
  if (Object.keys(args).length) throw Error('只允许检查本机配置，不接受参数')
  return check()
}

const modes = { persistent: '常驻镜像', isolated: '独立任务' }
const roles = { hand: '源电脑（Hand）', brain: '镜像电脑（Brain）' }
const stale = '页面已过期，请返回首页重新读取授权项目'
const tooLarge = '结果过大，无法完整显示。请在本机用 CLI 核对'
const expired = '预览已过期或文件已变化，请重新检查差异'
const unknown = '操作结果未知，请先核对双端任务和实际文件，勿重复操作'
const denied = '助手拒绝认证，请核对本机面板令牌'
const button = (id, label, options) => ({ id, label, ...options })
const link = (view, label, params, options) => button(view, label, { ...options, open: { view, params } })
const field = (label, value) => ({ label, value, mono: true })
const badge = (text, tone = 'neutral') => ({ text, tone })
const nonce = () => kettu.call('random.bytes', 12)

class PanelError extends Error {}

function requirePanel(ok, reason = stale) {
  if (!ok) throw new PanelError(reason)
}

function message(error) {
  return error instanceof PanelError ? error.message : '无法读取或保存面板配置，请检查插件权限和本机设置'
}

async function credentials() {
  const url = await kettu.call('settings.get', 'apiUrl')
  const port = apiPort(url)
  requirePanel(port, url ? '地址只允许 http://127.0.0.1:端口' : 'apiUrl 已留空，Kettu 不会授权。请在设置填 http://127.0.0.1:43803 或本机自定义面板地址')
  const token = await kettu.call('settings.secret', 'apiToken')
  requirePanel(token && /^[a-f0-9]{64}$/.test(token), '双击包顶层 RemoteHand.command 选角色并复制密钥，在插件设置的 apiToken 粘贴一次。已有配置选 s 复制。')
  return { port, token }
}

function assistantError(reason) {
  if (/trusted execution disabled/.test(reason)) return '请在源电脑双击 RemoteHand.command，选 s 和项目编号，按需授权命令'
  if (/approve-root/.test(reason)) return '请在源电脑双击 RemoteHand.command 选 s 重新授权该目录，或仅开通文件同步'
  if (/recover first/.test(reason)) return '请刷新首页，在待完成配对中恢复已提交绑定，不要重复接入'
  if (/already pending/.test(reason)) return '请刷新首页，先取消该项目之前的邀请'
  if (/invitation/.test(reason)) return '邀请无效或已过期。核对两机时间，检查待完成配对后再申请新邀请'
  if (/empty mirror|overlap|ambiguous|duplicate|canonical|git failed|ENOENT|key already/.test(reason))
    return '请检查项目名和目录是否重复。源目录须为有提交的 Git 根，镜像请用独立空目录'
  if (/reverse tunnel/.test(reason)) return '反向认证失败，请在对端打开远程助手，检查是否暂停、选对本机和端口'
  if (/peer rejected|connection failed|^operation denied/.test(reason)) return '请核对两端助手是否已升级并启动、互选电脑、项目配对及系统时间'
  if (/too large|over \d+ MiB|larger than|too_large|过大/i.test(reason)) return tooLarge
  if (/timeout|timed out|超时/i.test(reason)) return '助手请求超时，请检查两端助手与转发状态'
  if (/stale review|not ready/i.test(reason)) return expired
  if (/branch drift|branch history/.test(reason)) return '源项目分支已变化，请核对原分支'
  if (/project or operation denied|unknown task/.test(reason)) return '请核对项目授权和任务是否仍有效'
  if (/existing main is not empty/.test(reason)) return '常驻目录非空，请保留原内容并检查目录配置'
  if (/deletion unsupported/.test(reason)) return '有文件被删除、改名或忽略，请先检查差异'
  if (/conflict|unsupported|ignored/.test(reason)) return '存在冲突或不支持的文件，请检查差异'
  return '助手请求失败，请核对双方助手、项目配对及隧道'
}

// 只由用户操作调用。宿主单次等待 30 秒，network.fetch 最多返回 256 KiB。
async function request(body, version, started) {
  const { state, mapping: m, computer, paused } = await check()
  const { port, token } = await credentials()
  const tunnels = await kettu.call('remote.forward.list')
  requirePanel(version === generation)
  const local = ['list', 'invite', 'cancelInvite'].includes(body.op) ||
    (catalog?.role === 'hand' && ['jobs', 'wait', 'cancel'].includes(body.op))
  requirePanel(m && paused === false, '已暂停或状态未知，请先恢复自动连接')
  requirePanel(local || state === 'mapped', '请先选择在线电脑并连接隧道')
  requirePanel(port !== m.localPort && port !== m.remotePort && !tunnels.some(t => t.localPort === port),
    '面板端口不能使用隧道或对端助手端口')
  requirePanel(local || tunnels.some(t => matches(t, m)), '隧道已断开，未发送请求')
  if (body.op !== 'list') {
    requirePanel(catalog?.port === port && same(catalog.mapping, m))
  }
  const url = 'http://127.0.0.1:' + port + '/v1'
  // 新旧面板均对未认证请求返回固定拒绝。误填其他服务或隧道时不发送令牌。
  const headers = { 'Content-Type': 'application/json' }
  const test = await kettu.call('network.fetch', url, {
    method: 'POST', timeoutMs: 2000, headers, body: '{}'
  }).catch(() => null)
  requirePanel(test?.status === 403 && test.body === '{"error":"denied"}', launch)
  const current = await kettu.call('remote.forward.list')
  requirePanel(version === generation && !current.some(t => t.localPort === port) &&
    (local || current.some(t => matches(t, m))), '映射已变化，请刷新连接')
  if (body.op === 'apply') requirePanel(preview && Date.now() < preview.expires, expired)
  const timeoutMs = Math.min(body.op === 'probe' ? 6000 : 20000, 26000 - (Date.now() - started))
  requirePanel(timeoutMs >= 1000, '等待隧道超时，未发送请求')
  const mutate = ['prepare', 'refresh', 'apply', 'cancel'].includes(body.op)
  const pairing = ['invite', 'join', 'recover', 'cancelInvite'].includes(body.op)
  let received = false
  try {
    const response = await kettu.call('network.fetch', url, {
      method: 'POST', timeoutMs, body: JSON.stringify(body),
      headers: { ...headers, Authorization: 'Bearer ' + token }
    })
    requirePanel(version === generation, '请求期间配置已改变')
    requirePanel(response.status !== 403 && response.status !== 401, denied)
    requirePanel(response.body.length <= 256 * 1024, tooLarge)
    const result = JSON.parse(response.body)
    received = response.status === 200 && !!result.error
    if (response.status !== 200 || result.error) throw new PanelError(assistantError(result.error))
    const value = result.value
    const invalid = '助手返回结果不完整'
    requirePanel(value && !JSON.stringify(value).includes(token), invalid)
    if (body.op === 'list') {
      requirePanel(value.version === '0.4.0' && ['brain', 'hand'].includes(value.role) &&
        Array.isArray(value.projects) && value.projects.every(validProject), '请核对本机助手版本和项目配置')
      return { ...value, capabilities: Array.isArray(value.capabilities) ? value.capabilities : [],
        port, mapping: m, computer: computer || m.hostId.slice(0, 8) || '尚未选择' }
    }
    if (pairing || body.op === 'probe') {
      requirePanel(/^[a-zA-Z0-9_-]{1,64}$/.test(value.project) &&
        (!body.project || body.project === value.project), invalid)
      return value
    }
    if (['jobs', 'wait', 'cancel'].includes(body.op)) {
      requirePanel(value.task === body.task && (body.op === 'jobs' ? Array.isArray(value.jobs) : value.job === body.job), invalid)
      return value
    }
    if (body.op === 'prepare') {
      requirePanel(validTask(value) && value.mode === body.mode && value.path, invalid)
    } else {
      requirePanel(value.task === body.task && Array.isArray(value.changes) &&
        value.changes.every(c => relative(c.name) && typeof c.state === 'string') &&
        Array.isArray(value.written), invalid)
      if (body.op === 'apply') {
        requirePanel(value.written.length === 1 && value.written[0] === body.paths[0], invalid)
      }
    }
    return value
  } catch (error) {
    const reason = error instanceof PanelError ? error.message : assistantError(String(error))
    if (pairing && !received && reason !== denied) {
      warning = '配对结果未知。刷新首页核对项目、待完成配对和对端状态，勿重复提交。'
      throw new PanelError(warning)
    }
    if (mutate && reason !== expired && reason !== denied) {
      catalog = report = preview = null
      warning = body.project + ' · ' + reason + '。' + unknown
      throw new PanelError(warning)
    }
    throw new PanelError(reason)
  }
}

function validTask(t) {
  return typeof t.task === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(t.task) &&
    ['persistent', 'isolated'].includes(t.mode) && (t.path === undefined || typeof t.path === 'string')
}

function validProject(p) {
  return typeof p.project === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(p.project) &&
    typeof p.root === 'string' && Array.isArray(p.tasks) && p.tasks.every(validTask)
}

function relative(name) {
  return typeof name === 'string' && name.length <= 500 && !/[\x00-\x1f\x7f\\:\u202a-\u202e\u2066-\u2069]/.test(name) &&
    name.split('/').every(part => part && part !== '.' && part !== '..')
}

const clock = time => [3600, 60, 1].map((d, i) =>
  String(Math.floor(time / 1000 / d) % (i ? 60 : 24)).padStart(2, '0')).join(':') + ' UTC'
const supported = op => catalog.capabilities.includes(op)
const pairLabel = () => catalog.role === 'hand' ? '生成项目邀请' : '用邀请码接入'
const pending = () => catalog.pendingInvites || catalog.pendingJoins || []
const projectParams = p => ({ list: catalog.id, project: p.project })

async function verify(send, p) {
  const data = catalog
  let text, ok = false
  try {
    const result = await send({ op: 'probe', project: p.project })
    requirePanel(result.ok === true && result.roundTrip === true, '未完成双向认证，请检查反向隧道')
    ok = true
    text = '双向认证成功 · ' + (result.peerCapabilities?.includes('exec') ?
      result.trustedExec ? '已信任命令' : '未开启可信命令' : '请升级对端助手以使用命令')
  } catch (error) {
    ok = false
    text = '未验证 · ' + message(error)
  }
  requirePanel(catalog === data)
  probe = { project: p.project, ok, text, at: Date.now() }
  return text
}

function lastProbe(p) {
  return probe?.project === p.project ? clock(probe.at) + ' · ' + probe.text : '尚未检查双向认证'
}

async function home() {
  if (checking) return checking
  const version = generation
  checking = dashboard(version).finally(() => {
    if (generation === version) checking = null
  })
  return checking
}

async function dashboard(version) {
  const started = Date.now()
  const send = body => request(body, version, started)
  const { paused, mapping: m, computer, reason, retryAt, state, failed } = await check()
  const hosts = await kettu.call('remote.hosts.list').catch(() => [])
  const name = computer || hosts.find(h => h.id === m?.hostId && !h.isSelf)?.name?.slice(0, 64)
  const wait = retryAt ? ' · ' + Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)) + ' 秒后重试' : ''
  let repair = false
  const peer = '对端  ' + (name || m?.hostId?.slice(0, 8) || '未选择')
  let connection = peer + ' · ' +
    (paused ? (failed ? '自动连接已暂停，关闭映射失败，请检查转发权限和现有隧道' : '自动连接已暂停') : state === 'mapped' ? '仅已映射 · ' + reason :
      (failed ? '检查转发权限和端口占用' : reason) + wait)
  const rows = [warning]
  const actions = []
  if (preferenceError) {
    actions.push(button('close', '重新保存暂停状态', { primary: true }))
  } else if (paused) {
    rows.push('仅暂停本机映射，面板不再访问助手。对端仍可连接，项目权限和运行中的命令不变。需关闭可信执行请在源电脑双击 RemoteHand.command，选 s 和项目编号。')
    actions.push(button('connect', '连接并恢复自动', { primary: true, icon: 'play' }))
  } else if (!busy) {
    let ready = false
    try {
      await readProjects(send, version)
      ready = true
    } catch (error) {
      if (version === generation) catalog = null
      rows.push('本机助手  ' + message(error))
    }
    requirePanel(version === generation)
    if (ready) {
      const hand = catalog.role === 'hand'
      const params = { list: catalog.id }
      const usable = supported(hand ? 'invite' : 'join')
      const chosen = catalog.projects.filter(p => p.mode)
      const p = chosen.length === 1 && chosen[0]
      const stable = p && p.mode === 'persistent' && p.tasks.find(t => t.mode === 'persistent')
      rows.unshift('本机 · ' + roles[catalog.role] + ' · 助手可用 ' + clock(Date.now()))
      if (!usable) rows.push(upgrade)
      else if (!supported('jobs')) rows.push('旧助手不支持命令记录。请从原来源重新载入后重启新版助手。')
      if (!hosts.some(h => !h.isSelf)) rows.push('请先在 Kettu 配对另一台电脑，再选择对端。')
      else if (state !== 'mapped') rows.push('请两端互选在线电脑，检查转发权限及端口。')
      const mapped = state === 'mapped'
      repair = !!name && !mapped
      if (!name) actions.push(link('hosts', '选择已配对电脑'))
      if (pending().length) {
        rows.push(hand ? '等待镜像电脑接入，完成后刷新。' : '有未完成的接入，请核对源端后恢复绑定。')
        actions.push(link('pending', hand ? '查看或取消邀请' : '恢复已提交绑定', params))
      }
      if (p) {
        if (mapped && supported('probe') && (probe?.project !== p.project || Date.now() - probe.at >= 15000))
          await verify(send, p)
        if (mapped && supported('probe')) {
          repair = !probe?.ok
          if (!repair) connection = peer + ' · 已连接'
        }
        rows.push(p.project + ' · ' + lastProbe(p))
        if (stable) {
          const target = { ...projectParams(p), task: stable.task }
          if (mapped && !repair) actions.push(button('pull.' + catalog.id, '刷新常驻镜像 · ' + p.project.slice(0, 40),
            { icon: 'reload', confirm: '拉取 ' + p.project + ' 的安全变更？保留镜像编辑和双方冲突。' }))
          actions.push(link('task', '复制路径与派发说明 · 检查差异', target))
        } else actions.push(link('project', '打开 ' + p.project.slice(0, 50), projectParams(p)))
      }
      if (catalog.projects.length) actions.push(button('list', '全部项目与任务', { icon: 'folder' }))
      else if (usable) rows.push(hand ? '选真实 Git 根，邀请镜像电脑。' : '请在源电脑生成一次性邀请。')
      if (usable && (hand || mapped)) actions.push(link('pair', pairLabel(), params))
    }
  } else rows.push('操作进行中，请等待完成后刷新。')
  if (!actions.some(a => a.id === 'hosts')) actions.push(link('hosts', name ? '切换电脑' : '选择已配对电脑'))
  if (warning) actions.push(button('acknowledge', '已核对双端结果，清除提示'))
  const refresh = button('refresh', '重新检查连接与助手', { icon: 'reload' })
  if (repair || (actions[0].id === 'hosts' && (name || !catalog))) actions.unshift(refresh)
  else actions.push(refresh)
  actions[0].primary = true
  if (!paused && !preferenceError) actions.push(button('close', '手动暂停本机映射', { destructive: true, icon: 'lock', description: '仅暂停本机映射，不撤销对端权限或停止命令。' }))
  rows.splice(1, 0, connection)
  return { text: rows.filter(Boolean).join('\n'), actions }
}

async function computers() {
  const hosts = await kettu.call('remote.hosts.list')
  const { hostId } = await mapping()
  return {
    rows: hosts.filter(h => !h.isSelf).sort((a, b) => Number(b.online) - Number(a.online)).map(h => ({
      id: h.id, title: h.name || h.id, subtitle: h.id, icon: 'globe',
      badges: [badge(h.online ? '在线' : '离线', h.online ? 'success' : 'neutral')],
      actions: [button('choose', h.id === hostId ? '已选择' : '选择电脑', {
        disabled: h.id === hostId, destructive: true,
        confirm: '将受管隧道切换到 ' + (h.name || '').slice(0, 100) + '（' + h.id + '）？请核对配对身份。暂停状态不变。'
      })]
    })),
    empty: { title: '没有可选电脑', description: '请先在 Kettu 中配对另一台电脑，再刷新列表。' }
  }
}

function plain(text) {
  const fence = '`'.repeat((text.match(/`+/g) || []).reduce((n, s) => Math.max(n, s.length + 1), 3))
  return fence + 'text\n' + text + '\n' + fence
}

const codePattern = /^RH1\.([\w-]{1,64})\.(\d{13})\.[\w-]{44}\.[\w-]{43}$/
function pairForm(params) {
  requirePanel(catalog && params.list === catalog.id)
  const hand = catalog.role === 'hand'
  const root = catalog.approvedRoot || ''
  const allow = catalog.approvedExec === true && catalog.approvalExpiresAt > Date.now()
  requirePanel(supported(hand ? 'invite' : 'join'), upgrade)
  requirePanel(root.length <= 2000, tooLarge)
  const fields = hand ? [
    { key: 'root', type: 'text', label: '源电脑 · 真实 Git 根目录', required: true, value: root,
      maxLength: 2000, description: '绝对路径或 ~/，配对方可读取项目并写回文件。只邀请可信电脑。' },
    { key: 'project', type: 'text', label: '项目名（留空取目录名）', value: '', maxLength: 64 },
    { key: 'access', type: 'choice', label: '配对权限', value: allow ? 'exec' : 'files',
      options: [{ value: 'files', label: '文件同步' }, ...(allow ? [{ value: 'exec', label: '文件同步和可信命令' }] : [])],
      description: allow ? '仅限本机刚授权的目录。配对方可用本机账户执行任意命令，无需逐条确认，权限不限于项目文件。' :
        '要同时允许命令，请双击 RemoteHand.command 选 s，输入根目录并授权，再刷新首页。' }
  ] : [
    { key: 'invite', type: 'text', label: '镜像电脑 · 粘贴一次性邀请码', value: '', required: true, maxLength: 200,
      description: '输入可见。仅在这里粘贴，勿发聊天。确认来自所选源电脑，接入后清空剪贴板。' },
    { key: 'root', type: 'text', label: '镜像目录（可留空）', value: '', maxLength: 2000,
      placeholder: '~/Mirrors/<项目名>/main', description: '使用独立空目录。配对后默认常驻镜像，可另建独立任务。' }
  ]
  return { scope: [roles[catalog.role], catalog.computer], fields,
    submit: button(hand ? 'invite' : 'join', pairLabel(), { confirm: hand ?
      '确认所选目录和权限？下一页会明文显示邀请码。仅交给可信接收者，五分钟内限用一次，配对授权长期有效。' : '确认与所选源电脑建立长期项目绑定？请核对电脑身份，接入后清空剪贴板。' }) }
}

function waiting(params) {
  requirePanel(catalog && params.list === catalog.id)
  const hand = catalog.role === 'hand'
  return { rows: pending().map(item => {
    const show = ticket?.project === item.project && ticket.expiresAt === item.expiresAt
    return { id: item.id || item.project, title: item.project, subtitle: item.root,
      badges: [badge(hand ? '到期 ' + clock(item.expiresAt) : '等待恢复')],
      actions: [...(show ? [link('ticket', '查看邀请码', params)] : []),
        button(hand ? 'cancelInvite' : 'recover', hand ? '取消邀请' : '恢复绑定', {
          destructive: hand, confirm: (hand ? '仅撤销未使用的邀请？' : '仅核实源端已提交的密钥并完成本机绑定，不会重新发送邀请。') + item.project
        })] }
  }), empty: { title: '没有待完成配对' } }
}

async function pairAction({ view, action, row, params, values }, send, version) {
  requirePanel(catalog && params.list === catalog.id && supported(action))
  const hand = catalog.role === 'hand'
  let result
  if (view === 'pair') {
    const root = values.root.trim()
    requirePanel(!root.includes('RH1.') && (!root || root.startsWith('/') || root.startsWith('~/')), '请填写绝对路径或 ~/ 路径，勿在目录中填写凭证')
    if (hand) {
      requirePanel(action === 'invite' && root && /^[\w-]{0,64}$/.test(values.project), '请核对目录及英文项目名')
      const trustedExec = values.access === 'exec'
      requirePanel(!trustedExec || (catalog.approvedExec && root === catalog.approvedRoot &&
        catalog.approvalExpiresAt > Date.now()), '命令仅限刚授权的源目录，请重新授权或选择文件同步')
      const value = await send({ op: action, project: values.project, root, trustedExec })
      const match = codePattern.exec(value.invite)
      requirePanel(match && match[1] === value.project && Number(match[2]) === value.expiresAt)
      ticket = { ...value, trustedExec }
      return { open: { view: 'ticket', params: { list: catalog.id } } }
    }
    const invite = values.invite.trim()
    const match = codePattern.exec(invite)
    requirePanel(action === 'join' && match && Number(match[2]) > Date.now(), '邀请码格式错误或已过期，请核对两端时间和完整内容')
    result = await send({ op: action, invite, root })
    requirePanel(result.project === match[1])
  } else {
    const item = pending().find(i => (i.id || i.project) === row)
    requirePanel(item && action === (hand ? 'cancelInvite' : 'recover'))
    result = await send({ op: action, project: item.project, ...(hand ? {} : { id: item.id }) })
    if (hand && ticket?.project === item.project) ticket = null
  }
  if (hand) return { open: { view: 'tunnels' }, notice: '邀请已取消' }
  try {
    await readProjects(send, version)
    const p = catalog.projects.find(p => p.project === result.project)
    requirePanel(p)
    return { open: { view: 'project', params: projectParams(p) }, notice: '已配对，准备常驻镜像即可开始' }
  } catch {
    return { open: { view: 'tunnels' }, notice: '绑定已完成，请刷新项目列表，勿重复接入' }
  }
}

function commandStatus(r) {
  if (r.status === 'exited') return r.exit === 0 ? '成功' : '失败 · ' + (r.signal || '退出码 ' + r.exit)
  return ({ running: '运行中', cancelled: '已取消', timeout: '超时', failed: '启动或执行失败' })[r.status] || '结果未知'
}

function age(started) {
  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000))
  return (seconds < 60 ? seconds + ' 秒' : seconds < 3600 ? Math.floor(seconds / 60) + ' 分钟' :
    Math.floor(seconds / 3600) + ' 小时') + '前启动'
}

async function commandView(view, params, p, t) {
  const version = generation
  const body = { project: p.project, task: t.task }
  const scope = [p.project, taskName(t)]
  requirePanel(supported('jobs'), upgrade)
  if (view === 'jobs') {
    const { jobs } = await request({ op: 'jobs', ...body }, version, Date.now())
    return { scope, actions: [button('update', '更新记录')], rows: jobs.slice(0, 200).map(j => ({
      id: j.job, title: commandStatus(j) + ' · ' + age(j.started), subtitle: j.job,
      actions: [link('job', '结果与取消', { ...params, job: j.job })]
    })), empty: { title: '当前任务暂无命令' } }
  }
  const job = params.job
  const r = await request({ op: 'wait', ...body, job }, version, Date.now())
  const actions = [button('update', '更新结果')]
  t.cancel = null
  if (r.status === 'running') {
    const id = 'cancel.' + await nonce()
    t.cancel = { id, job }
    actions.push(button(id, '取消运行中的命令', { destructive: true,
      confirm: '终止源电脑上 ' + p.project + ' 的命令进程组？已产生的文件变更会保留。\n' + job }))
  }
  let clipped = r.truncated || r.more
  const log = key => {
    const value = r[key]
    const tail = r[key + 'Tail']
    if (!tail && value.length <= 4000) return value
    clipped = true
    return value.slice(0, 1800) + '\n… 中间省略 …\n' + (tail || value).slice(-2200)
  }
  const output = ('stdout\n' + log('stdout') + '\nstderr\n' + log('stderr'))
    .replace(/[\x00-\x08\x0b-\x1f\u202a-\u202e\u2066-\u2069]/g, '').replace(/`{3}/g, '``\u200b`')
  return { scope, title: commandStatus(r) + ' · ' + age(r.started), fields: [field('job', job)],
    subtitle: r.status === 'unknown' ? '无法确认结果，请人工核查源电脑。' :
      clipped ? '日志已截取首尾。用 hand_wait 分页查看保留内容，超限部分仅保留尾部。' : '当前已捕获输出',
    body: plain(output), actions }
}

function projectFor(params) {
  requirePanel(catalog && params.list === catalog.id)
  const p = catalog.projects.find(p => p.project === params.project)
  requirePanel(p)
  return p
}

function taskFor(p, params) {
  const t = p.tasks.find(t => t.task === params.task)
  requirePanel(p.mode && t)
  return t
}

function projects(params) {
  requirePanel(catalog && params.list === catalog.id)
  const all = params.show === 'all'
  const items = catalog.projects.filter(p => all || p.mode)
  requirePanel(items.length <= 200, tooLarge)
  return {
    scope: [roles[catalog.role], all ? '助手授权' : '面板绑定'],
    rows: items.map(p => ({
      id: p.project, title: p.project, subtitle: p.root, mono: true, icon: 'folder',
      badges: [badge(p.mode ? '默认' + modes[p.mode] : '未绑定', p.mode ? 'info' : 'neutral')],
      actions: [link('project', '管理项目', projectParams(p)),
        ...(p.mode ? p.tasks.filter(t => t.mode === 'persistent').slice(0, 1).map(t =>
          link('task', '常驻路径与刷新', { ...projectParams(p), task: t.task })) : [])]
    })),
    empty: { title: all ? '助手没有授权项目' : '还没有绑定项目',
      description: all ? '请先在助手端授权，再返回首页读取。' : '在授权列表中选择项目和镜像模式。' },
    actions: [link('projects', all ? '查看已绑定' : '管理授权项目', { list: catalog.id, show: all ? 'bound' : 'all' })]
  }
}

function projectView(p, params) {
  requirePanel(p.root.length <= 500, tooLarge)
  const actions = []
  if (p.mode) {
    const other = p.mode === 'persistent' ? 'isolated' : 'persistent'
    for (const mode of [p.mode, other]) {
      const stable = mode === 'persistent'
      const reuse = stable && p.tasks.some(t => t.mode === mode)
      const title = stable ? (reuse ? '复用常驻镜像' : '准备常驻镜像') : '新建独立任务'
      actions.push(button('prepare.' + mode, title, {
        primary: mode === p.mode, icon: stable ? 'folder' : 'branch', destructive: true,
        confirm: p.project + ' · ' + title + '？' + (reuse ? '复用不会拉取源项目更新。' : '将读取源项目当前文件。')
      }))
    }
    actions.push(link('tasks', '查看已有任务（' + p.tasks.length + '）', params, { icon: 'list' }),
      button(other, '默认使用' + modes[other]), button('unbind', '解除面板绑定'))
  } else {
    actions.push(button('persistent', '绑定常驻镜像（推荐）', { primary: true, icon: 'folder' }),
      button('isolated', '绑定独立任务', { icon: 'branch' }))
  }
  if (supported('probe')) actions.push(button('probe', '检查双向认证与命令权限'))
  const stable = p.mode && p.tasks.find(t => t.mode === 'persistent')
  if (stable) actions.push(link('task', '打开常驻路径与刷新', { ...params, task: stable.task }))
  return {
    title: p.project, icon: 'folder', badges: [badge(p.mode ? '默认' + modes[p.mode] : '未绑定')],
    subtitle: '常驻镜像复用固定目录，适合日常接续。独立任务每次从源项目新建，适合委派。两种模式可同时使用。',
    fields: [field('本机 · ' + roles[catalog.role], p.root), field('对端电脑', catalog.computer),
      field('项目认证', supported('probe') ? lastProbe(p) : upgrade),
      ...(catalog.role === 'hand' ? [field('命令权限', (p.trustedExec ? '已允许任意命令' : '可信执行未开启') +
        ' · 双击源电脑 RemoteHand.command，选 s 和项目编号' + (p.trustedExec ? '关闭' : '开启'))] : [])],
    actions
  }
}

const taskName = t => t.mode === 'persistent' ? '常驻镜像' : '独立任务 · ' + t.task.slice(0, 8)

function tasksView(p, params) {
  requirePanel(p.mode)
  requirePanel(p.tasks.length <= 200, tooLarge)
  const tasks = [...p.tasks].sort((a, b) => Number(b.mode === 'persistent') - Number(a.mode === 'persistent'))
  return {
    scope: [p.project, '常驻置顶 · 新任务优先'],
    rows: tasks.map(t => ({
      id: t.task, title: taskName(t), icon: t.mode === 'persistent' ? 'folder' : 'branch',
      subtitle: t.mode === 'persistent' ? '固定目录 · 按需刷新' : '独立工作树 · 查看委派路径',
      actions: [link('task', '查看任务', { ...params, task: t.task })]
    })),
    empty: { title: '暂无任务', description: '请返回项目页准备镜像，或从首页重新读取。' }
  }
}

function taskView(p, t, params) {
  const stable = t.mode === 'persistent'
  const local = catalog.role === 'brain'
  const actions = [button('status', '检查差异', { icon: 'list', primary: !stable })]
  if (stable) actions.unshift(button('pull', '刷新常驻镜像', {
    primary: true, icon: 'reload', destructive: true, confirm: '从源项目拉取安全变更到 ' + p.project + '？保留镜像编辑和冲突。'
  }))
  if (supported('jobs')) actions.push(link('jobs', '命令记录与取消', params))
  requirePanel(!t.path || t.path.length <= 500, tooLarge)
  requirePanel(!t.path || (t.path.startsWith('/') && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(t.path)),
    '路径无法安全显示，请在镜像端核对')
  return {
    body: t.path ? '镜像电脑路径（使用前在镜像电脑核实）\n\n' + plain(t.path) +
      '\n\n派发说明\n\n' + plain('在此镜像编辑，先 hand_status，按已授权范围审阅写回。测试、构建、Git 用 hand_exec 在源电脑执行。命令不可用时报告，禁止回退在镜像机运行。') : undefined,
    title: taskName(t), scope: [p.project, roles[catalog.role]], icon: stable ? 'folder' : 'branch',
    fields: [field('完整任务 ID', t.task), field(local ? '本机镜像路径' : '远端镜像路径（仅供核对）', t.path || '请在镜像端核对路径'),
      field('源电脑（Hand）', local ? catalog.computer : '本机'),
      field('镜像电脑（Brain）', local ? '本机' : catalog.computer)],
    subtitle: stable ? (t.reused ? '已复用，尚未拉取。' : '') +
      '接续前先刷新。在镜像端按原路径用本地模式开普通会话，无需再建工作树。' :
      '委派时核对镜像端路径，作为项目目录直接打开，不再创建工作树。',
    actions
  }
}

const states = {
  conflict: ['双方冲突', '两端内容不同，保留双方文件。请人工合并后重新检查。', 'danger'],
  ready: ['可写回', '仅镜像有改动。确认前请核对完整补丁。', 'success'],
  'hand-only': ['仅源项目变更', '镜像无改动，不能写回。常驻可刷新，独立任务请新建。', 'info'],
  same: ['两端一致', '无需写回。常驻可刷新以更新基线。', 'neutral'],
  ignored: ['已忽略', '源项目忽略此文件，不能写回。', 'warning'],
  'deletion unsupported': ['删除或改名', '不支持删除或改名，请先核对并恢复缺失文件。', 'warning'],
  'mode unsupported': ['权限变更', '不支持权限变化，请核对两端的可执行权限。', 'warning']
}
const explain = state => Object.hasOwn(states, state) ? states[state] : ['不可写回', '状态未知，请在 CLI 核对。', 'warning']
const recheck = () => button('status', '重新检查差异', { icon: 'reload' })

function changesView(params, task) {
  if (!report || params.report !== report.id || params.task !== report.task ||
    params.project !== report.project || report.obsolete) return {
    rows: [], empty: { title: report?.id === params.report && report?.applied ? '已写回一个文件，请重新检查差异' : '差异已过期' },
    actions: [recheck()]
  }
  const { changes, written } = report
  const page = Number(params.page ?? 0)
  const count = Math.max(1, Math.ceil(changes.length / 100))
  requirePanel(Number.isInteger(page) && page >= 0 && page < count)
  const actions = [recheck()]
  for (const [offset, label] of [[-1, '上一页'], [1, '下一页']]) {
    const next = page + offset
    if (next >= 0 && next < count) actions.push(button('page.' + next, label, {
      open: { view: 'changes', params: { ...params, page: String(next) } }
    }))
  }
  const conflicts = changes.filter(c => c.state === 'conflict').length
  return {
    scope: [params.project, '上次检查 ' + changes.length + ' 项', conflicts + ' 个冲突',
      count > 1 ? '第 ' + (page + 1) + '/' + count + ' 页' : '已拉取 ' + written.length + ' 项'],
    rows: changes.slice(page * 100, (page + 1) * 100).map((c, i) => {
      const [label, , tone] = explain(c.state)
      return {
        id: String(page * 100 + i), title: c.name.slice(0, 200), subtitle: c.name.slice(200), mono: true,
        icon: c.state === 'conflict' ? 'alert' : 'file', badges: [badge(label, tone)],
        actions: [button('diff', c.state === 'ready' ? '预览写回' : '查看原因与差异')]
      }
    }),
    empty: { title: '没有待处理差异', description: task.mode === 'persistent' ? '可在镜像端的原路径继续工作。' : '可在独立任务目录继续工作。' },
    actions
  }
}

// 引擎只生成单段全文件补丁。核对目标、行数和结尾，拒绝错文件或不完整的正文。
function completePatch(name, patch) {
  if (!patch.endsWith('\n') || /[\x00\u202a-\u202e\u2066-\u2069]|\r(?!\n)/.test(patch)) return false
  const [from, to, header, ...lines] = patch.slice(0, -1).split('\n')
  if ((from !== '--- a/' + name && from !== '--- /dev/null') || to !== '+++ b/' + name) return false
  const match = /^@@ -(0,0|1,[1-9]\d*) \+(0,0|1,[1-9]\d*) @@$/.exec(header)
  if (!match) return false
  let pos = 0
  for (const [sign, range] of [['-', match[1]], ['+', match[2]]]) {
    const n = Number(range.slice(2))
    if (sign === '-' && from === '--- /dev/null' && n) return false
    for (let i = 0; i < n; i++) if (lines[pos++]?.[0] !== sign) return false
    if (n && lines[pos] === '\\ No newline at end of file') pos++
  }
  return pos === lines.length
}

function patchBody(patch) {
  requirePanel(typeof patch === 'string' && patch.length <= 20000, tooLarge)
  // 用比补丁中最长反引号串更长的围栏，防止文件内容被当成 Markdown 链接。
  const fence = '`'.repeat((patch.match(/`+/g) || []).reduce((n, s) => Math.max(n, s.length + 1), 3))
  const body = fence + 'diff\n' + patch + '\n' + fence
  requirePanel(body.length <= 20000, tooLarge)
  return body
}

async function previewView(params) {
  const file = preview
  if (!file || file.id !== params.preview || file.project !== params.project ||
    file.task !== params.task || Date.now() >= file.expires || file.consumed) {
    const subtitle = file && file.id === params.preview && file.consumed ? file.consumed : expired
    return { title: '单文件预览', subtitle, actions: [recheck()] }
  }
  const { name, body, state } = file
  const [label, subtitle, tone] = explain(state)
  const actions = [recheck()]
  if (state === 'ready') {
    file.confirm = 'apply.' + await nonce()
    actions.unshift(button(file.confirm, '确认写回源项目', {
      destructive: true, primary: true, icon: 'check', confirm: file.prompt
    }))
  }
  return {
    title: '单文件预览', scope: [params.project], badges: [badge(label, tone)], subtitle, icon: 'file',
    fields: [field('任务', params.task), field('相对路径', name)], body, actions
  }
}

kettu.on('view.data', async ({ view, params = {} }) => {
  try {
    if (view === 'tunnels') return await home()
    if (view === 'hosts') return await computers()
    if (view === 'pair') return pairForm(params)
    if (view === 'pending') return waiting(params)
    if (view === 'ticket') {
      requirePanel(catalog && params.list === catalog.id && ticket && Date.now() < ticket.expiresAt)
      return { title: ticket.project, subtitle: '仅向可信镜像电脑安全传递。五分钟内限用一次，勿发聊天，使用后清空剪贴板。',
        body: plain(ticket.invite), fields: [field('权限', ticket.trustedExec ? '文件同步和可信执行（允许任意命令）' : '文件同步'), field('到期', clock(ticket.expiresAt))],
        actions: [link('tunnels', '返回首页核对配对或取消邀请')] }
    }
    if (view === 'projects') return projects(params)
    const p = projectFor(params)
    if (view === 'project') return projectView(p, params)
    if (view === 'tasks') return tasksView(p, params)
    const t = taskFor(p, params)
    if (view === 'task') return taskView(p, t, params)
    if (view === 'jobs' || view === 'job') return await commandView(view, params, p, t)
    if (view === 'changes') return changesView(params, t)
    if (view === 'preview') return await previewView(params)
    throw new PanelError('未知视图')
  } catch (error) {
    if (view === 'pair') throw Error(message(error))
    const hint = message(error)
    const actions = [link('tunnels', '返回远程助手', undefined, { icon: 'reload' })]
    return ['projects', 'tasks', 'changes', 'jobs', 'pending', 'hosts'].includes(view)
      ? { rows: [], empty: { title: hint }, actions }
      : { title: '请重新检查', subtitle: hint, actions }
  }
})

async function readProjects(send, version) {
  const data = await send({ op: 'list' })
  const saved = await kettu.call('storage.get', 'bindings')
  const scope = JSON.stringify([data.mapping.hostId, data.port, data.role])
  const bindings = saved?.scope === scope ? saved.items : saved?.others?.[scope] || []
  for (const p of data.projects) {
    const item = bindings.find(b => b.project === p.project)
    p.mode = item ? item.mode : p.paired === true ? 'persistent' : undefined
  }
  const id = await nonce()
  requirePanel(version === generation)
  if (data.role === 'hand' && probe && data.projects.find(p => p.project === probe.project)?.trustedExec !==
    catalog?.projects.find(p => p.project === probe.project)?.trustedExec) probe = null
  if (ticket && !data.pendingInvites?.some(i => i.project === ticket.project && i.expiresAt === ticket.expiresAt)) ticket = null
  catalog = { ...data, id, scope }
  report = preview = null
  return { open: { view: 'projects', params: {
    list: id, show: data.projects.some(p => p.mode) ? 'bound' : 'all'
  } } }
}

async function bind(p, action) {
  const items = catalog.projects.filter(item => item !== p && (item.mode || item.paired))
    .map(({ project, mode }) => ({ project, mode }))
  const mode = action === 'unbind' ? undefined : action
  if (mode || p.paired) items.push({ project: p.project, mode })
  const { scope } = catalog
  const previous = await kettu.call('storage.get', 'bindings')
  const others = previous?.others || {}
  if (previous?.scope && previous.scope !== scope) others[previous.scope] = previous.items
  delete others[scope]
  await kettu.call('storage.set', 'bindings', { scope, items, others })
  p.mode = mode
  report = preview = null
  return { notice: mode ? '已绑定为' + modes[mode] : '已解除面板绑定' }
}

async function operate(input) {
  let { view, action, row, params = {} } = input
  const version = generation
  const started = Date.now()
  const send = body => request(body, version, started)
  if (view === 'tunnels' && action === 'acknowledge') {
    warning = ''
    return { notice: '已清除提示' }
  }
  if (view === 'hosts' && action === 'choose') {
    const hosts = await kettu.call('remote.hosts.list').catch(() => {
      throw new PanelError('无法读取已配对电脑，请核对 Kettu 的电脑访问权限')
    })
    requirePanel(hosts.some(h => h.id === row && !h.isSelf), '请选择已配对的对端')
    const legacy = (await kettu.call('settings.get', 'host')).trim()
    await kettu.call('storage.set', 'computer', { id: row, legacy }).catch(() => {
      throw new PanelError('未能保存电脑选择，请检查插件存储并重新选择')
    })
    const result = await changed()
    if (result.failed) return { error: '电脑选择已保存，但切换映射失败。请检查转发权限、旧隧道和端口占用' }
    return { open: { view: 'tunnels' }, notice: '已选择电脑 · ' + result.reason }
  }
  if (view === 'tunnels' && action === 'list') return readProjects(send, version)
  if (view === 'pair' || view === 'pending') return pairAction(input, send, version)
  if (view === 'tunnels' && catalog && action === 'pull.' + catalog.id) {
    const chosen = catalog.projects.filter(p => p.mode)
    requirePanel(chosen.length === 1 && chosen[0].mode === 'persistent')
    const p = chosen[0]
    params = { ...projectParams(p), task: p.tasks.find(t => t.mode === 'persistent')?.task }
    view = 'task'
    action = 'pull'
  }
  const p = projectFor(params)
  const project = p.project
  if (view === 'project') {
    if (action === 'probe' && supported('probe')) {
      const text = await verify(send, p)
      return probe.ok ? { notice: text } : { error: text }
    }
    if (['persistent', 'isolated', 'unbind'].includes(action)) return bind(p, action)
    const mode = action === 'prepare.persistent' ? 'persistent' : action === 'prepare.isolated' ? 'isolated' : null
    requirePanel(p.mode && mode)
    report = preview = null
    const { task, path, reused } = await send({ op: 'prepare', project, mode })
    p.tasks = [{ task, mode, path, reused }, ...p.tasks.filter(t => t.task !== task)]
    return { open: { view: 'task', params: { ...params, task } } }
  }
  const t = taskFor(p, params)
  const task = t.task
  if (['job', 'jobs'].includes(view) && action === 'update') return {}
  if (view === 'job') {
    requirePanel(t.cancel && t.cancel.id === action && t.cancel.job === params.job)
    t.cancel = null
    const result = await send({ op: 'cancel', project, task, job: params.job })
    return { notice: '命令状态 · ' + commandStatus(result) }
  }
  if (['task', 'changes', 'preview'].includes(view) && (action === 'status' ||
      (view === 'task' && action === 'pull' && t.mode === 'persistent'))) {
    report = preview = null
    const id = await nonce()
    const result = await send({ op: action === 'pull' ? 'refresh' : 'status', project, task })
    if (action === 'pull') t.reused = false
    result.changes.sort((a, b) => Number(b.state === 'conflict') - Number(a.state === 'conflict'))
    report = { ...result, id, project }
    return { open: { view: 'changes', params: { list: params.list, project, task, report: id } } }
  }
  if (view === 'changes' && action === 'diff') {
    requirePanel(report && params.report === report.id && !report.obsolete && report.task === task && report.project === project && /^\d+$/.test(row))
    const change = report.changes[Number(row)]
    requirePanel(change)
    const { name } = change
    preview = null
    const id = await nonce()
    const result = await send({ op: 'diff', project, task, paths: [name] })
    const c = result.changes[0]
    if (result.changes.length !== 1 || c.name !== name || c.state !== change.state) {
      report.obsolete = true
      throw new PanelError(expired)
    }
    const body = patchBody(c.patch || '无可显示的镜像补丁')
    requirePanel(c.state !== 'ready' || (typeof result.review === 'string' && result.review.trim() &&
      typeof c.patch === 'string' && completePatch(name, c.patch)), '补丁不完整或路径不符，禁止写回。请用 CLI 核对')
    const prompt = '将预览的文件写回源电脑（Hand）？\n' + project + '\n' + name
    requirePanel(c.state !== 'ready' || prompt.length <= 300, tooLarge)
    preview = { id, project, task, name, prompt, state: c.state, body,
      review: result.review, expires: started + 300000 }
    return { open: { view: 'preview', params: { ...params, preview: id } } }
  }
  if (view === 'preview' && preview && preview.confirm && action === preview.confirm) {
    requirePanel(preview.id === params.preview && preview.project === project && preview.task === task &&
      preview.state === 'ready' && !preview.consumed && preview.review && Date.now() < preview.expires, expired)
    const { name, review } = preview
    report.obsolete = true
    preview.consumed = '本次确认已失效，请重新检查差异。'
    preview.review = null
    await send({ op: 'apply', project, task, paths: [name], review })
    preview.consumed = '已写回源项目，请重新检查差异。'
    report.applied = true
    return { notice: '已写回 ' + name }
  }
  throw new PanelError(expired)
}

kettu.on('view.action', async input => {
  const { view, action } = input
  // 暂停不等待助手。其余动作串行拒绝重复点击，不排队重放。
  if (view === 'tunnels') {
    if (action === 'refresh') {
      probe = null
      await check()
      return {}
    }
    if (action === 'connect' || action === 'close') {
      const { state, reason } = await manual(action === 'close')
      return state === 'mapped' || state === 'paused' ? { notice: reason } : { error: reason }
    }
  }
  if (busy || checking) return { error: '面板操作进行中，请先等待结果' }
  busy = true
  try {
    return await operate(input)
  } catch (error) {
    return { error: message(error) }
  } finally {
    busy = false
  }
})

// Kettu 按需加载 QuickJS。加载即检查，事件、面板和工具共享同一个进行中的请求。
check()
