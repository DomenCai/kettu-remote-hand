import http from 'node:http'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { check, failure, hash, socketPath } from './state.mjs'

export const host = '127.0.0.1'
const limit = 40 << 20

export async function body(stream, max = limit) {
  const parts = []
  let size = 0
  for await (const part of stream.iterator({ destroyOnReturn: false })) {
    size += part.length
    check(size <= max, '请求过大')
    parts.push(part)
  }
  return Buffer.concat(parts)
}

export async function answer(fn) {
  try {
    return { value: await fn() }
  } catch (e) {
    return failure(e)
  }
}

function result(response) {
  check(!response.error, response.error, response.code)
  return response.value
}

function post(target, data, timeout) {
  return new Promise((resolve, reject) => {
    const req = http.request({ ...target, method: 'POST', agent: false, signal: AbortSignal.timeout(timeout) }, res => {
      body(res).then(bytes => resolve({ status: res.statusCode, bytes }), reject)
    })
    req.on('error', reject)
    req.end(data)
  })
}

function seal(key, context, value) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(context))
  const json = JSON.stringify(value)
  check(Buffer.byteLength(json) < limit - 128, '数据过大，请分批同步')
  return Buffer.concat([iv, cipher.update(json), cipher.final(), cipher.getAuthTag()])
}

function open(key, context, bytes) {
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  decipher.setAAD(Buffer.from(context))
  decipher.setAuthTag(bytes.subarray(-16))
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]))
}

const context = id => 'remote-hand/1/' + id
const reply = (id, data) => context(id) + '/' + data.subarray(0, 12).toString('hex')

export async function remote(peer, msg, timeout = 120000) {
  check(peer.tunnelPort, '尚未登记隧道', 'offline')
  const key = Buffer.from(peer.key, 'hex')
  const id = hash(key)
  const data = seal(key, context(id), { time: Date.now(), msg })
  const packet = Buffer.concat([Buffer.from(id, 'hex'), data])
  let response
  try {
    const { status, bytes } = await post({ host, port: peer.tunnelPort }, packet, timeout)
    check(status !== 410, '对端已撤销配对', 'revoked')
    response = open(key, reply(id, data), bytes)
  } catch (e) {
    if (e.business) throw e
    check(false, '隧道不通或对端认证失败，请检查助手和时钟', 'offline')
  }
  return result(response)
}

function server(handle) {
  return http.createServer(async (req, res) => {
    try {
      check(req.method === 'POST' && req.url === '/' && req.headers.origin === undefined)
      res.end(await handle(await body(req)))
    } catch (e) {
      res.writeHead(e.business === 'revoked' ? 410 : 403).end()
    }
  })
}

export function tunnel(state, handle) {
  const seen = new Map()
  const started = Date.now()
  return server(async bytes => {
    const id = bytes.subarray(0, 32).toString('hex')
    const peer = state.peers.find(p => hash(Buffer.from(p.key, 'hex')) === id)
    check(peer, '配对不存在', 'revoked')
    const key = Buffer.from(peer.key, 'hex')
    const data = bytes.subarray(32)
    const { time, msg } = open(key, context(id), data)
    const now = Date.now()
    const nonce = reply(id, data)
    check(Number.isSafeInteger(time) && time >= started && Math.abs(now - time) <= 60000 && !seen.has(nonce))
    for (const [id, expires] of seen) if (expires < now) seen.delete(id)
    seen.set(nonce, time + 60000)
    return seal(key, nonce, await answer(() => handle(peer, msg, state)))
  })
}

export const controlServer = handle => server(bytes => answer(() => handle(JSON.parse(bytes))).then(JSON.stringify))

export async function control(op, args = {}) {
  const data = JSON.stringify({ op, args, cwd: process.cwd() })
  let response
  try {
    const { bytes } = await post({ socketPath }, data, op === 'hello' ? 1000 : 600000)
    response = JSON.parse(bytes)
  } catch {
    check(false, '本机助手无响应，请运行 hand_setup', 'offline')
  }
  return result(response)
}
