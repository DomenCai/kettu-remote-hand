import { createHmac, createPublicKey, createPrivateKey, diffieHellman, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'
import { check, hash, object, port, publicPeer, size, validPort } from './state.mjs'
import { gitRoot } from './files.mjs'

const nonce = () => randomBytes(32).toString('hex')
const label = s => typeof s === 'string' && s.length > 0 && s.length <= 512 && !/[\x00-\x1f]/.test(s)
// remote.stream 中间层可以重排对象字段，握手只绑定 JSON 值。
const canonical = data => JSON.stringify(data, (_, value) => object(value)
  ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value)
const proof = (key, step, data) => createHmac('sha256', key).update(step + canonical(data)).digest('hex')

function verify(expected, actual) {
  check(typeof actual === 'string' && /^[a-f0-9]{64}$/.test(actual) &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(actual)), '握手证明无效')
}

function grant({ level, projects }) {
  if (level === 'full') return { level }
  check(level === 'projects' && Array.isArray(projects) && projects.length, '请选择信任档并填写项目')
  const seen = new Set()
  const list = projects.map(item => {
    check(typeof item?.exec === 'boolean', '请明确选择项目命令权限')
    const root = gitRoot(item.root)
    check(!seen.has(root), '项目重复')
    seen.add(root)
    return { root, exec: item.exec }
  })
  return { level, projects: list }
}

function derive(state, remote, m1, reply) {
  const pub = Buffer.from(remote.publicKey, 'base64')
  check(hash(pub).slice(0, 32) === remote.id && remote.id !== state.device.id &&
    label(remote.name) && label(remote.hostId) && validPort(remote.port) &&
    /^[a-f0-9]{64}$/.test(remote.nonce), '设备身份无效')
  try {
    const publicKey = createPublicKey({ key: pub, type: 'spki', format: 'der' })
    const secret = diffieHellman({ privateKey: createPrivateKey(state.privateKey), publicKey })
    return Buffer.from(hkdfSync('sha256', secret, hash(canonical([m1, reply])), 'remote-hand/v1', 32))
  } catch {
    check(false, '设备公钥无效')
  }
}

export function pairing(state) {
  const pending = new Map()
  const hello = hostId => ({ ...state.device, publicKey: state.publicKey, port, hostId, nonce: nonce() })
  function unique(hostId, id) {
    check(!state.peers.some(p => p.hostId === hostId || p.id === id), '设备已配对，请先撤销或忘记')
  }
  function add(hostId, { id, name, port }, key, granted, received) {
    unique(hostId, id)
    const peer = { id, hostId, name, port, pairedAt: Date.now(), granted, received,
      tunnelPort: null, check: null, key: key.toString('hex') }
    state.peers.push(peer)
    pending.delete(hostId)
    state.save()
    return publicPeer(peer)
  }
  function send(message) {
    check(size(message) <= 16384, '配对消息超过 16 KiB')
    return { message }
  }
  return function pair(req) {
    const { op, hostId, message } = req
    if (op === 'grant') {
      const p = state.peer(req.peer)
      p.granted = grant(req)
      state.save()
      return { peer: publicPeer(p) }
    }
    if (op === 'rename') {
      // 面板把对方在 Kettu 里的电脑名同步过来；新镜像按它建目录，已有镜像的目录不动。
      const p = state.peer(req.peer)
      check(label(req.name), '电脑名无效')
      p.name = req.name
      state.save()
      return { peer: publicPeer(p) }
    }
    if (op === 'revoke' || op === 'forget') {
      const p = state.peer(req.peer)
      state.peers = state.peers.filter(item => item !== p)
      for (const m of state.mirrors) if (m.peer === p.id) m.state = 'error'
      state.jobs = state.jobs.filter(j => !state.mirrors.some(m => m.id === j.mirror && m.peer === p.id))
      state.save()
      return {}
    }
    check(label(hostId), '主机 ID 无效')
    unique(hostId)
    const now = Date.now()
    for (const [id, item] of pending) if (item.m1.expires < now) pending.delete(id)
    if (op === 'pairStart') {
      const access = grant(req)
      const m1 = { ...hello(hostId), expires: now + 600000, grantHash: hash(canonical(access)) }
      check(size(access) + 256 <= 16384, '授权项目过多')
      pending.set(hostId, { m1, access })
      return send(m1)
    }
    check(object(message) && size(message) <= 16384, '配对消息无效')
    if (op === 'pairAccept') {
      const m1 = message
      check(Number.isSafeInteger(m1.expires) && m1.expires >= now && m1.expires <= now + 660000 &&
        typeof m1.publicKey === 'string', '配对已过期或消息无效')
      unique(hostId, m1.id)
      const reply = hello(hostId)
      const key = derive(state, m1, m1, reply)
      const m2 = { reply, proof: proof(key, 'M2', [m1, reply]) }
      pending.set(hostId, { m1, m2, key })
      return send(m2)
    }
    const session = pending.get(hostId)
    check(session, '配对不存在或已过期')
    const { m1, access, m2 } = session
    if (op === 'pairComplete') {
      const { reply } = message
      check(access && typeof reply?.publicKey === 'string' && Object.keys(message).length === 2)
      const key = derive(state, reply, m1, reply)
      verify(proof(key, 'M2', [m1, reply]), message.proof)
      const result = send({ access, proof: proof(key, 'M3', [m1, message, access]) })
      return { ...result, peer: add(hostId, reply, key, access, null) }
    }
    check(op === 'pairConfirm' && m2 && object(message.access) && Object.keys(message).length === 2)
    verify(proof(session.key, 'M3', [m1, m2, message.access]), message.proof)
    check(hash(canonical(message.access)) === m1.grantHash, '授权内容不一致')
    return { peer: add(hostId, m1, session.key, null, message.access) }
  }
}
