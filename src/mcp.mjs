import { createInterface } from 'node:readline'
import { version } from './state.mjs'
import { invoke } from './setup.mjs'

const descriptions = {
  setup: '安装或修复本机助手，打开十分钟面板认领窗口。',
  mirror: '从已授权源电脑建立本地文本镜像，等待首次拉取。二进制只在源电脑。',
  info: '获取当前镜像、源电脑 hostId、handRoot 和权限。派发 start_session 前先 hand_sync push。',
  status: '实时比对基线、镜像和源电脑，不写文件。开工先 hand_sync。',
  sync: '开工先同步，默认双向。跑测试或派发到源电脑前先以 direction=push 写回，可指定文件或目录 paths。',
  diff: '查看指定路径从基线到镜像、到源电脑的两段统一差异。',
  resolve: '处理文本冲突。保留 mirror、hand 或提供合并文本 content，含保留删除。',
  view: '读取源电脑上的图片。二进制只在源电脑，新增或替换使用 hand_exec。',
  exec: '在真实项目运行登录 shell。测试、构建、Git 一律用 hand_exec，不可用就报告，禁止回退镜像机。先 hand_sync push。断线用 hand_jobs、hand_wait 找回。',
  wait: '按 job 查询，续读传上次 next 的偏移。running 可继续等，more 表示还有日志。',
  cancel: '终止本镜像指定命令的进程组。',
  jobs: '列出本镜像近期命令及状态，用于断线找回。'
}
const fields = {
  setup: [], mirror: ['peer', 'handRoot', 'name'], info: [], status: [], sync: ['direction', 'paths'],
  diff: ['path'], resolve: ['path', 'keep', 'content'], view: ['path'],
  exec: ['command', 'cwd', 'timeoutMs', 'waitMs', 'job'], wait: ['job', 'waitMs', 'stdoutOffset', 'stderrOffset'],
  cancel: ['job'], jobs: []
}
const required = { mirror: ['handRoot'], diff: ['path'], resolve: ['path', 'keep'], view: ['path'],
  exec: ['command'], wait: ['job'], cancel: ['job'] }
const schema = {
  direction: { type: 'string', enum: ['pull', 'push', 'both'] },
  keep: { type: 'string', enum: ['mirror', 'hand', 'content'] },
  paths: { type: 'array', items: { type: 'string' }, minItems: 1, uniqueItems: true },
  command: { type: 'string', description: '源电脑 shell 命令。' },
  cwd: { type: 'string', description: 'Hand 项目根下相对目录，默认真实根。' },
  job: { type: 'string', description: '命令 ID。exec 默认生成，可指定当前毫秒时间戳-UUID 用于去重。' },
  waitMs: { type: 'integer', minimum: 0, maximum: 5000 },
  timeoutMs: { type: 'integer', minimum: 1, maximum: 1800000 },
  stdoutOffset: { type: 'integer', minimum: 0 },
  stderrOffset: { type: 'integer', minimum: 0 }
}
const tools = Object.entries(fields).map(([op, keys]) => ({
  name: 'hand_' + op, description: descriptions[op],
  inputSchema: {
    type: 'object', properties: Object.fromEntries(keys.map(k => [k, schema[k] ?? { type: 'string' }])),
    required: required[op] ?? [], additionalProperties: false
  }
}))
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

async function respond({ method, params }) {
  if (method === 'initialize') return {
    protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
    capabilities: { tools: {} }, serverInfo: { name: 'remote-hand', version }
  }
  if (method === 'ping') return {}
  if (method === 'tools/list') return { tools }
  if (method !== 'tools/call') throw { code: -32601, message: 'Method not found' }
  if (!tools.some(t => t.name === params?.name)) throw { code: -32602, message: 'Unknown tool' }
  try {
    const data = await invoke(params.name.slice(5), params.arguments ?? {})
    if (params.name === 'hand_view') return { content: [data] }
    return { content: [{ type: 'text', text: JSON.stringify(data) }] }
  } catch (e) {
    return { isError: true, content: [{ type: 'text', text: e instanceof SyntaxError ? 'invalid JSON' : e.message }] }
  }
}

async function handle(line) {
  let id = null
  try {
    const request = JSON.parse(line)
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string')
      throw { code: -32600, message: 'Invalid Request' }
    if (!Object.hasOwn(request, 'id')) return
    id = request.id
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result: await respond(request) }))
  } catch (e) {
    const error = e instanceof SyntaxError ? { code: -32700, message: 'Parse error' } : e
    console.log(JSON.stringify({ jsonrpc: '2.0', id, error }))
  }
}

for await (const line of createInterface({ input: process.stdin })) handle(line)
