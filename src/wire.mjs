import { startCleanup, shutdown, busy } from './jobs.mjs'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { pairing } from './pairing.mjs'
import { authorize, config, home, socketPath } from './config.mjs'
import { panel, version } from './panel.mjs'
import { local, remote, resolveLocal } from './project.mjs'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { check, hash } from './files.mjs'

const host = '127.0.0.1'
const limit = 32 << 20

async function body(stream, max = limit) {
  const parts = []
  let size = 0
  for await (const part of stream) {
    size += part.length
    check(size <= max, 'message too large')
    parts.push(part)
  }
  return Buffer.concat(parts)
}

function post(target, data, timeout = 120000) {
  return new Promise((resolve, reject) => {
    const req = http.request({ ...target, method: 'POST', agent: false, signal: AbortSignal.timeout(timeout) }, res => {
      if (res.statusCode !== 200) {
        res.resume()
        reject(Error('peer rejected request, check pairing, project and clock'))
      } else body(res).then(resolve, reject)
    })
    req.on('error', e => reject(Error(e.name === 'AbortError' ? 'timeout, check status before retrying' :
      'connection failed (' + e.code + '), verify assistant and tunnel before retrying')))
    req.end(data)
  })
}

function seal(key, context, value) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(context))
  const json = JSON.stringify(value)
  check(Buffer.byteLength(json) < limit - 128, 'message too large, split paths')
  const data = cipher.update(json)
  return Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()])
}

function open(key, context, bytes) {
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  decipher.setAAD(Buffer.from(context))
  decipher.setAuthTag(bytes.subarray(-16))
  const value = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()])
  return JSON.parse(value.toString())
}

async function answer(fn, msg) {
  try {
    const value = await fn(msg)
    check(Buffer.byteLength(JSON.stringify(value)) < limit - 256, 'result too large, split paths')
    return { value }
  } catch (e) {
    // Git 错误可能含有用户目录和命令行，避免原样转发。
    return { error: e instanceof SyntaxError ? 'invalid JSON' : e.code ? 'operation failed: ' + e.code :
      e.status ? 'git failed' : e.message }
  }
}

function result(response) {
  if (response.error) throw Error(response.error)
  return response.value
}

function server(handle) {
  const service = http.createServer(async (req, res) => {
    try {
      check(req.method === 'POST' && req.url === '/')
      res.end(await handle(await body(req)))
    } catch {
      res.writeHead(403).end()
    }
  })
  service.requestTimeout = 120000
  return service
}

// 隧道端口可以被其他进程占用。请求和响应都要认证，响应还绑定本次请求。
export function listen(config) {
  if (config.role === 'hand') startCleanup(home)
  const seen = new Map()
  const started = Date.now()
  const routing = new Map(config.projects.map(c => [hash(c.key), c]))
  const context = (c, role) => version + '/' + c.project + '/' + role
  const reply = (id, bytes) => id + '/' + bytes.subarray(0, 12).toString('hex')
  async function peer(c, msg) {
    const id = context(c, c.role === 'hand' ? 'brain' : 'hand')
    const data = seal(c.key, id, { time: Date.now(), msg })
    const timeout = { probe: 20000, join: 20000, reverse: 8000, confirm: 8000 }[msg.op]
    const response = await post({ host, port: config.peerPort }, Buffer.concat([Buffer.from(hash(c.key), 'hex'), data]), timeout)
    return result(open(c.key, reply(id, data), response))
  }
  const pairs = pairing(config, routing, peer)
  const tunnel = server(async bytes => {
    const c = routing.get(bytes.subarray(0, 32).toString('hex'))
    check(c)
    const data = bytes.subarray(32)
    const incoming = context(c, c.role)
    const { time, msg } = open(c.key, incoming, data)
    const now = Date.now()
    const id = reply(incoming, data)
    check(Number.isSafeInteger(time) && time >= started && Math.abs(now - time) <= 60000 && !seen.has(id))
    for (const [nonce, expires] of seen) if (expires < now) seen.delete(nonce)
    seen.set(id, time + 60000)
    return seal(c.key, id, await answer(request => pairs.receive(c, request, () => remote(c, m => peer(c, m), request)), msg))
  })
  const instance = randomBytes(16).toString('hex')
  const control = server(async data => JSON.stringify(await answer(msg => {
    check(msg.version === version && msg.fingerprint === config.fingerprint, 'assistant or config changed, restart manually')
    if (msg.op === 'hello') return instance
    check(msg.instance === instance, 'assistant changed, check status')
    if (msg.op === 'setupInfo') return { pairing: true, untrust: true, pid: process.pid, busy: config.projects.some(busy) }
    if (msg.op === 'authorize') return authorize(config, msg.args)
    return local(config, peer, msg)
  }, JSON.parse(data))))
  const services = [control, tunnel]
  function ready() {
    control.listen(socketPath, () => console.log('ready ' + config.role + ' ' + config.port))
  }
  tunnel.listen(config.port, host, () => {
    if (!config.apiPort) return ready()
    const api = panel(config, peer, body, answer, pairs)
    services.push(api)
    api.listen(config.apiPort, host, ready)
  })
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    shutdown()
    for (const service of services) service.close()
  })
}

// 只等待启动就绪，业务请求始终只发一次。残留 socket 和锁交给用户核实。
export async function wake() {
  const lock = path.join(home, 'starting')
  let owner = false
  try {
    try {
      fs.mkdirSync(lock, { mode: 0o700 })
      owner = true
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
    let child
    if (owner && !fs.existsSync(socketPath) && !fs.existsSync(path.join(home, 'serving'))) {
      child = spawn(process.execPath, [fileURLToPath(new URL('./cli.mjs', import.meta.url)), 'serve'], {
        cwd: home, stdio: 'ignore', detached: true
      })
      child.unref()
    }
    for (let i = 0; i < 200; i++) {
      if (fs.existsSync(socketPath)) return
      check(child?.exitCode == null, 'assistant startup failed, check manual serve')
      await delay(50)
    }
    throw Error('assistant not ready, check local locks and manual serve')
  } finally {
    if (owner) fs.rmdirSync(lock)
  }
}

export async function control(c, op, args) {
  const call = async msg => result(JSON.parse(await post({ socketPath },
    JSON.stringify({ version, fingerprint: c.fingerprint, ...msg }), 5000)))
  const instance = await call({ op: 'hello' })
  return op === 'hello' ? instance : call({ instance, op, args })
}

export async function invoke(op, args) {
  const c = config()
  const { autoStart, fingerprint } = c
  if (op === 'exec' && args && typeof args === 'object' && !Array.isArray(args) && !Object.hasOwn(args, 'job'))
    args = { ...args, job: Date.now() + '-' + randomUUID() }
  const request = { version, fingerprint, op, args, cwd: process.cwd() }
  if (!fs.existsSync(socketPath)) {
    check(autoStart, 'start local assistant with serve or enable auto')
    resolveLocal(c, request)
    await wake()
  }
  check(fs.lstatSync(socketPath).isSocket(), 'invalid control socket')
  // 先用无副作用的握手识别旧版、错误配置及实例切换。
  const hello = await post({ socketPath }, JSON.stringify({ op: 'hello', version, fingerprint }))
  const instance = result(JSON.parse(hello.toString()))
  check(typeof instance === 'string', 'incompatible assistant, check manual serve')
  try {
    const bytes = await post({ socketPath }, JSON.stringify({ ...request, instance }))
    return result(JSON.parse(bytes.toString()))
  } catch (e) {
    if (op === 'exec' && typeof args?.job === 'string' && args.job.length === 50)
      throw Error(e.message + ' (job ' + args.job + ', check hand_wait before retrying)')
    throw e
  }
}
