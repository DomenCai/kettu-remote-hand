// Remote Hand 面板脚本：认领本机助手、维护到源电脑的隧道、转交配对消息、
// 按会话事件触发同步，并只读展示配对、镜像、同步日志和命令。接口见 README「面板接口」。
const version = '0.5.8'
const channel = 'remote-hand'
const recheck = 60000
const pairTtl = 600000

class PanelError extends Error {}
class ApiError extends PanelError {
  constructor(message, code) {
    super(message)
    this.code = code
  }
}
const fail = message => { throw new PanelError(message) }
const need = (ok, message) => { if (!ok) fail(message) }

const setupHint = '本机助手未就绪。点「安装本机助手」，在打开的会话里批准一次工具调用，装好后点「刷新」。'
const urlHint = '请在插件设置里填写本机助手地址 http://127.0.0.1:43813 并保存。每台电脑只需一次，插件更新不会清掉；Kettu 只认手动保存的地址，插件和 agent 都改不了这一项。'
const claimHint = '本机助手的认领窗口已关闭。点「安装本机助手」，再安装一次即可重新打开窗口，10 分钟内刷新本面板。'

// 安装本机助手：面板开会话让 agent 调用 hand_setup；没有可用 agent 时用终端命令。
// 命令按插件名和版本号找到 Kettu 里本版本的目录，升级后版本目录名会变，不能写死。
const installPrompt = '请调用 Remote Hand 插件的 hand_setup 工具，安装并启动本机远程助手，完成后告诉我结果。'
// 整条包在子 shell 里：zsh 在当前 shell 执行管道最后一段，裸 exit 会关掉用户的终端。
const installCommand = '(ls -td "$HOME/Library/Application Support/Kettu/marketplace/kettu-plugins"/*/v-*/ | while IFS= read -r d; do ' +
  'grep -q \'"name": "kettu-remote-hand"\' "$d/plugin.json" && grep -q \'"version": "' + version + '"\' "$d/plugin.json" && ' +
  '{ node "${d}src/cli.mjs" setup; exit 0; }; done || echo "没找到 Remote Hand ' + version + '，请确认已在 Kettu 安装并启用本插件")'

// ---------- 本机助手 ----------

async function endpoint() {
  const url = await kettu.call('settings.get', 'apiUrl')
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(typeof url === 'string' ? url.trim() : '')
  need(match && Number(match[1]) <= 65535, urlHint)
  return 'http://127.0.0.1:' + match[1] + '/v1'
}

async function post(url, body, token, timeoutMs) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = 'Bearer ' + token
  let response
  try {
    response = await kettu.call('network.fetch', url, { method: 'POST', headers, body: JSON.stringify(body), timeoutMs })
  } catch {
    fail(setupHint)
  }
  if (response.status === 403) return { denied: true }
  need(response.status === 200, setupHint)
  try {
    return JSON.parse(response.body)
  } catch {
    return fail('本机助手返回了无法识别的内容，请确认地址指向远程助手。')
  }
}

// 面板自己生成令牌，在 hand_setup 打开的认领窗口内向本机助手认领一次。
let claiming = null
async function token(url) {
  const saved = await kettu.call('storage.get', 'token')
  if (typeof saved === 'string' && /^[a-f0-9]{64}$/.test(saved)) return saved
  claiming ??= (async () => {
    const fresh = await kettu.call('random.bytes', 32)
    const data = await post(url, { op: 'claim', token: fresh }, null, 5000)
    need(!data.denied, setupHint)
    if (data.error) {
      fail(data.code === 'forbidden' ? claimHint : data.error)
    }
    await kettu.call('storage.set', 'token', fresh)
    return fresh
  })().finally(() => { claiming = null })
  return claiming
}

async function api(op, args = {}, timeoutMs = 20000) {
  const url = await endpoint()
  for (let attempt = 0; ; attempt++) {
    const data = await post(url, { op, ...args }, await token(url), timeoutMs)
    if (data.denied) {
      // 令牌已被作废（setup --reset-panel 或重装）：丢掉本地令牌，重新认领一次。
      await kettu.call('storage.delete', 'token')
      need(attempt === 0, '本机助手拒绝了面板令牌。' + claimHint)
      continue
    }
    if (data.error) throw new ApiError(String(data.error).slice(0, 300), data.code)
    return data.value
  }
}

// ---------- 隧道：本机对每台给了本机权限的源电脑维护一条转发 ----------

let tunnels = { at: 0, running: null, states: {} }
// 最近一次的 overview 和 Kettu 主机列表：发送前钩子只有 500 ms，显示电脑名也不必每次查。
const cache = { o: null, hosts: [] }
let timer = null

function ensureTunnels(force = false) {
  if (tunnels.running) return tunnels.running
  if (!force && Date.now() - tunnels.at < 15000) return Promise.resolve(tunnels.states)
  tunnels.running = reconcile().finally(() => {
    tunnels.running = null
    tunnels.at = Date.now()
  })
  return tunnels.running
}

async function reconcile() {
  const states = {}
  try {
    const o = await overview()
    const wanted = o.peers.filter(p => p.received)
    const hosts = await kettu.call('remote.hosts.list')
    cache.hosts = hosts
    // 对方在 Kettu 里的电脑名同步给助手（配对时助手只知道对方的主机名，改名后也要跟上）。
    for (const p of o.peers) {
      const name = hosts.find(h => h.id === p.hostId)?.name
      if (name && name !== p.name) await api('rename', { peer: p.id, name }).catch(() => {})
    }
    if (o.peers.some(p => p.granted?.level === 'full')) await reportProjects().catch(() => {})
    const open = await kettu.call('remote.forward.list')
    const match = (t, p) => t.hostId === p.hostId && t.remotePort === p.port
    // 列表只含本插件的隧道：不再需要的一律关闭。
    for (const t of open) {
      if (!wanted.some(p => match(t, p))) await kettu.call('remote.forward.close', t.id)
    }
    for (const p of wanted) {
      const host = hosts.find(h => h.id === p.hostId)
      let t = open.find(t => match(t, p))
      if (!host?.online && !t) {
        states[p.id] = { state: 'offline', reason: host ? '对方电脑离线或未打开 Kettu' : '对方电脑不在 Kettu 已配对列表中' }
        continue
      }
      try {
        const fresh = !t
        if (fresh) t = await kettu.call('remote.forward.open', { hostId: p.hostId, remotePort: p.port })
        if (p.tunnelPort !== t.localPort) await api('tunnel', { peer: p.id, localPort: t.localPort })
        if (fresh) await api('check', { peer: p.id }).catch(() => null)
        states[p.id] = { state: 'mapped', reason: '已连接' }
      } catch (error) {
        states[p.id] = { state: 'error', reason: message(error, '无法建立隧道，请确认双方已允许端口转发') }
      }
    }
    for (const p of o.peers.filter(p => !p.received)) states[p.id] = { state: 'none', reason: '对方没有给本机权限，无需隧道' }
    await status(o)
  } catch (error) {
    states.error = { state: 'error', reason: message(error) }
    await kettu.call('status.set', '远程助手：' + message(error).slice(0, 100)).catch(() => {})
  }
  tunnels.states = states
  schedule()
  return states
}

function schedule() {
  clearTimeout(timer)
  timer = setTimeout(() => { ensureTunnels(true) }, recheck)
}

async function status(o) {
  const conflicts = o.mirrors.reduce((n, m) => n + (m.counts?.conflict ?? 0), 0)
  const parts = [o.peers.length + ' 台电脑', o.mirrors.length + ' 个镜像']
  if (conflicts) parts.push(conflicts + ' 个冲突')
  if (o.jobs.length) parts.push(o.jobs.length + ' 个命令运行中')
  await kettu.call('status.set', '远程助手 · ' + parts.join(' · ')).catch(() => {})
}

// ---------- 会话事件：只触发，不等待 ----------

function onSession(direction, trigger) {
  return event => {
    const path = event?.session?.project
    if (typeof path !== 'string' || !path.startsWith('/')) return
    // 带上会话 id，助手把这次及之后 agent 发起的推送归到这个会话，面板「会话改动」按它汇总。
    const session = event?.sessionId ?? event?.session?.id
    const args = typeof session === 'string' ? { path, direction, trigger, session } : { path, direction, trigger }
    ensureTunnels()
      .then(() => api('syncPath', args, 5000))
      .catch(() => {})
  }
}
const mirrorOf = (o, path) => o?.mirrors.find(m => path === m.root || path.startsWith(m.root + '/'))

// 镜像里开过会话，首页的「下一步」就不再提示添加项目。
async function markUsed(path) {
  const m = mirrorOf(cache.o, path)
  if (!m) return
  const used = (await kettu.call('storage.get', 'used')) ?? []
  if (!used.includes(m.id)) await kettu.call('storage.set', 'used', [...used, m.id].slice(-100))
}

function mirrorNote(m, peer) {
  return [
    '本项目是 Remote Hand 镜像，源项目在 ' + nameOf(peer) + ' 的 ' + m.handRoot + '。镜像只放文本文件，自动和源电脑同步：会话开始和发消息时拉取，每轮结束写回。',
    '- 测试、构建、Git 一律用 hand_exec 在源电脑执行。需要源电脑看到本轮改动时，先 hand_sync（direction="push"）。不能执行就报告，不要在本机执行。',
    '- 镜像不是 Git 仓库，不要在本机跑 git；看改动、提交都用 hand_exec 在源电脑做。',
    '- 二进制只在源电脑：看图用 hand_view，新增或替换二进制用 hand_exec。',
    '- 冲突用 hand_diff 查看，用 hand_resolve 处理。',
    '完整规则见项目根目录的 CLAUDE.local.md。'
  ].join('\n')
}

// 每个镜像会话的第一条消息附上镜像说明，对 Claude、Codex 等所有 agent 都有效（Codex 不读 CLAUDE.local.md）。
const noted = new Set()
kettu.on('session.started', event => {
  onSession('pull', 'session')(event)
  markUsed(event?.session?.project).catch(() => {})
})
kettu.on('session.beforeSend', async event => {
  onSession('pull', 'session')(event)
  const path = event?.session?.project
  const id = event?.sessionId
  if (typeof path !== 'string' || typeof id !== 'string' || noted.has(id)) return
  const o = cache.o ?? (cache.o = await api('overview', {}, 300).catch(() => null))
  const m = mirrorOf(o, path)
  if (!m) return
  noted.add(id)
  markUsed(path).catch(() => {})
  return { attach: [{ title: 'Remote Hand 镜像说明', text: mirrorNote(m, o.peers.find(p => p.id === m.peer)) }] }
})
kettu.on('session.turnEnded', onSession('both', 'turn'))
kettu.on('settings.changed', () => ensureTunnels(true))
kettu.on('action.run', async () => ({ open: { view: 'home' } }))
exports.ensure_tunnel = async (args = {}) => {
  need(!Object.keys(args).length, '不接受参数')
  const states = await ensureTunnels(true)
  return { tunnels: Object.entries(states).map(([peer, s]) => ({ peer, ...s })) }
}

// ---------- 配对：源电脑发起，消息经 remote.stream 在两端面板之间原样转交 ----------
// 回发用 remote.message 的 fromHostId：Kettu 0.1.83 起它是发送方的主机 id，更早的版本给的是设备 id。
// 随机配对号把应答对应到这一次配对；配对后的通知带发送方助手的设备 id。
const oldKettu = '对方的 Kettu 版本过旧，请把两台电脑都更新到 0.1.83 或更高版本后重新配对。'

async function send(hostId, payload) {
  await kettu.call('remote.stream.send', { hostId, channel, payload })
}

async function pairing() {
  const p = await kettu.call('storage.get', 'pairing')
  return p && typeof p === 'object' ? p : null
}

async function setPairing(p) {
  await kettu.call('storage.set', 'pairing', p)
}

// 镜像端收到的最近一次配对邀请，只用于在首页显示进度和失败原因。
async function setInbound(value) {
  await kettu.call('storage.set', 'inbound', { ...value, at: Date.now() })
}

async function others() {
  return (await kettu.call('remote.hosts.list')).filter(h => !h.isSelf && h.online)
}

const pairId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)

async function onOffer(pair, offer, from) {
  // 镜像电脑：对方要授予本机权限，自动应答。
  const name = typeof offer?.name === 'string' ? offer.name.slice(0, 100) : '对方电脑'
  await setInbound({ state: 'waiting', name, pair })
  try {
    need((await others()).some(h => h.id === from), oldKettu)
    const { message: answer } = await api('pairAccept', { hostId: from, message: offer })
    await send(from, { step: 'answer', pair, message: answer })
  } catch (error) {
    await setInbound({ state: 'failed', name, pair, error: message(error) })
    await send(from, { step: 'error', pair, error: message(error) }).catch(() => {})
  }
}

kettu.on('remote.message', async ({ fromHostId: from, channel: name, payload }) => {
  if (name !== channel || !payload || typeof payload !== 'object') return
  const { step, pair, message: body } = payload
  if (step === 'offer' && pairId(pair)) {
    await onOffer(pair, body, from)
  } else if (step === 'answer' && pairId(pair)) {
    const p = await pairing()
    if (!p || p.pair !== pair || p.state !== 'waiting' || p.hostId !== from) return
    try {
      const { peer, message: confirm } = await api('pairComplete', { hostId: p.hostId, message: body })
      await send(p.hostId, { step: 'confirm', pair, message: confirm })
      await setPairing({ ...p, state: 'done', peer: peer.id, at: Date.now() })
    } catch (error) {
      await setPairing({ ...p, state: 'failed', error: message(error), at: Date.now() })
    }
  } else if (step === 'confirm' && pairId(pair)) {
    const inbound = await kettu.call('storage.get', 'inbound')
    const name = inbound?.pair === pair ? inbound.name : '对方电脑'
    try {
      // 握手证明绑定了发起方的主机 id，from 被换掉时助手会拒绝。
      await api('pairConfirm', { hostId: from, message: body })
      await setInbound({ state: 'done', name, pair })
      await ensureTunnels(true)
    } catch (error) {
      await setInbound({ state: 'failed', name, pair, error: message(error) })
      await send(from, { step: 'error', pair, error: message(error) }).catch(() => {})
    }
  } else if (step === 'error' && pairId(pair)) {
    const p = await pairing()
    if (p && p.pair === pair && p.hostId === from && p.state !== 'failed') {
      const note = p.state === 'done' ? '；本机已记下对方，请在电脑详情里撤销后重新配对' : ''
      await setPairing({ ...p, state: 'failed', error: '对方：' + String(payload.error ?? '未知错误').slice(0, 200) + note, at: Date.now() })
    }
  } else if (step === 'refresh' && typeof payload.from === 'string') {
    // 源电脑改了授权：重新检查连接并取回最新权限。from 是对方助手的设备 id。
    const o = await api('overview').catch(() => null)
    const peer = o?.peers.find(p => p.id === payload.from)
    if (peer) await api('check', { peer: peer.id }).catch(() => null)
    await ensureTunnels(true)
  }
})

// ---------- 展示用的小工具 ----------

const levels = {
  full: '完全信任',
  projects: '按项目授权'
}
const levelHelp = {
  full: '完全信任：对方可以镜像本机任意 Git 项目，并能以本机当前用户身份执行任意命令（可读写本机任何文件、使用本机的 Git 凭据）。只给你自己的、完全可信的电脑。',
  projects: '按项目授权：对方只能镜像下面列出的项目；只有打开「允许执行命令」时才能在这些项目里跑测试、构建和 Git，否则只能同步文件。'
}
const triggers = { session: '会话开始', turn: '一轮结束', panel: '面板', agent: 'agent' }
const directions = { pull: '拉取', push: '推送', both: '双向' }
const changeStates = { push: '待推送', pull: '待拉取', conflict: '冲突', notWritten: '不写回' }
const reasons = { binary: '二进制', symlink: '链接', ignored: '源电脑忽略', untracked_delete: '删除未跟踪文件', too_large: '文件过大' }
const mirrorStates = { creating: '首次拉取中', ready: '就绪', error: '出错' }
const jobStates = { running: '运行中', exited: '已结束', timeout: '超时', cancelled: '已取消', failed: '失败', unknown: '结果未知' }

const badge = (text, tone = 'neutral') => ({ text: String(text).slice(0, 40), tone })
const field = (label, value, mono = false) => ({ label, value: String(value ?? '—').slice(0, 500), mono })
const link = (view, label, params = {}, extra = {}) => ({ id: 'open.' + view, label, open: { view, params }, ...extra })
const button = (id, label, extra = {}) => ({ id, label, ...extra })
const short = id => String(id).slice(0, 8)
const base = p => String(p).split('/').filter(Boolean).pop() ?? p

function message(error, fallback = '操作失败，请刷新后重试') {
  return error instanceof PanelError ? error.message : fallback
}

function ago(at) {
  if (!at) return '从未'
  const s = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (s < 60) return s + ' 秒前'
  if (s < 3600) return Math.round(s / 60) + ' 分钟前'
  if (s < 86400) return Math.round(s / 3600) + ' 小时前'
  return Math.round(s / 86400) + ' 天前'
}

function access(grant) {
  if (!grant) return '无'
  if (grant.level === 'full') return levels.full
  const list = grant.projects ?? []
  return levels.projects + '（' + list.length + ' 个项目，' + list.filter(p => p.exec).length + ' 个可执行命令）'
}

function fence(text) {
  const body = String(text ?? '').replace(/\n$/, '')
  const ticks = '`'.repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map(m => m[0].length + 1)))
  return ticks + 'diff\n' + body + '\n' + ticks
}

// 带参数打开视图时，参数值最长 200 字符；路径等长值放在内存里按序号取。
const memo = new Map()
function remember(key, value) {
  memo.set(key, value)
  if (memo.size > 50) memo.delete(memo.keys().next().value)
}

async function overview() {
  cache.o = await api('overview')
  return cache.o
}

// 对方在 Kettu 里的电脑名；对方不在已配对列表时用助手记下的名字。
function nameOf(peer) {
  return cache.hosts.find(h => h.id === peer?.hostId)?.name ?? peer?.name ?? '对方电脑'
}

// 源电脑：把本机在 Kettu 里开过会话的项目目录报给助手，对方「镜像一个项目」时可直接选。
async function reportProjects() {
  const { sessions } = await kettu.call('sessions.list', { limit: 200, includeArchived: true })
  const roots = [...new Set(sessions.map(s => s.project).filter(p => typeof p === 'string' && p.startsWith('/')))]
  await api('knownProjects', { roots: roots.slice(0, 200) })
}

async function peerOf(id) {
  const o = await overview()
  const p = o.peers.find(p => p.id === id)
  need(p, '找不到这台电脑，可能已撤销配对。请返回首页刷新。')
  return { o, p }
}

function projectLines(text) {
  return String(text ?? '').split('\n').map(line => line.trim()).filter(Boolean)
}

// ---------- 视图数据 ----------

// 插件已更新、本机助手还是旧版：请助手自己换成新版本（0.5.4 起支持），一分钟内不重复请求。
let upgrading = { at: 0, result: null }
async function upgradeHelper(o) {
  if (o.version === version) return null
  if (Date.now() - upgrading.at > 60000) {
    upgrading = { at: Date.now(), result: null }
    upgrading.result = await api('upgrade', { version }).then(() => 'started', error => message(error))
    if (upgrading.result === '未知操作') upgrading.result = '本机助手 ' + o.version + ' 还不支持自动更新'
  }
  return upgrading.result
}

function selfRow(o, upgrade) {
  const me = cache.hosts.find(h => h.isSelf)?.name ?? o.device.name
  const row = { id: 'self', title: '本机 · ' + me, icon: 'settings', subtitle: 'Remote Hand ' + o.version + ' · 设备 ' + short(o.device.id) }
  if (o.version === version) return { ...row, badges: [badge('助手正常', 'success')] }
  if (upgrade === 'started') {
    return { ...row, badges: [badge('正在更新', 'info')], subtitle: '本机助手正在从 ' + o.version + ' 更新到 ' + version + '，几秒后点「刷新」。' }
  }
  return {
    ...row, badges: [badge('版本不一致', 'warning')],
    subtitle: '本机助手还是 ' + o.version + '，插件是 ' + version + '。自动更新没有成功：' + (upgrade ?? '未知原因') + '。点「更新本机助手」按说明更新一次。',
    actions: [link('install', '更新本机助手', {}, { icon: 'tool' })]
  }
}

async function home() {
  let o
  try {
    o = await overview()
  } catch (error) {
    return {
      rows: [{ id: 'setup', title: '本机助手未连接', subtitle: message(error), icon: 'info', badges: [badge('需要设置', 'warning')] }],
      actions: [
        button('install', '安装本机助手', { icon: 'tool', primary: true }),
        link('install', '其他安装方式', {}, { icon: 'info' }),
        button('refresh', '刷新', { icon: 'reload' })
      ]
    }
  }
  const states = (await ensureTunnels().catch(() => ({}))) ?? {}
  const rows = [selfRow(o, await upgradeHelper(o))]
  const used = (await kettu.call('storage.get', 'used')) ?? []
  const step = nextStep(o, await pairing(), used)
  if (step) rows.push({ id: 'next', title: step.title, subtitle: step.text, icon: 'flag', badges: [badge(step.badge ?? '下一步', 'info')] })
  const p = await pairing()
  if (p && (p.state !== 'done' || Date.now() - p.at < 60000)) {
    const expired = p.state === 'waiting' && Date.now() - p.started > pairTtl
    const tone = p.state === 'done' ? 'success' : p.state === 'failed' || expired ? 'danger' : 'info'
    const text = p.state === 'done' ? '已完成' : p.state === 'failed' ? '失败' : expired ? '已过期' : '等待对方'
    rows.push({
      id: 'pairing', title: '配对 ' + p.hostName, icon: 'link', badges: [badge(text, tone)],
      subtitle: p.state === 'failed' ? p.error : expired ? '对方没有响应。确认对方已安装并启用本插件、打开过 Kettu，两台 Kettu 都是 0.1.83 或更高版本，再重新配对。'
        : p.state === 'done' ? '对方已完成配对' : '已发出邀请，对方的远程助手会自动应答。',
      actions: p.state === 'waiting' && !expired ? [] : [button('pair.clear', '清除提示')]
    })
  }
  const inbound = await kettu.call('storage.get', 'inbound')
  if (inbound?.at && Date.now() - inbound.at < (inbound.state === 'failed' ? pairTtl : 60000)) {
    const [text, tone] = { waiting: ['应答中', 'info'], done: ['已完成', 'success'], failed: ['失败', 'danger'] }[inbound.state] ?? ['未知', 'neutral']
    rows.push({
      id: 'inbound', title: '收到 ' + inbound.name + ' 的配对邀请', icon: 'link', badges: [badge(text, tone)],
      subtitle: inbound.state === 'failed' ? inbound.error : inbound.state === 'done' ? '已接受对方的授权' : '已自动应答，等待对方确认。'
    })
  }
  for (const peer of o.peers) {
    const s = states[peer.id]
    const roles = []
    if (peer.granted) roles.push('可用本机项目：' + access(peer.granted))
    if (peer.received) roles.push('本机可用其项目：' + access(peer.received))
    const badges = []
    if (peer.received) {
      badges.push(s?.state === 'mapped' ? badge('已连接', 'success') : badge(s?.state === 'offline' ? '离线' : '未连接', 'warning'))
      if (peer.check && !peer.check.ok) badges.push(badge('自检失败', 'danger'))
    }
    rows.push({
      id: 'peer.' + peer.id, title: nameOf(peer), icon: 'user', subtitle: roles.join('\n'), badges,
      actions: [link('peer', '查看', { peer: peer.id })]
    })
  }
  for (const m of o.mirrors) {
    const peer = o.peers.find(p => p.id === m.peer)
    const c = m.counts ?? {}
    const badges = m.missing ? [badge('目录已删除', 'danger')]
      : [badge(mirrorStates[m.state] ?? m.state, m.state === 'ready' ? 'success' : m.state === 'error' ? 'danger' : 'info')]
    if (c.conflict) badges.push(badge(c.conflict + ' 个冲突', 'danger'))
    if (c.push) badges.push(badge(c.push + ' 待推送', 'info'))
    if (!m.autoSync) badges.push(badge('自动同步已暂停', 'warning'))
    rows.push({
      id: 'mirror.' + m.id, title: base(m.handRoot) + ' ← ' + nameOf(peer), icon: 'folder',
      subtitle: m.root, mono: true, badges, end: m.lastSync ? ago(m.lastSync.at) : '未同步',
      actions: [link('sessions', '会话改动', { mirror: m.id }), link('mirror', '查看', { mirror: m.id })]
    })
  }
  for (const j of o.jobs) {
    rows.push({
      id: 'job.' + j.mirror + '.' + j.job, title: j.command.slice(0, 200), icon: 'play', mono: true,
      subtitle: '运行中 · ' + ago(j.started), badges: [badge('运行中', 'info')],
      actions: [link('job', '查看', { mirror: j.mirror, job: j.job })]
    })
  }
  return {
    rows,
    actions: [
      link('pair', '配对电脑', {}, { icon: 'plus', primary: !o.peers.length }),
      link('take', '镜像一个项目', {}, { icon: 'folder', disabled: !o.peers.some(p => p.received), primary: o.peers.some(p => p.received) && !o.mirrors.length }),
      button('refresh', '刷新', { icon: 'reload' })
    ]
  }
}

function installView() {
  return {
    title: '安装或更新本机助手', icon: 'tool',
    body: [
      '每台电脑装一次。本机助手是常驻的后台程序，负责配对、同步和执行命令；面板脚本不能启动程序，所以借 agent 装一次。',
      '插件升级后一般不用再装：打开本面板时，本机助手会自己换成新版本（0.5.4 起）；agent 会话启动时也会自动修复。只有面板提示自动更新失败时，才需要再装一次。',
      '### 让 agent 安装',
      '点下面的「让 agent 安装」，Kettu 会开一个会话，让默认 agent 调用 hand_setup。在会话里批准这次工具调用即可。',
      '### 没有可用的 agent 时',
      '复制下面的命令，打开「终端」粘贴运行。',
      '```sh\n' + installCommand + '\n```',
      '### 装好之后',
      '10 分钟内点「检查本机助手」，面板会自动认领本机助手。插件设置里的本机助手地址要手动保存为 `http://127.0.0.1:43813`，每台电脑一次，插件更新不会清掉。'
    ].join('\n\n'),
    actions: [
      button('install', '让 agent 安装', { icon: 'tool', primary: true }),
      button('check', '检查本机助手', { icon: 'reload' })
    ]
  }
}

// 首页最上面的一行「下一步」：按当前状态告诉用户接下来做什么。
function nextStep(o, p, used) {
  if (!o.peers.length) {
    if (p?.state === 'waiting') return null
    return {
      title: '配对两台电脑',
      text: '在项目所在的电脑（源电脑）上点「配对电脑」，选择要用来干活的电脑并选信任档；对方会自动应答。两台电脑都要装好本机助手。'
    }
  }
  const sources = o.peers.filter(x => x.received)
  if (!sources.length) {
    return {
      title: '去对方电脑镜像项目',
      text: '本机是项目所在的电脑，已授权给 ' + o.peers.map(nameOf).join('、') + '。在对方电脑的远程助手里点「镜像一个项目」，之后在那边开会话干活。'
    }
  }
  if (!o.mirrors.length) {
    return { title: '镜像一个项目', text: '点下面的「镜像一个项目」，选择 ' + sources.map(nameOf).join('、') + ' 上的项目，本机会拉取一份文本副本。' }
  }
  const lost = o.mirrors.find(m => m.missing)
  if (lost) {
    return { title: '移除失效的镜像', badge: '需要处理', text: '镜像文件夹 ' + lost.root + ' 已不存在。打开这个镜像，点「移除镜像」；侧边栏里对应的项目也一并移除。' }
  }
  const fresh = o.mirrors.find(m => m.state !== 'error' && !used.includes(m.id))
  if (fresh) {
    return {
      title: '在镜像项目里开会话',
      text: '在侧边栏打开镜像项目 ' + base(fresh.root) + '，开会话干活。还没加成项目的，在镜像页点「添加为 Kettu 项目」。'
    }
  }
  return {
    title: '在镜像项目里开会话', badge: '用法',
    text: '用任意 agent 直接提需求。会话开始和发消息时自动拉取，每轮结束自动写回源电脑；测试、构建、Git 由 agent 回源电脑执行。这次对话改了什么，看镜像的「会话改动」。'
  }
}

async function pairForm() {
  const hosts = await kettu.call('remote.hosts.list')
  const o = await overview()
  const options = hosts.filter(h => !h.isSelf && !o.peers.some(p => p.hostId === h.id))
    .map(h => ({ value: h.id, label: h.name + (h.online ? '' : '（离线）') }))
  need(options.length, '没有可配对的电脑：先在 Kettu 设置里与对方电脑配对，已配对的电脑不会重复列出。')
  return {
    scope: ['本机作为源电脑授权对方'],
    fields: [
      { key: 'host', type: 'choice', label: '对方电脑', options },
      {
        // Kettu 的单选不给值就默认第一项，所以第一项放「请选择」，提交时拦下。
        key: 'level', type: 'choice', label: '信任档（必选）', description: levelHelp.full + '\n' + levelHelp.projects,
        options: [{ value: 'unset', label: '请选择信任档' }, { value: 'full', label: levels.full }, { value: 'projects', label: levels.projects }]
      },
      {
        key: 'projects', type: 'text', label: '授权项目（按项目授权时填写）', maxLength: 2000,
        placeholder: '/Users/me/Developer/project-a\n/Users/me/Developer/project-b',
        description: '本机 Git 项目根目录的绝对路径，每行一个。'
      },
      { key: 'exec', type: 'switch', label: '允许在这些项目执行命令', value: false, description: '只对按项目授权生效；以后可在电脑详情里逐个项目调整。' }
    ],
    submit: button('pair', '发起配对', { primary: true })
  }
}

async function peerView({ peer: id }) {
  const { p } = await peerOf(id)
  const states = tunnels.states[p.id]
  const actions = []
  if (p.granted) {
    actions.push(link('grant', '修改授权', { peer: p.id }, { icon: 'lock' }))
    if (p.granted.level === 'projects') actions.push(link('grants', '项目执行权限', { peer: p.id }, { icon: 'list' }))
  }
  if (p.received) actions.push(button('check', '重新自检', { icon: 'reload' }))
  actions.push(p.granted
    ? button('revoke', '撤销配对', { destructive: true, confirm: '撤销与 ' + nameOf(p) + ' 的配对？对方将立即无法同步和执行命令，本机与它的双向授权都会删除。' })
    : button('forget', '忘记这台电脑', { destructive: true, confirm: '删除与 ' + nameOf(p) + ' 的配对？本机的镜像目录会保留，但无法再同步。' }))
  const list = projects => (projects ?? []).map(x => '- `' + x.root + '`' + (x.exec ? '（可执行命令）' : '（仅同步文件）')).join('\n')
  const body = [
    p.granted?.level === 'projects' ? '**本机授权给它的项目**\n\n' + list(p.granted.projects) : '',
    p.received?.level === 'projects' ? '**它授权给本机的项目**\n\n' + list(p.received.projects) : ''
  ].filter(Boolean).join('\n\n')
  return {
    title: nameOf(p), icon: 'user',
    badges: [p.granted && badge('源电脑：本机', 'info'), p.received && badge('源电脑：对方', 'info')].filter(Boolean),
    fields: [
      field('它对本机项目的权限', access(p.granted)),
      field('本机对它项目的权限', access(p.received)),
      field('隧道', p.received ? (states?.reason ?? '未检查') : '不需要'),
      field('最近自检', p.check ? (p.check.ok ? '通过 · ' : '失败 · ') + ago(p.check.at) + (p.check.error ? '\n' + p.check.error : '') : '未做过'),
      field('配对时间', ago(p.pairedAt)),
      field('设备 ID', p.id, true),
      field('Kettu 主机 ID', p.hostId, true)
    ],
    body: body || undefined,
    actions
  }
}

async function grantForm({ peer: id }) {
  const { p } = await peerOf(id)
  need(p.granted, '本机没有授权给这台电脑')
  const projects = p.granted.projects ?? []
  return {
    scope: [nameOf(p)],
    fields: [
      {
        key: 'level', type: 'choice', label: '信任档', value: p.granted.level, description: levelHelp.full + '\n' + levelHelp.projects,
        options: [{ value: 'full', label: levels.full }, { value: 'projects', label: levels.projects }]
      },
      { key: 'projects', type: 'text', label: '授权项目（每行一个）', maxLength: 2000, value: projects.map(x => x.root).join('\n') },
      { key: 'exec', type: 'switch', label: '允许在这些项目执行命令', value: projects.length > 0 && projects.every(x => x.exec), description: '保存后对列出的全部项目生效；逐个调整用「项目执行权限」。' }
    ],
    submit: button('grant', '保存授权', { primary: true, confirm: '修改对 ' + nameOf(p) + ' 的授权？立即生效。' })
  }
}

async function grantsView({ peer: id }) {
  const { p } = await peerOf(id)
  need(p.granted?.level === 'projects', '只有按项目授权才有项目列表')
  return {
    scope: [nameOf(p)],
    rows: p.granted.projects.map((x, i) => ({
      id: String(i), title: base(x.root), subtitle: x.root, mono: true, icon: 'folder',
      badges: [badge(x.exec ? '可执行命令' : '仅同步文件', x.exec ? 'warning' : 'neutral')],
      actions: [
        button('toggle', x.exec ? '禁止执行命令' : '允许执行命令', { confirm: (x.exec ? '禁止 ' : '允许 ') + nameOf(p) + ' 在 ' + x.root + ' 执行命令？' }),
        button('remove', '移除授权', { destructive: true, confirm: '不再允许 ' + nameOf(p) + ' 镜像 ' + x.root + '？' })
      ]
    })),
    empty: { title: '没有授权项目' },
    actions: [link('grant', '修改授权', { peer: p.id })]
  }
}

async function takeForm() {
  const o = await overview()
  const peers = o.peers.filter(p => p.received)
  need(peers.length, '还没有电脑授权给本机。请在项目所在的电脑（源电脑）的远程助手里配对本机。')
  // 现场向每台源电脑取一次授权和项目列表；取不到就用上次自检的结果。
  const choices = []
  for (const p of peers) {
    const access = await api('peerProjects', { peer: p.id }).catch(() => p.received)
    const roots = access.level === 'full' ? access.known ?? [] : (access.projects ?? []).map(x => x.root)
    for (const root of roots) choices.push({ peer: p.id, root, label: nameOf(p) + ' · ' + base(root) })
  }
  remember('take', choices.slice(0, 100))
  const options = [{ value: 'manual', label: '手动填写路径' }, ...choices.slice(0, 100).map((c, i) => ({ value: String(i), label: c.label }))]
  const fields = [{
    key: 'project', type: 'choice', label: '项目', options, value: choices.length ? '0' : 'manual',
    description: choices.length ? '列出源电脑在 Kettu 里开过会话的项目，或授权给本机的项目。不在列表里就选「手动填写路径」。'
      : '源电脑还没有报来项目列表，请手动填写路径。'
  }]
  if (peers.length > 1) {
    fields.push({ key: 'peer', type: 'choice', label: '源电脑（手动填写时）', options: peers.map(p => ({ value: p.id, label: nameOf(p) })), value: peers[0].id })
  }
  fields.push(
    { key: 'handRoot', type: 'text', label: '源电脑上的项目目录（手动填写时）', maxLength: 1000, placeholder: '/Users/me/Developer/project', description: '项目 Git 根目录的绝对路径。' },
    { key: 'name', type: 'text', label: '镜像名（可选）', maxLength: 64, description: '同一个项目要建第二份镜像时填写，用于隔离并行工作。' }
  )
  return { scope: ['在本机建镜像'], fields, submit: button('take', '建立镜像', { primary: true }) }
}

async function mirrorView({ mirror: id }) {
  const { mirror: m, changes } = await api('mirror', { mirror: id })
  remember('changes.' + id, changes)
  const o = await overview()
  const peer = o.peers.find(p => p.id === m.peer)
  const c = m.counts ?? {}
  const last = m.lastSync
  const lines = changes.slice(0, 30).map(x => '- ' + (changeStates[x.state] ?? x.state) + (x.reason ? '（' + (reasons[x.reason] ?? x.reason) + '）' : '') + '：`' + x.path + '`')
  if (changes.length > 30) lines.push('- …另有 ' + (changes.length - 30) + ' 项，见「待同步」')
  return {
    title: base(m.handRoot), icon: 'folder',
    subtitle: '源电脑 ' + nameOf(peer),
    badges: [
      m.missing ? badge('目录已删除', 'danger') : badge(mirrorStates[m.state] ?? m.state, m.state === 'ready' ? 'success' : m.state === 'error' ? 'danger' : 'info'),
      badge(m.autoSync ? '自动同步' : '自动同步已暂停', m.autoSync ? 'neutral' : 'warning')
    ],
    fields: [
      field('镜像目录', m.root, true),
      field('源电脑项目目录', m.handRoot, true),
      field('待推送 / 待拉取 / 冲突', (c.push ?? 0) + ' / ' + (c.pull ?? 0) + ' / ' + (c.conflict ?? 0)),
      field('不写回 / 仅在源电脑的二进制 / 跳过', (c.notWritten ?? 0) + ' / ' + (c.binary ?? 0) + ' / ' + (c.skipped ?? 0)),
      field('最近同步', last ? ago(last.at) + ' · ' + (triggers[last.trigger] ?? last.trigger) + ' · ' + (directions[last.direction] ?? last.direction) + ' · ' + (last.ok ? '成功' : '失败：' + (last.error ?? '')) : '未同步')
    ],
    body: [
      lines.length ? '**当前差异**\n\n' + lines.join('\n') : '镜像与源电脑一致。',
      '**怎么用**：在侧边栏打开这个镜像项目开会话；还没加成项目的，点下面的「添加为 Kettu 项目」。冲突由 agent 用 hand_diff / hand_resolve 处理。',
      '```text\n' + m.root + '\n```'
    ].join('\n\n'),
    actions: [
      link('sessions', '会话改动', { mirror: m.id }, { icon: 'comment', primary: true }),
      button('sync', '立即同步', { icon: 'reload' }),
      button('autoSync', m.autoSync ? '暂停自动同步' : '恢复自动同步'),
      link('changes', '待同步', { mirror: m.id }, { icon: 'list' }),
      link('log', '同步日志', { mirror: m.id }, { icon: 'clock' }),
      link('jobs', '命令记录', { mirror: m.id }, { icon: 'play' }),
      button('project', '添加为 Kettu 项目', { icon: 'plus', disabled: !!m.missing }),
      button('remove', '移除镜像', { icon: 'trash', destructive: true,
        confirm: '移除后不再同步这个镜像，同步记录和会话改动一并删除。镜像文件夹 ' + m.root + ' 保留，需要时自己删除。' })
    ]
  }
}

// 请用户在确认卡里把镜像目录加成 Kettu 项目，返回给用户看的结果。
async function addProject(root) {
  const { outcome } = await kettu.call('projects.add', { path: root, reason: '把 Remote Hand 镜像加成项目，之后在这个项目里开会话干活。' })
  return {
    added: '已添加为 Kettu 项目，在侧边栏打开它开会话。',
    already_registered: '镜像已经是 Kettu 项目。',
    declined: '没有添加为项目；需要时在镜像页点「添加为 Kettu 项目」。',
    expired: '确认超时，没有添加为项目；需要时在镜像页点「添加为 Kettu 项目」。'
  }[outcome]
}

async function changesView({ mirror: id }) {
  const { changes } = await api('mirror', { mirror: id })
  remember('changes.' + id, changes)
  return {
    rows: changes.slice(0, 200).map((x, i) => ({
      id: String(i), title: x.path, mono: true, icon: 'file',
      badges: [
        badge(changeStates[x.state] ?? x.state, x.state === 'conflict' ? 'danger' : x.state === 'notWritten' ? 'warning' : 'info'),
        x.reason && badge(reasons[x.reason] ?? x.reason)
      ].filter(Boolean),
      actions: [link('diff', '查看差异', { mirror: id, index: String(i) })]
    })),
    empty: { title: '没有待同步的文件', description: '已经写回源电脑的改动，在镜像的「会话改动」里看。' },
    actions: [button('refresh', '刷新', { icon: 'reload' })]
  }
}

async function diffView({ mirror: id, index }) {
  const change = memo.get('changes.' + id)?.[Number(index)]
  need(change, '列表已过期，请返回「待同步」重新打开。')
  const d = await api('fileDiff', { mirror: id, path: change.path })
  return {
    title: base(d.path), subtitle: d.path, icon: 'file',
    badges: [badge(changeStates[d.state] ?? d.state, d.state === 'conflict' ? 'danger' : 'info'), d.truncated && badge('已截断', 'warning')].filter(Boolean),
    body: d.diff ? fence(d.diff) : '没有可显示的文本差异（二进制、链接或已一致）。'
  }
}

async function logView({ mirror: id, before }) {
  const { entries, more } = await api('syncLog', before ? { mirror: id, before } : { mirror: id })
  entries.forEach(e => remember('entry.' + id + '.' + e.id, e))
  const actions = [button('refresh', '刷新', { icon: 'reload' })]
  if (more && entries.length) actions.push(link('log', '更早的记录', { mirror: id, before: entries.at(-1).id }))
  return {
    rows: entries.map(e => ({
      id: String(e.id).slice(0, 128),
      title: ago(e.at) + ' · ' + (triggers[e.trigger] ?? e.trigger) + ' · ' + (directions[e.direction] ?? e.direction),
      subtitle: e.ok
        ? '推送 ' + e.pushed.length + ' · 拉取 ' + e.pulled.length + ' · 冲突 ' + e.conflicts.length + ' · 不写回 ' + e.notWritten.length
        : '失败：' + (e.error ?? ''),
      icon: 'clock', badges: [badge(e.ok ? (e.conflicts.length ? '有冲突' : '成功') : '失败', e.ok ? (e.conflicts.length ? 'warning' : 'success') : 'danger')],
      actions: [link('entry', '查看', { mirror: id, entry: String(e.id).slice(0, 200) })]
    })),
    empty: { title: '还没有同步记录' },
    actions
  }
}

async function sessionTitles() {
  const { sessions } = await kettu.call('sessions.list', { limit: 200, includeArchived: true }).catch(() => ({ sessions: [] }))
  return new Map(sessions.map(x => [x.id, x.title]))
}

const changeKinds = { added: '新增', modified: '修改', deleted: '删除', unchanged: '改回原样' }
const lineCounts = f => [f.add ? '+' + f.add : '', f.del ? '−' + f.del : ''].filter(Boolean).join(' ') || '—'
const code = p => '`' + String(p).replaceAll('`', "'").replaceAll('|', '\\|') + '`'

// 改动的总表：每个文件一行，变化类型和增删行数。
function fileTable(files) {
  return '| 文件 | 变化 | 行数 |\n|---|---|---|\n' +
    files.map(f => '| ' + code(f.path) + ' | ' + (changeKinds[f.kind] ?? '修改') + ' | ' + lineCounts(f) + ' |').join('\n')
}

// 每个文件一段差异：新增最多 80 行，删除只写行数；超过 Kettu 正文上限就停下并说明。
function fileDiffs(files, limit) {
  const parts = []
  let used = 0
  for (const [i, f] of files.entries()) {
    let block
    if (f.kind === 'deleted') block = '删除了 ' + f.del + ' 行。'
    else if (f.kind === 'unchanged') block = '这次对话最后改回了原样。'
    else if (f.text === null) block = '差异太长，没有显示。'
    else if (!f.text) block = '没有记录差异（0.5.4 以前的推送不记录）。'
    else block = fence(f.text) + (f.more ? '\n\n还有 ' + f.more + ' 行未显示。' : '')
    const section = '#### ' + code(f.path) + ' · ' + (changeKinds[f.kind] ?? '修改') + ' · ' + lineCounts(f) + '\n\n' + block
    if (used + section.length > limit) {
      parts.push('_还有 ' + (files.length - i) + ' 个文件的差异超过页面上限，没有显示。_')
      break
    }
    parts.push(section)
    used += section.length
  }
  return parts.join('\n\n')
}

async function entryView({ mirror: id, entry, session }) {
  if (session) {
    // 这次对话的净变化：每个文件「第一次推送前 → 最后一次推送后」，再列推送记录。
    const { files, pushes } = await api('sessionDiff', { mirror: id, session })
    const title = (await sessionTitles()).get(session)
    const add = files.reduce((n, f) => n + f.add, 0)
    const del = files.reduce((n, f) => n + f.del, 0)
    const log = pushes.length ? '**推送记录**\n\n' + pushes.map(p =>
      '- ' + ago(p.at) + ' · ' + (triggers[p.trigger] ?? p.trigger) + ' · ' + p.pushed.slice(0, 5).map(code).join('、') +
      (p.pushed.length > 5 ? ' 等 ' + p.pushed.length + ' 个' : '')).join('\n') : ''
    const head = files.length ? fileTable(files)
      : pushes.length ? '这个会话的推送发生在 0.5.5 之前，没有记录净变化；每次推送的差异可在「同步日志」里看。'
      : '这个会话还没有推送过改动。'
    return {
      title: title || '会话 ' + short(session), icon: 'comment',
      subtitle: '改了 ' + files.length + ' 个文件 · ' + lineCounts({ add, del }) + (pushes.length ? ' · 最近推送 ' + ago(pushes[0].at) : ''),
      body: [head, fileDiffs(files, 19000 - head.length - log.length), log].filter(Boolean).join('\n\n')
    }
  }
  const e = memo.get('entry.' + id + '.' + entry)
  need(e, '记录已过期，请返回同步日志重新打开。')
  const section = (title, list) => list.length ? '**' + title + '**\n\n' + list.map(p => '- ' + code(p)).join('\n') : ''
  const files = e.pushed.length ? (await api('pushPatches', { mirror: id, entry: e.id }).catch(() => ({ files: [] }))).files : []
  const pushed = files.length ? '**推送到源电脑**\n\n' + fileTable(files) : section('推送到源电脑', e.pushed)
  const body = [pushed, section('拉到镜像', e.pulled), section('冲突', e.conflicts), section('不写回', e.notWritten)]
    .filter(Boolean).join('\n\n') || '这次同步没有文件变化。'
  return {
    title: (triggers[e.trigger] ?? e.trigger) + ' · ' + (directions[e.direction] ?? e.direction),
    subtitle: ago(e.at), icon: 'clock',
    badges: [badge(e.ok ? '成功' : '失败', e.ok ? 'success' : 'danger'), e.truncated && badge('清单已截断', 'warning')].filter(Boolean),
    fields: e.error ? [field('错误', e.error)] : undefined,
    body: files.length ? body + '\n\n' + fileDiffs(files, 19000 - body.length) : body
  }
}

async function sessionsView({ mirror: id }) {
  const { sessions } = await api('sessionChanges', { mirror: id })
  const titles = await sessionTitles()
  return {
    rows: sessions.map(x => ({
      id: 's.' + x.session.slice(0, 120), icon: 'comment', end: ago(x.last),
      title: titles.get(x.session) || '会话 ' + short(x.session),
      subtitle: x.pushes + ' 次推送 · ' + x.files.length + ' 个文件：' + x.files.slice(0, 5).join('、') + (x.files.length > 5 ? '…' : ''),
      actions: [link('entry', '查看改动', { mirror: id, session: x.session })]
    })),
    empty: { title: '还没有会话推送过改动', description: '在镜像项目里开会话，agent 改的文件写回源电脑后，会按会话列在这里。' },
    actions: [button('refresh', '刷新', { icon: 'reload' })]
  }
}

async function jobsView({ mirror: id }) {
  const { jobs } = await api('jobs', { mirror: id })
  return {
    rows: jobs.map(j => ({
      id: j.job, title: j.command.slice(0, 200), mono: true, icon: 'play',
      subtitle: ago(j.started) + (j.status === 'exited' ? ' · 退出码 ' + j.exit : j.signal ? ' · ' + j.signal : ''),
      badges: [badge(jobStates[j.status] ?? j.status, j.status === 'running' ? 'info' : j.status === 'exited' && j.exit === 0 ? 'success' : 'warning')],
      actions: [link('job', '查看', { mirror: id, job: j.job })]
    })),
    empty: { title: '近期没有命令', description: '命令由 agent 用 hand_exec 在源电脑执行。' },
    actions: [button('refresh', '刷新', { icon: 'reload' })]
  }
}

async function jobView({ mirror: id, job }) {
  const j = await api('job', { mirror: id, job })
  const output = (title, head, tail) => {
    if (!head && !tail) return ''
    let text = '**' + title + '**\n\n' + fence(head ?? '')
    if (j.truncated && tail) text += '\n\n**' + title + '（末尾）**\n\n' + fence(tail)
    return text
  }
  const actions = [button('refresh', '刷新', { icon: 'reload' })]
  if (j.status === 'running') actions.unshift(button('cancel', '取消命令', { destructive: true, confirm: '终止这条命令？已经产生的文件改动不会撤销。' }))
  return {
    title: j.command.slice(0, 200), icon: 'play',
    badges: [badge(jobStates[j.status] ?? j.status, j.status === 'running' ? 'info' : 'neutral'), j.truncated && badge('输出已截断', 'warning')].filter(Boolean),
    fields: [field('开始', ago(j.started)), field('退出码', j.exit ?? '—'), field('信号', j.signal ?? '—'), field('命令 ID', j.job, true)],
    body: [output('标准输出', j.stdout, j.stdoutTail), output('标准错误', j.stderr, j.stderrTail)].filter(Boolean).join('\n\n') || '暂无输出。',
    actions
  }
}

const views = {
  home, overview: home, install: installView, pair: pairForm, peer: peerView, grant: grantForm, grants: grantsView, take: takeForm,
  mirror: mirrorView, sessions: sessionsView, changes: changesView, diff: diffView, log: logView, entry: entryView, jobs: jobsView, job: jobView
}

kettu.on('view.data', async ({ view, params = {} }) => {
  const make = views[view]
  if (!make) return { rows: [], empty: { title: '未知页面' } }
  try {
    return await make(params)
  } catch (error) {
    // 表单和详情没有统一的出错形态，用一个只含说明的详情兜住；列表返回空态。
    const text = message(error)
    const listKinds = ['home', 'overview', 'grants', 'sessions', 'changes', 'log', 'jobs']
    if (listKinds.includes(view)) return { rows: [], empty: { title: '无法读取', description: text }, actions: [button('refresh', '刷新', { icon: 'reload' })] }
    if (['pair', 'grant', 'take'].includes(view)) {
      return {
        fields: [{ key: 'reason', type: 'text', label: '暂时无法填写', description: text.slice(0, 300), value: '', maxLength: 1 }],
        submit: button('noop', '无法提交', { disabled: true })
      }
    }
    return { title: '无法读取', body: text }
  }
})

// ---------- 视图操作 ----------

// 通知对方取回最新授权；from 让对方按助手设备 id 认出本机。
async function refresh(peer) {
  const from = (await overview()).device.id
  await send(peer.hostId, { step: 'refresh', from }).catch(() => {})
}

async function grant(peer, level, projects) {
  const value = await api('grant', level === 'full' ? { peer: peer.id, level } : { peer: peer.id, level, projects })
  await refresh(peer)
  return value
}

async function operate({ view, action, row, params = {}, values = {} }) {
  if (action === 'refresh') {
    if (view === 'home' || view === 'overview') await ensureTunnels(true)
    return {}
  }
  if (action === 'install') {
    await kettu.call('sessions.start', { prompt: installPrompt, title: '安装 Remote Hand 本机助手' })
    return { notice: '已开会话「安装 Remote Hand 本机助手」，在会话里批准 hand_setup 工具调用，装好后回来点「刷新」。' }
  }
  if (view === 'install' && action === 'check') {
    await overview()
    return { open: { view: 'home' }, notice: '本机助手已就绪' }
  }
  if (action === 'pair.clear') {
    await kettu.call('storage.delete', 'pairing')
    return {}
  }
  if (view === 'pair' && action === 'pair') {
    const hostId = values.host
    const level = values.level
    need(typeof hostId === 'string' && hostId, '请选择对方电脑')
    need(level === 'full' || level === 'projects', '请选择信任档：完全信任或按项目授权')
    const roots = projectLines(values.projects)
    need(level === 'full' || roots.length, '按项目授权至少填写一个项目目录')
    need(roots.every(r => r.startsWith('/')), '项目目录必须是绝对路径')
    const host = (await kettu.call('remote.hosts.list')).find(h => h.id === hostId && !h.isSelf)
    need(host, '对方电脑不在 Kettu 已配对列表中')
    const args = { hostId, hostName: host.name, level }
    if (level === 'projects') args.projects = roots.map(root => ({ root, exec: values.exec === true }))
    const { message: offer } = await api('pairStart', args)
    const pair = await kettu.call('random.bytes', 16)
    await setPairing({ hostId, hostName: host.name, pair, state: 'waiting', started: Date.now(), at: Date.now() })
    try {
      await send(hostId, { step: 'offer', pair, message: offer })
    } catch {
      await setPairing({ hostId, hostName: host.name, state: 'failed', error: '无法把邀请发给对方：确认对方在线、已安装并启用本插件（需从同一 GitHub 来源安装）。', started: Date.now(), at: Date.now() })
    }
    return { open: { view: 'home' }, notice: '已向 ' + host.name + ' 发起配对，对方会自动完成。' }
  }
  if (view === 'peer') {
    const { p } = await peerOf(params.peer)
    if (action === 'check') {
      const r = await api('check', { peer: p.id })
      return r.ok ? { notice: '自检通过' } : { error: '自检失败：' + (r.error ?? '未知原因') }
    }
    if (action === 'revoke') {
      const from = (await overview()).device.id
      await api('revoke', { peer: p.id })
      await send(p.hostId, { step: 'refresh', from }).catch(() => {})
      await ensureTunnels(true)
      return { open: { view: 'home' }, notice: '已撤销与 ' + nameOf(p) + ' 的配对' }
    }
    if (action === 'forget') {
      await api('forget', { peer: p.id })
      await ensureTunnels(true)
      return { open: { view: 'home' }, notice: '已删除与 ' + nameOf(p) + ' 的配对' }
    }
  }
  if (view === 'grant' && action === 'grant') {
    const { p } = await peerOf(params.peer)
    const level = values.level
    need(level === 'full' || level === 'projects', '请选择信任档')
    const roots = projectLines(values.projects)
    need(level === 'full' || roots.length, '按项目授权至少填写一个项目目录')
    need(roots.every(r => r.startsWith('/')), '项目目录必须是绝对路径')
    await grant(p, level, roots.map(root => ({ root, exec: values.exec === true })))
    return { open: { view: 'peer', params: { peer: p.id } }, notice: '授权已更新' }
  }
  if (view === 'grants' && (action === 'toggle' || action === 'remove')) {
    const { p } = await peerOf(params.peer)
    const list = p.granted?.projects ?? []
    const target = list[Number(row)]
    need(p.granted?.level === 'projects' && target, '列表已过期，请刷新')
    const next = action === 'remove' ? list.filter(x => x !== target) : list.map(x => x === target ? { ...x, exec: !x.exec } : x)
    need(next.length, '至少保留一个项目；不再授权请在电脑详情里撤销配对')
    await grant(p, 'projects', next)
    return { notice: '授权已更新' }
  }
  if (view === 'take' && action === 'take') {
    let peer, handRoot
    if (values.project === 'manual' || values.project === undefined) {
      const o = await overview()
      peer = typeof values.peer === 'string' ? values.peer : o.peers.find(p => p.received)?.id
      handRoot = String(values.handRoot ?? '').trim()
      need(handRoot.startsWith('/'), '请填写源电脑上项目的绝对路径')
    } else {
      const choice = memo.get('take')?.[Number(values.project)]
      need(choice, '列表已过期，请重新打开本页')
      ;({ peer, root: handRoot } = choice)
    }
    need(peer, '请选择源电脑')
    const name = String(values.name ?? '').trim()
    await ensureTunnels(true)
    const { mirror } = await api('mirrorCreate', name ? { peer, handRoot, name } : { peer, handRoot })
    // 镜像已建好，添加项目失败只提示，不当成建镜像失败。
    const project = await addProject(mirror.root).catch(error => '添加项目失败：' + message(error))
    return { open: { view: 'mirror', params: { mirror: mirror.id } }, notice: '正在首次拉取。' + project }
  }
  if (view === 'mirror') {
    if (action === 'remove') {
      const { root } = await api('mirrorRemove', { mirror: params.mirror })
      return { open: { view: 'home' }, notice: '已移除镜像。侧边栏里的项目请手动移除' + (root ? '，镜像文件夹 ' + root + ' 如果还在，需要时自己删除' : '') + '。' }
    }
    if (action === 'project') {
      const { mirror } = await api('mirror', { mirror: params.mirror })
      return { notice: await addProject(mirror.root) }
    }
    if (action === 'sync') {
      await ensureTunnels(true)
      await api('sync', { mirror: params.mirror, direction: 'both' })
      return { notice: '已开始同步，稍后刷新查看结果' }
    }
    if (action === 'autoSync') {
      const { mirror } = await api('mirror', { mirror: params.mirror })
      await api('autoSync', { mirror: mirror.id, enabled: !mirror.autoSync })
      return { notice: mirror.autoSync ? '已暂停自动同步，agent 仍可用 hand_sync 手动同步' : '已恢复自动同步' }
    }
  }
  if (view === 'job' && action === 'cancel') {
    const r = await api('cancel', { mirror: params.mirror, job: params.job })
    return { notice: '命令状态：' + (jobStates[r.status] ?? r.status) }
  }
  return {}
}

let busy = false
kettu.on('view.action', async input => {
  if (input.action === 'refresh') return operate(input).catch(error => ({ error: message(error) }))
  if (busy) return { error: '上一个操作还在进行，请稍候' }
  busy = true
  try {
    return await operate(input)
  } catch (error) {
    return { error: message(error) }
  } finally {
    busy = false
  }
})

// 按需加载：加载即核对一次隧道。
ensureTunnels(true)
