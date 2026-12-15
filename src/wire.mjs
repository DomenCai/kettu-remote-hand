import http from 'node:http'
import path from 'node:path'
import os from 'node:os'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { check } from './files.mjs'

export const home = process.env.REMOTE_HAND_HOME || path.join(os.homedir(), '.kettu-remote-hand')
export const socketPath = path.join(home, 'control.sock')
const host = '127.0.0.1'
const limit = 32 << 20

async function body(stream) {
  const parts = []
  let size = 0
  for await (const part of stream) {
    size += part.length
    check(size <= limit, 'message too large')
    parts.push(part)
  }
  return Buffer.concat(parts)
}

function post(target, data) {
  return new Promise((resolve, reject) => {
    const req = http.request({ ...target, method: 'POST', agent: false, signal: AbortSignal.timeout(45000) }, res => {
      if (res.statusCode !== 200) {
        res.resume()
        reject(Error('peer rejected request, check pairing, project and clock'))
      } else body(res).then(resolve, reject)
    })
    req.on('error', reject)
    req.end(data)
  })
}

function seal(key, context, value) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(context))
  const data = cipher.update(JSON.stringify(value))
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
    return { value: await fn(msg) }
  } catch (e) {
    // Git 错误可能含有用户目录和命令行，避免原样转发。
    return { error: e.code ? 'operation failed: ' + e.code : e.status ? 'git failed' : e.message }
  }
}

function result(response) {
  if (response.error) throw Error(response.error)
  return response.value
}

export async function invoke(op, args) {
  const data = JSON.stringify({ op, args, cwd: process.cwd() })
  const bytes = await post({ socketPath }, data)
  return result(JSON.parse(bytes.toString()))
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
  service.requestTimeout = 45000
  return service
}

// 隧道端口可以被其他进程占用。请求和响应都要认证，响应还绑定本次请求。
export function transport(c, key) {
  const incoming = c.project + '/' + c.role
  const outgoing = c.project + (c.role === 'hand' ? '/brain' : '/hand')
  const seen = new Map()
  const started = Date.now()
  const window = 60000
  function replyId(id, bytes) {
    return id + '/' + bytes.subarray(0, 12).toString('hex')
  }
  return {
    async peer(msg) {
      const data = seal(key, outgoing, { time: Date.now(), msg })
      const response = await post({ host, port: c.peerPort }, data)
      return result(open(key, replyId(outgoing, data), response))
    },
    listen(local, remote) {
      const control = server(async data => JSON.stringify(await answer(local, JSON.parse(data))))
      const tunnel = server(async data => {
        const { time, msg } = open(key, incoming, data)
        const now = Date.now()
        const id = replyId(incoming, data)
        check(Number.isSafeInteger(time) && time >= started && Math.abs(now - time) <= window && !seen.has(id))
        for (const [nonce, expires] of seen) if (expires < now) seen.delete(nonce)
        seen.set(id, time + window)
        return seal(key, id, await answer(remote, msg))
      })
      tunnel.listen(c.port, host, () => {
        control.listen(socketPath, () => console.log('ready ' + c.role + ' ' + c.port))
      })
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
        control.close()
        tunnel.close()
      })
    }
  }
}
