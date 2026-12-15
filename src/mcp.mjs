import { createInterface } from 'node:readline'
import { fields } from './project.mjs'
import { version } from './panel.mjs'
import { invoke } from './wire.mjs'

const descriptions = {
  prepare: '准备镜像，默认每次新建 isolated，persistent 复用常驻目录。',
  refresh: '常驻任务按需拉取安全的 Hand 变化，保留冲突。',
  status: '按任务基线检查两端差异与冲突。',
  diff: '显示指定文件或全部文件从基线到镜像的文本补丁。',
  apply: '按明确授权的相对路径批量写回 Hand，先 diff 确认内容。',
  run: '在 Hand 项目根运行一个预设命令。禁止自动重试。'
}
const schema = {
  mode: { type: 'string', enum: ['isolated', 'persistent'] },
  review: { type: 'string', description: '沿用同一路径 diff 的 review，内容变化则停止。' },
  task: { type: 'string', description: 'Hand 根目录必传 prepare 返回的 task。Brain 任务目录禁止传入。' },
  paths: { type: 'array', items: { type: 'string' }, minItems: 1, uniqueItems: true },
  command: { type: 'string', description: 'Hand 预设命令名，不接受参数。' }
}
const tools = Object.entries(fields).map(([op, keys]) => ({
  name: 'hand_' + op, description: descriptions[op],
  inputSchema: {
    type: 'object', properties: Object.fromEntries(keys.map(k => [k, schema[k]])),
    required: op === 'apply' ? ['paths'] : op === 'run' ? ['command'] : [], additionalProperties: false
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

for await (const line of createInterface({ input: process.stdin })) {
  let id = null
  try {
    const request = JSON.parse(line)
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string')
      throw { code: -32600, message: 'Invalid Request' }
    if (!Object.hasOwn(request, 'id')) continue
    id = request.id
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result: await respond(request) }))
  } catch (e) {
    const error = e instanceof SyntaxError ? { code: -32700, message: 'Parse error' } : e
    console.log(JSON.stringify({ jsonrpc: '2.0', id, error }))
  }
}
