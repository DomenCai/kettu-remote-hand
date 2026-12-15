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
const stale = '页面已过期，请返回首页重新读取授权项目'
const tooLarge = '结果过大，无法完整显示。请在本机用 CLI 核对'
const expired = '预览已过期或文件已变化，请重新检查差异'
const unknown = '操作结果未知，请先核对双端任务和实际文件，勿重复操作'
const denied = '助手拒绝认证，请核对本机面板令牌'
const button = (id, label, options) => ({ id, label, ...options })
const link = (view, label, params) => button(view, label, { open: { view, params } })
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
  if (/branch drift/.test(reason)) return 'Hand 分支已变化，请核对原分支'
  if (/project or operation denied|unknown task/.test(reason)) return '请核对项目授权和任务是否仍有效'
  if (/existing main is not empty/.test(reason)) return '常驻目录非空，请保留原内容并检查目录配置'
  if (/conflict|unsupported|ignored/.test(reason)) return '存在冲突或不支持的文件，请检查差异'
  return '助手请求失败，请核对双方助手、项目配对及隧道'
}

// 只由用户操作调用。宿主单次等待 30 秒，network.fetch 最多返回 256 KiB。
async function request(body, version, started) {
  const { state, mapping: m } = await check()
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
      return { projects: value.projects, role: value.role, port, mapping: m }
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
  const { paused, mapping: m, reason, retryAt, state } = await check()
  const mode = paused === null ? '状态未知' : paused ? '自动连接已暂停' : '自动连接已开启'
  const rows = [
    warning,
    mode + ' · ' + reason,
    retryAt && Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)) + ' 秒后重试',
    m && '隧道  ' + m.localPort + ' → ' + (m.hostId || '未设置') + ':' + m.remotePort
  ]
  const actions = [link('hosts', '选择已配对电脑')]
  try {
    const { port } = await credentials()
    rows.push('本机助手  http://127.0.0.1:' + port + ' · ' + assistant)
    actions.push(button('list', '检查助手与授权项目', { primary: true, disabled: state !== 'mapped' }))
  } catch (error) {
    rows.push('本机助手  ' + message(error))
  }
  rows.push(catalog ? '上次读取 ' + catalog.projects.length + ' 个授权项目，双向可用性以任务操作为准' : '项目  未检查')
  if (!catalog) rows.push('请在 Kettu 配对电脑，并在两端手动启动助手。')
  if (warning) actions.push(button('acknowledge', '已核对双端实际结果，清除提示'))
  actions.push(button('refresh', '刷新主机与隧道'),
    button('connect', '连接并恢复自动'), button('close', '关闭并暂停自动连接', { destructive: true }))
  return { text: rows.filter(Boolean).join('\n').slice(0, 500), actions }
}

async function computers() {
  const hosts = await kettu.call('remote.hosts.list')
  const { hostId } = await mapping()
  return {
    rows: hosts.filter(h => !h.isSelf).map(h => ({
      id: h.id, title: h.name || h.id, subtitle: h.id,
      badges: [badge(h.online ? '在线' : '离线', h.online ? 'success' : 'neutral')],
      actions: [button('choose', h.id === hostId ? '已选择' : '选择电脑', {
        disabled: h.id === hostId, destructive: true,
        confirm: '将受管隧道切换到 ' + h.name + '（' + h.id + '）？请核对配对身份。暂停状态不变。'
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
    scope: [catalog.role, all ? '助手授权' : '面板绑定'],
    rows: items.map(p => ({
      id: p.project, title: p.project, subtitle: p.root, mono: true,
      badges: [badge(modes[p.mode] || '未绑定')],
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
    actions.push(link('tasks', '查看任务与路径', params),
      button('prepare.' + p.mode, p.mode === 'persistent' ? '创建或复用常驻镜像' : '新建独立任务', {
        primary: true, destructive: true, confirm: '为 ' + p.project + ' 准备' + modes[p.mode] + '？将从 Hand 读取项目文件。'
      }))
  }
  if (p.mode !== 'persistent') actions.push(button('persistent', '绑定为常驻镜像'))
  if (p.mode !== 'isolated') actions.push(button('isolated', '绑定为独立任务'))
  if (p.mode) actions.push(button('unbind', '解除面板绑定'))
  return {
    title: p.project, subtitle: '绑定只控制面板显示和创建模式，不改变助手授权，也不删除已有任务。',
    fields: [field('本机根目录', p.root), field('模式', modes[p.mode] || '未绑定'),
      field('任务数', String(p.tasks.length)), field('双端检查', p.status || '尚未检查，请准备镜像或查看任务差异')],
    actions
  }
}

function tasksView(p, params) {
  requirePanel(p.mode)
  requirePanel(p.tasks.length <= 200, tooLarge)
  return {
    scope: [p.project],
    rows: p.tasks.map(t => ({
      id: t.task, title: t.task, subtitle: t.path || '路径请在 Brain 端查看', mono: true,
      badges: [badge(modes[t.mode])],
      actions: [link('task', '查看任务', { ...params, task: t.task })]
    })),
    empty: { title: '暂无任务', description: '请返回项目页准备镜像，或返回首页重新读取授权项目。' }
  }
}

function taskView(p, t) {
  const actions = [button('status', '检查差异与冲突', { primary: true })]
  if (t.mode === 'persistent') actions.push(button('pull', '刷新常驻镜像', {
    destructive: true, confirm: '从 Hand 拉取安全变更到 ' + p.project + ' 的常驻镜像？冲突文件不会自动覆盖。'
  }))
  requirePanel(!t.path || t.path.length <= 500, tooLarge)
  return {
    title: modes[t.mode], scope: [p.project],
    fields: [field('任务', t.task), field('Brain 路径', t.path || '请在 Brain 的任务列表查看')],
    subtitle: '在 Brain 手动打开任务目录，用本地模式新建普通会话。插件无法代开会话或添加左栏项目。',
    actions
  }
}

function changesView(params) {
  requirePanel(report && params.report === report.id && params.task === report.task && params.project === report.project)
  if (report.applied) return {
    rows: [], empty: { title: '已写回一个文件，请重新检查差异' },
    actions: [button('status', '重新检查差异')]
  }
  const { changes, written } = report
  requirePanel(changes.length <= 200, tooLarge)
  const conflicts = changes.filter(c => c.state === 'conflict').length
  return {
    scope: [params.project, changes.length + ' 项', conflicts + ' 个冲突', '已写入 ' + written.length + ' 项'],
    rows: changes.map((c, i) => ({
      id: String(i), title: c.name.slice(0, 200), subtitle: c.name.slice(200), mono: true,
      badges: [badge(c.state, c.state === 'ready' ? 'success' : c.state === 'conflict' ? 'danger' : 'warning')],
      actions: [button('diff', '预览此文件')]
    })),
    empty: { title: '没有待处理差异' },
    actions: [button('status', '重新检查差异')]
  }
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
  requirePanel(file && file.id === params.preview && file.project === params.project &&
    file.task === params.task && Date.now() < file.expires, expired)
  const { name, body, state, consumed } = file
  const ready = state === 'ready' && !consumed
  if (ready) file.confirm = 'apply.' + await nonce()
  return {
    title: '单文件预览', scope: [params.project, state],
    subtitle: consumed || (ready ? '仅写回此文件，助手将再次核对双方内容。' : '当前状态不可写回。'),
    fields: [field('任务', params.task), field('相对路径', name)],
    body,
    actions: ready ? [button(file.confirm, '确认写回 Hand', {
      destructive: true, confirm: file.prompt
    })] : []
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
    if (view === 'changes') return changesView(params)
    if (view === 'preview') return await previewView(params)
    throw new PanelError('未知视图')
  } catch (error) {
    throw Error(message(error))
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
  assistant = '已连接 · ' + data.role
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
  async function send(body) {
    const item = catalog?.projects.find(p => p.project === body.project)
    try {
      const result = await request(body, version, started)
      if (item) item.status = '上次操作成功'
      return result
    } catch (error) {
      if (item) item.status = message(error)
      throw error
    }
  }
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
    requirePanel(p.mode && action === 'prepare.' + p.mode)
    report = preview = null
    const { task, mode, path } = await send({ op: 'prepare', project, mode: p.mode })
    p.tasks = [{ task, mode, path }, ...p.tasks.filter(t => t.task !== task)]
    return { open: { view: 'task', params: { ...params, task } } }
  }
  const t = taskFor(p, params)
  const task = t.task
  if (view === 'changes') requirePanel(report && params.report === report.id)
  if ((view === 'task' || view === 'changes') && (action === 'status' ||
      (view === 'task' && action === 'pull' && t.mode === 'persistent'))) {
    report = preview = null
    const id = await nonce()
    const result = await send({ op: action === 'pull' ? 'refresh' : 'status', project, task })
    report = { ...result, id, project }
    return { open: { view: 'changes', params: { ...params, report: id } } }
  }
  if (view === 'changes' && action === 'diff') {
    requirePanel(!report.applied && report.task === task && report.project === project && /^\d+$/.test(row))
    const name = report.changes[Number(row)]?.name
    requirePanel(name)
    preview = null
    const id = await nonce()
    const result = await send({ op: 'diff', project, task, paths: [name] })
    const c = result.changes[0]
    requirePanel(result.changes.length === 1 && c.name === name, expired)
    requirePanel(c.state !== 'ready' || (typeof result.review === 'string' && result.review &&
      typeof c.patch === 'string' && c.patch.trim()), '缺少完整预览，禁止写回')
    const prompt = '将预览的单个文件写回 Hand 真实工作区？\n' + project + '\n' + name
    requirePanel(c.state !== 'ready' || prompt.length <= 300, tooLarge)
    preview = { id, project, task, name, prompt, state: c.state, body: patchBody(c.patch || '无可显示的镜像补丁'),
      review: result.review, expires: started + 300000 }
    return { open: { view: 'preview', params: { ...params, preview: id } } }
  }
  if (view === 'preview' && preview && preview.confirm && action === preview.confirm) {
    requirePanel(preview.id === params.preview && preview.project === project && preview.task === task &&
      preview.state === 'ready' && !preview.consumed && preview.review && Date.now() < preview.expires, expired)
    const { name, review } = preview
    preview.consumed = '凭证已使用，请返回任务重新检查差异。'
    preview.review = null
    await send({ op: 'apply', project, task, paths: [name], review })
    preview.consumed = '已写回 Hand，请返回任务重新检查差异。'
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
