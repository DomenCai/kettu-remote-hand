import { createInterface } from 'node:readline'
import { fields } from './project.mjs'
import { version } from './panel.mjs'
import { invoke } from './wire.mjs'

const descriptions = {
  prepare: '准备镜像，默认每次新建 isolated，persistent 复用常驻目录。',
  refresh: '常驻任务按需拉取安全的 Hand 变化，保留冲突。',
  status: '镜像编辑前先按基线检查两端差异与冲突，仅按授权审阅写回。测试、构建和 Git 用 hand_exec 在源电脑执行，不在镜像机运行。',
  diff: '显示指定文件或全部文件从基线到镜像的文本补丁。',
  apply: '按明确授权的相对路径批量写回 Hand，先 diff 确认内容。',
  run: '在 Hand 项目根运行一个预设命令。禁止自动重试。',
  exec: '在已开启信任且内容一致的 Hand 项目运行登录 shell。测试、构建和 Git 在源电脑执行，不可用时报告，禁止回退镜像机。返回 job 和首段日志。断线查 jobs/wait，禁止重放。',
  wait: '按 job 查询，续读传上次 next 的两个偏移量。running 可继续等，more 表示还有日志。',
  cancel: '终止本镜像任务的指定命令进程组。',
  jobs: '列出本镜像任务近期 job、启动时间和状态，用于断线找回。'
}
const schema = {
  mode: { type: 'string', enum: ['isolated', 'persistent'] },
  review: { type: 'string', description: '沿用同一路径 diff 的 review，内容变化则停止。' },
  task: { type: 'string', description: 'Hand 根目录必传 prepare 返回的 task。Brain 任务目录禁止传入。' },
  paths: { type: 'array', items: { type: 'string' }, minItems: 1, uniqueItems: true },
  command: { type: 'string', description: 'exec 传 shell 命令，run 仅传预设名。' },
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
    type: 'object', properties: Object.fromEntries(keys.map(k => [k, schema[k]])),
    required: op === 'apply' ? ['paths'] : ['run', 'exec'].includes(op) ? ['command'] :
      ['wait', 'cancel'].includes(op) ? ['job'] : [], additionalProperties: false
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
