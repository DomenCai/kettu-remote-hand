import http from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { check, failure, hash, object, overview, validPort, version } from './state.mjs'
import { answer, body, remote } from './wire.mjs'
import { pairing } from './pairing.mjs'
import { gitRoot } from './files.mjs'
import { upgrade } from './setup.mjs'

const tokenPattern = /^[a-f0-9]{64}$/

export function panel(state, mirrors) {
  const pair = pairing(state)

  async function call(msg) {
    check(object(msg))
    const { op } = msg
    if (op === 'claim') {
      check(typeof msg.token === 'string' && tokenPattern.test(msg.token), '令牌格式无效')
      // 窗口内认领替换旧令牌，认领一次即关闭窗口。
      check(Date.now() < state.claimUntil, '认领窗口已关闭', 'forbidden')
      state.tokenHash = hash(msg.token)
      state.claimUntil = 0
      state.save()
      return { device: state.device }
    }
    if (op === 'overview') return { ...overview(state), jobs: await mirrors.running() }
    if (['pairStart', 'pairAccept', 'pairComplete', 'pairConfirm', 'grant', 'rename', 'revoke', 'forget'].includes(op))
      return pair(msg)
    if (op === 'tunnel') {
      const peer = state.peer(msg.peer)
      check(msg.localPort === null || validPort(msg.localPort), '端口无效')
      peer.tunnelPort = msg.localPort
      state.save()
      return {}
    }
    if (op === 'upgrade') {
      check(typeof msg.version === 'string' && /^\d+\.\d+\.\d+$/.test(msg.version), '版本号无效')
      return msg.version === version ? { started: false } : upgrade(msg.version)
    }
    if (op === 'knownProjects') {
      // 面板上报本机在 Kettu 里用过的项目目录；只留 Git 工作树根，去掉本机的镜像目录。
      check(Array.isArray(msg.roots) && msg.roots.length <= 200, '项目列表无效')
      const known = new Set()
      for (const item of msg.roots) {
        try {
          const root = gitRoot(item)
          if (!state.mirrors.some(m => m.root === root)) known.add(root)
        } catch {}
      }
      state.known = [...known]
      state.save()
      return { known: state.known }
    }
    if (op === 'check' || op === 'peerProjects') {
      const peer = state.peer(msg.peer)
      try {
        const access = await remote(peer, { op: 'check' }, 15000)
        peer.received = access
        peer.check = { ok: true, at: Date.now(), error: null }
        state.save()
        if (op === 'peerProjects') return { projects: [], ...access }
        return { ...peer.check, ...access }
      } catch (e) {
        peer.check = { ok: false, at: Date.now(), error: failure(e).error }
        state.save()
        if (op === 'peerProjects') throw e
        return { ...peer.check, level: null }
      }
    }
    check(['mirrorCreate', 'mirrorRemove', 'mirror', 'syncLog', 'fileDiff', 'sessionChanges', 'sessionDiff', 'pushPatches', 'sync', 'syncPath', 'autoSync', 'jobs', 'job', 'cancel'].includes(op), '未知操作')
    return mirrors.panel(msg)
  }

  return http.createServer({ requestTimeout: 20000 }, async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    const deny = () => res.writeHead(403).end('{"error":"denied"}')
    const auth = req.headers.authorization
    if (req.method !== 'POST' || req.url !== '/v1' || req.headers.origin !== undefined ||
      !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return deny()
    const authorized = () => state.tokenHash && /^Bearer [a-f0-9]{64}$/.test(auth) &&
      timingSafeEqual(Buffer.from(hash(auth.slice(7))), Buffer.from(state.tokenHash))
    if (auth !== undefined && !authorized()) return deny()
    const timer = setTimeout(() => {
      res.end('{"error":"请求超时，请检查助手状态","code":"busy"}')
      req.socket.end()
    }, 19500)
    try {
      const msg = JSON.parse(await body(req, 64 << 10))
      if (res.writableEnded) return
      if (msg?.op === 'claim') {
        if (auth !== undefined) return deny()
      } else if (!authorized()) return deny()
      const output = JSON.stringify(await answer(() => call(msg)))
      if (!res.writableEnded) res.end(Buffer.byteLength(output) <= 256 << 10 ? output :
        '{"error":"结果超过 256 KiB，请缩小范围","code":"invalid"}')
    } catch (e) {
      if (!res.writableEnded) {
        if (!auth) return deny()
        res.end(JSON.stringify(failure(e)))
      }
    } finally {
      clearTimeout(timer)
    }
  })
}
