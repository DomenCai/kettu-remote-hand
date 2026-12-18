import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'

export const version = '0.5.9'
export const home = path.resolve(process.env.REMOTE_HAND_HOME || path.join(os.homedir(), '.remote-hand'))
export const socketPath = path.join(home, 'control.sock')
export const port = Number(process.env.REMOTE_HAND_PORT || 43811)
export const panelPort = Number(process.env.REMOTE_HAND_PANEL_PORT || 43813)
export const validPort = p => Number.isInteger(p) && p > 0 && p < 65536
export const hash = data => createHash('sha256').update(data).digest('hex')
export const size = value => Buffer.byteLength(JSON.stringify(value))
export const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
export const inside = (root, file) => file === root || file.startsWith(root + path.sep)

export function check(ok, message = '参数无效', code = 'invalid') {
  if (!ok) throw Object.assign(Error(message), { business: code })
}

export function failure(e) {
  if (e.business) return { error: e.message, code: e.business }
  if (e instanceof SyntaxError) return { error: 'JSON 格式错误', code: 'invalid' }
  console.error(e)
  return { error: '助手操作失败，请检查日志（' + (e.code || 'internal') + '）', code: 'internal' }
}

export function prepareHome() {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  check(fs.lstatSync(home).isDirectory() && fs.statSync(home).uid === process.getuid(), '状态目录不安全')
  fs.chmodSync(home, 0o700)
}

export function saveJSON(target, data) {
  const temp = target + '.' + randomUUID()
  fs.writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
  fs.renameSync(temp, target)
}

export const loadJSON = file => JSON.parse(fs.readFileSync(file, 'utf8'))

export function loadState() {
  const file = path.join(home, 'state.json')
  let state
  if (fs.existsSync(file)) state = loadJSON(file)
  else {
    const keys = generateKeyPairSync('x25519')
    const pub = keys.publicKey.export({ format: 'der', type: 'spki' })
    state = {
      device: { id: hash(pub).slice(0, 32), name: os.hostname() },
      publicKey: pub.toString('base64'),
      privateKey: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }),
      peers: [], mirrors: [], jobs: [], claimUntil: 0, tokenHash: null
    }
  }
  state.save = () => saveJSON(file, state)
  state.peer = id => {
    const peer = state.peers.find(p => p.id === id)
    check(peer, '找不到已配对设备', 'unknown_peer')
    return peer
  }
  state.save()
  return state
}

export function publicPeer({ key, ...peer }) {
  return peer
}

// missing：镜像文件夹已被删掉或移走，面板提示移除这条镜像。
export const publicMirror = m => fs.existsSync(m.root) ? m : { ...m, missing: true }

export function overview({ device, peers, mirrors, jobs }) {
  return { version, device, peers: peers.map(publicPeer), mirrors: mirrors.map(publicMirror), jobs }
}
