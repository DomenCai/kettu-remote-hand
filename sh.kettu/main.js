// 一个脚本实例只管理本机设置中的一条回环映射。
const interval = 15000
let timer, running, last
let generation = 0
let delay = 0
let preference = Promise.resolve()
let preferenceError = ''
let catalog, report, preview, busy
let assistant = '未检查'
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
  if (status.paused) return ['paused', '已手动暂停，仅面板「连接并恢复自动」可恢复']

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
        status.failed = true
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
  catalog = report = preview = null
  assistant = '未检查'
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

const modes = { persistent: '常驻镜像', isolated: '独立任务' }
const roles = { hand: '源项目（Hand）', brain: '镜像端（Brain）' }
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
  requirePanel(port, url ? '地址只允许 http://127.0.0.1:端口' : '未设置，请在插件设置填写 apiUrl 和 apiToken')
  const token = await kettu.call('settings.secret', 'apiToken')
  requirePanel(token && /^[a-f0-9]{64}$/.test(token), '请在插件设置填写本机 api.token 的完整内容')
  return { port, token }
}

function assistantError(reason) {
  if (/too large|over \d+ MiB|larger than|too_large|过大/i.test(reason)) return tooLarge
  if (/timeout|timed out|超时/i.test(reason)) return '助手请求超时'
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
  const { state, mapping: m, computer } = await check()
  const { port, token } = await credentials()
  const tunnels = await kettu.call('remote.forward.list')
  requirePanel(version === generation)
  requirePanel(state === 'mapped', '请先选择在线电脑并连接隧道')
  requirePanel(port !== m.localPort && port !== m.remotePort && !tunnels.some(t => t.localPort === port),
    '面板端口不能使用隧道或对端助手端口')
  requirePanel(tunnels.some(t => matches(t, m)), '隧道已断开，未发送请求')
  if (body.op !== 'list') {
    requirePanel(catalog?.port === port && same(catalog.mapping, m))
  }
  if (body.op === 'apply') requirePanel(Date.now() < preview.expires, expired)
  const timeoutMs = Math.min(20000, 26000 - (Date.now() - started))
  requirePanel(timeoutMs >= 1000, '等待隧道超时，未发送请求')
  const mutate = ['prepare', 'refresh', 'apply'].includes(body.op)
  try {
    const response = await kettu.call('network.fetch', 'http://127.0.0.1:' + port + '/v1', {
      method: 'POST', timeoutMs, body: JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
    })
    requirePanel(version === generation, '请求期间配置已改变')
    requirePanel(response.status !== 403 && response.status !== 401, denied)
    requirePanel(response.body.length <= 256 * 1024, tooLarge)
    const result = JSON.parse(response.body)
    if (response.status !== 200 || result.error) throw new PanelError(assistantError(result.error))
    const value = result.value
    const invalid = '助手返回结果不完整'
    requirePanel(value && !JSON.stringify(value).includes(token), invalid)
    if (body.op === 'list') {
      requirePanel(value.version === '0.4.0' && ['brain', 'hand'].includes(value.role) &&
        Array.isArray(value.projects) && value.projects.every(validProject), '请核对本机助手版本和项目配置')
      return { projects: value.projects, role: value.role, port, mapping: m, computer: computer || m.hostId.slice(0, 8) }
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

async function home() {
  const { paused, mapping: m, computer, reason, retryAt, state, failed } = await check()
  let name = computer
  if (!name && m?.hostId) {
    const hosts = await kettu.call('remote.hosts.list').catch(() => [])
    name = hosts.find(h => h.id === m.hostId && !h.isSelf)?.name?.slice(0, 64)
  }
  const selected = name || (m?.hostId ? '电脑 ' + m.hostId.slice(0, 8) : '未选择')
  const wait = retryAt ? ' · ' + Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)) + ' 秒后重试' : ''
  const detail = failed ? (preferenceError ? '暂停状态未保存' : '操作失败，请核对权限') : reason
  const rows = [warning, '对端电脑  ' + selected,
    '隧道  ' + (paused ? '自动连接已暂停' : state === 'mapped' ? '已连接' : '未连接') +
      (state === 'paused' ? '' : ' · ' + detail + wait)]
  const actions = []
  let configured = false
  try {
    await credentials()
    configured = true
    rows.push('本机助手  ' + assistant)
  } catch (error) {
    rows.push('本机助手  ' + message(error))
  }
  if (preferenceError) {
    actions.push(button('close', '重新保存暂停状态', { primary: true, icon: 'lock' }))
  } else if (paused) {
    rows.push('恢复前不会自动连接或访问助手。')
    actions.push(button('connect', '连接并恢复自动', { primary: true, icon: 'play' }))
  } else if (state === 'mapped' && configured) {
    rows.push(catalog ? '已授权 ' + catalog.projects.length + ' 个项目，打开时重新读取。' : '先启动两端助手，再读取授权项目。')
    actions.push(button('list', catalog ? '打开项目' : '检查助手并打开项目', { primary: true, icon: 'folder' }))
  } else if (state === 'mapped') {
    rows.push('两端启动助手，在插件设置中填写本机面板地址和令牌。')
  } else if (state === 'retry') rows.push('请核对电脑在线状态和转发端口。')
  const choose = !m?.hostId || !name
  actions.push(link('hosts', choose ? '选择已配对电脑' : '切换电脑', undefined, { icon: 'globe', primary: choose && !actions.length }))
  if (warning) actions.push(button('acknowledge', '已核对双端结果，清除提示', { icon: 'check' }))
  actions.push(button('refresh', '刷新连接状态', { icon: 'reload', primary: !actions.some(a => a.primary) }))
  if (!paused && !preferenceError) actions.push(button('close', '关闭并暂停自动连接', { destructive: true, icon: 'lock' }))
  return { text: rows.filter(Boolean).join('\n'), actions }
}

async function computers() {
  const hosts = await kettu.call('remote.hosts.list')
  const { hostId } = await mapping()
  return {
    rows: hosts.filter(h => !h.isSelf).map(h => ({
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
      actions: [link('project', '管理项目', { list: catalog.id, project: p.project })]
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
  return {
    title: p.project, icon: 'folder', badges: [badge(p.mode ? '默认' + modes[p.mode] : '未绑定')],
    subtitle: '常驻镜像复用固定目录，适合日常接续。独立任务每次从源项目新建，适合委派。两种模式可同时使用。',
    fields: [field('本机 · ' + roles[catalog.role], p.root), field('对端电脑', catalog.computer || '已配对电脑')],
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

function taskView(p, t) {
  const stable = t.mode === 'persistent'
  const local = catalog.role === 'brain'
  const actions = [button('status', '检查差异', { icon: 'list', primary: !stable })]
  if (stable) actions.unshift(button('pull', '刷新常驻镜像', {
    primary: true, icon: 'reload', destructive: true, confirm: '从源项目拉取安全变更到 ' + p.project + '？保留镜像编辑和冲突。'
  }))
  requirePanel(!t.path || t.path.length <= 500, tooLarge)
  requirePanel(!t.path || (t.path.startsWith('/') && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(t.path)),
    '路径无法安全显示，请在镜像端核对')
  return {
    title: taskName(t), scope: [p.project, roles[catalog.role]], icon: stable ? 'folder' : 'branch',
    fields: [field('完整任务 ID', t.task), field(local ? '本机镜像路径' : '远端镜像路径（仅供核对）', t.path || '请在镜像端核对路径'),
      field('源项目（Hand）', local ? catalog.computer : '本机'),
      field('镜像端（Brain）', local ? '本机' : catalog.computer)],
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
    if (view === 'projects') return projects(params)
    const p = projectFor(params)
    if (view === 'project') return projectView(p, params)
    if (view === 'tasks') return tasksView(p, params)
    const t = taskFor(p, params)
    if (view === 'task') return taskView(p, t)
    if (view === 'changes') return changesView(params, t)
    if (view === 'preview') return await previewView(params)
    throw new PanelError('未知视图')
  } catch (error) {
    if (!(error instanceof PanelError) || error.message !== stale) throw Error(message(error))
    const actions = [link('tunnels', '返回远程助手', undefined, { icon: 'reload' })]
    return ['projects', 'tasks', 'changes'].includes(view)
      ? { rows: [], empty: { title: stale }, actions }
      : { title: '页面已过期', subtitle: stale, actions }
  }
})

async function readProjects(send) {
  catalog = report = preview = null
  const data = await send({ op: 'list' })
  const saved = await kettu.call('storage.get', 'bindings')
  const scope = JSON.stringify([data.mapping.hostId, data.port, data.role])
  const bindings = saved?.scope === scope ? saved.items : []
  for (const p of data.projects) {
    p.mode = bindings.find(b => b.project === p.project)?.mode
  }
  catalog = { ...data, id: await nonce(), scope }
  assistant = '上次检查成功 · ' + roles[data.role]
  return { open: { view: 'projects', params: {
    list: catalog.id, show: data.projects.some(p => p.mode) ? 'bound' : 'all'
  } } }
}

async function bind(p, action) {
  const items = catalog.projects.filter(item => item !== p && item.mode)
    .map(({ project, mode }) => ({ project, mode }))
  const mode = action === 'unbind' ? undefined : action
  if (mode) items.push({ project: p.project, mode })
  await kettu.call('storage.set', 'bindings', { scope: catalog.scope, items })
  p.mode = mode
  report = preview = null
  return { notice: mode ? '已绑定为' + modes[mode] : '已解除面板绑定' }
}

async function operate({ view, action, row, params = {} }) {
  const version = generation
  const started = Date.now()
  const send = body => request(body, version, started)
  if (view === 'tunnels' && action === 'acknowledge') {
    warning = ''
    return { notice: '已清除提示' }
  }
  if (view === 'hosts' && action === 'choose') {
    const hosts = await kettu.call('remote.hosts.list')
    requirePanel(hosts.some(h => h.id === row && !h.isSelf), '请选择已配对的对端')
    const legacy = (await kettu.call('settings.get', 'host')).trim()
    await kettu.call('storage.set', 'computer', { id: row, legacy })
    const result = await changed()
    return { notice: '已选择电脑 · ' + result.reason }
  }
  if (view === 'tunnels' && action === 'list') {
    try {
      const result = await readProjects(send)
      requirePanel(version === generation)
      return result
    } catch (error) {
      catalog = null
      assistant = message(error)
      throw error
    }
  }
  const p = projectFor(params)
  const project = p.project
  if (view === 'project') {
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
    const prompt = '将预览的文件写回源项目（Hand）？\n' + project + '\n' + name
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
      await check()
      return { notice: '已刷新' }
    }
    if (action === 'connect' || action === 'close') {
      const { state, reason } = await manual(action === 'close')
      return state === 'mapped' || state === 'paused' ? { notice: reason } : { error: reason }
    }
  }
  if (busy) return { error: '面板操作进行中，请先等待结果' }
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
