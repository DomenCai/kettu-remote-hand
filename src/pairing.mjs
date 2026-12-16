import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createECDH, hkdfSync, randomBytes } from 'node:crypto'
import { file, home, readConfig, secret, validate } from './config.mjs'
import { check, hash, revision } from './files.mjs'
import { initialize, saveJSON } from './state.mjs'

const capabilities = role => ['probe', 'trustedExec', 'exec', 'jobs',
  ...(role === 'hand' ? ['invite', 'cancelInvite'] : ['join', 'recover'])]
const random = () => randomBytes(32).toString('base64url')
const exists = name => fs.lstatSync(name, { throwIfNoEntry: false })
const invalid = 'invalid, expired or consumed invitation'
const pendingFile = id => path.join(home, 'joining-' + id)
function pending(config) {
  return fs.readdirSync(home).filter(name => /^joining-[a-f0-9]{64}$/.test(name)).flatMap(name => {
    const id = name.slice(8)
    const { project, root, createdAt } = JSON.parse(secret(pendingFile(id)))
    return config.projects.some(p => p.project === project) ? [] : [{ id, project, root, createdAt }]
  }).sort((a, b) => b.createdAt - a.createdAt)
}
const route = (project, role, key) => ({ project, role, key })
const temporary = (project, role, ticket) => route(project, role, Buffer.from(hash('invite/' + ticket), 'hex'))

function exchange() {
  const dh = createECDH('prime256v1')
  const pub = dh.generateKeys('base64url', 'compressed')
  return { pub, derive(other, salt) {
    check(typeof other === 'string' && /^[\w-]{44}$/.test(other), invalid)
    return Buffer.from(hkdfSync('sha256', dh.computeSecret(Buffer.from(other, 'base64url')), salt, 'remote-hand/project', 32))
  } }
}

function candidate(config, entry) {
  const data = readConfig()
  check(validate(data).fingerprint === config.fingerprint, 'configuration changed, restart assistant')
  data.projects.push(entry)
  const c = validate(data, true).projects.at(-1)
  check(!exists(c.keyFile), 'project key already exists')
  if (c.role === 'hand') revision(c.root)
  else {
    let parent = c.root
    while (!exists(parent)) parent = path.dirname(parent)
    fs.accessSync(parent, fs.constants.W_OK | fs.constants.X_OK)
    for (const dir of [c.root, c.tasks, path.join(home, 'objects-' + c.project)]) {
      if (!exists(dir)) continue
      check(!fs.readdirSync(dir).length, 'use an empty mirror and task directory')
    }
  }
  return { data, c }
}

export function pairing(config, routing, peer) {
  const { role } = config
  const invites = new Map()
  const probes = new Map()
  let joining = false

  function commit(entry, key) {
    const { data, c } = candidate(config, { ...entry, paired: true })
    initialize(c)
    fs.writeFileSync(c.keyFile, key, { mode: 0o600, flag: 'wx' })
    try {
      const next = validate(data)
      saveJSON(file, data)
      config.fingerprint = next.fingerprint
    } catch (e) {
      fs.unlinkSync(c.keyFile)
      throw e
    }
    c.key = key
    config.projects.push(c)
    routing.set(hash(key), c)
  }

  function revoke(project) {
    const item = invites.get(project)
    check(item, invalid)
    clearTimeout(item.timer)
    routing.delete(hash(item.key))
    invites.delete(project)
  }

  function invite({ root, project = '', trustedExec = false }) {
    check(role === 'hand' && typeof root === 'string' && typeof trustedExec === 'boolean', 'Hand only, invalid arguments')
    if (root.startsWith('~/')) root = path.resolve(os.homedir(), root.slice(2))
    if (project === '') project = path.basename(root).replace(/[^\w-]/g, '-').slice(0, 64)
    const entry = { root, project, trustedExec }
    candidate(config, entry)
    check(invites.size < 32 && ![...invites.values()].some(i =>
      i.root === root || i.root.startsWith(root + '/') || root.startsWith(i.root + '/') ||
      i.project.toLowerCase() === project.toLowerCase()), 'invitation already pending, cancel first')
    if (trustedExec) {
      check(config.approval?.root === root && config.approval.trustedExec && config.approval.until > Date.now(),
        '请先在 Hand 本机执行 node src/cli.mjs setup hand --approve-root 加项目绝对路径，或取消命令授权')
    }
    const dh = exchange()
    const expiresAt = Date.now() + 300000
    const ticket = ['RH1', project, expiresAt, dh.pub, random()].join('.')
    const item = { ...temporary(project, role, ticket), root, trustedExec, expiresAt }
    item.timer = setTimeout(() => revoke(project), 300000).unref()
    item.receive = async msg => {
      check(msg.op === 'join' && Date.now() < expiresAt && !item.busy, invalid)
      item.busy = true
      try {
        const key = dh.derive(msg.pub, item.key)
        const challenge = random()
        const proof = await peer(route(project, role, key), { op: 'confirm', challenge })
        check(proof === challenge && invites.get(project) === item && Date.now() < expiresAt, invalid)
        commit(entry, key)
        revoke(project)
        if (config.approval?.root === root) delete config.approval
        return { project }
      } finally { item.busy = false }
    }
    invites.set(project, item)
    routing.set(hash(item.key), item)
    return { project, invite: ticket, expiresAt }
  }

  async function probe(c) {
    const nonce = random()
    probes.set(nonce, c)
    try {
      const reply = await peer(c, { op: 'probe', nonce })
      check(probes.get(nonce) === true && reply.project === c.project, 'reverse tunnel failed')
      return { project: c.project, ok: true, roundTrip: true, peerCapabilities: reply.capabilities,
        trustedExec: (role === 'hand' ? c.trustedExec : reply.trustedExec) === true }
    } finally { probes.delete(nonce) }
  }

  async function receive(c, msg, dispatch) {
    if (msg.op === 'reverse') {
      check(probes.get(msg.nonce) === c, 'unknown probe')
      probes.set(msg.nonce, true)
      return true
    }
    if (c.receive) return c.receive(msg)
    if (msg.op !== 'probe') return dispatch()
    try {
      check(await peer(c, { op: 'reverse', nonce: msg.nonce }))
    } catch (e) { throw Error('reverse tunnel failed: ' + e.message) }
    return { project: c.project, capabilities: capabilities(role), trustedExec: c.trustedExec }
  }

  // 仅在反向认证成功后持久化恢复凭据。响应丢失时只探测已提交的密钥，不重放 join。
  async function join({ invite, root = '', op, project: requested, id }) {
    check(role === 'brain' && !joining, 'Brain only or join in progress')
    check(typeof root === 'string', 'invalid mirror path')
    if (root.startsWith('~/')) root = path.resolve(os.homedir(), root.slice(2))
    let c, journal
    joining = true
    try {
      if (op === 'recover') {
        check(typeof requested === 'string' && /^[\w-]{1,64}$/.test(requested), invalid)
        const matches = pending(config).filter(p => p.project === requested && (!id || p.id === id))
        check(matches.length === 1, 'select a pending pairing by id')
        journal = pendingFile(matches[0].id)
        const { project, root: original, key } = JSON.parse(secret(journal))
        check(project === requested && /^[a-f0-9]{64}$/.test(key), invalid)
        const entry = { project, root: root || original }
        candidate(config, entry)
        c = route(project, role, Buffer.from(key, 'hex'))
        check(!routing.has(hash(c.key)), invalid)
        c.receive = () => { throw Error('recovery pending') }
        routing.set(hash(c.key), c)
        await probe(c)
        commit(entry, c.key)
        fs.unlinkSync(journal)
        return entry
      }
      check(typeof invite === 'string' && /^RH1\.[\w-]{1,64}\.\d{13}\.[\w-]{44}\.[\w-]{43}$/.test(invite), invalid)
      const [, project, until, pub] = invite.split('.')
      check(Date.now() < Number(until), invalid)
      if (!root) root = path.join(os.homedir(), 'Mirrors', project, 'main')
      const entry = { project, root }
      candidate(config, entry)
      journal = pendingFile(hash(invite))
      check(!exists(journal), 'pairing incomplete, recover first')
      const ticket = temporary(project, role, invite)
      const dh = exchange()
      c = route(project, role, dh.derive(pub, ticket.key))
      c.receive = msg => {
        check(msg.op === 'confirm' && Date.now() < Number(until) && !exists(journal), invalid)
        candidate(config, entry)
        fs.writeFileSync(journal, JSON.stringify({ ...entry, createdAt: Date.now(), key: c.key.toString('hex') }), { flag: 'wx', mode: 0o600 })
        return msg.challenge
      }
      routing.set(hash(c.key), c)
      const reply = await peer(ticket, { op: 'join', pub: dh.pub }).catch(e => {
        if (exists(journal)) throw Error('pairing incomplete, recover first: ' + e.message)
        throw e
      })
      check(reply.project === project && exists(journal), invalid)
      commit(entry, c.key)
      fs.unlinkSync(journal)
      return entry
    } finally {
      if (c && routing.get(hash(c.key)) === c) routing.delete(hash(c.key))
      joining = false
    }
  }

  function summary() {
    if (role === 'brain') return { capabilities: capabilities(role), pendingJoins: pending(config) }
    const approval = config.approval
    const pendingInvites = [...invites.values()].filter(i => i.expiresAt > Date.now())
      .map(({ project, root, trustedExec, expiresAt }) => ({ project, root, trustedExec, expiresAt }))
    return { capabilities: capabilities(role), pendingInvites, ...(approval?.until > Date.now() && {
      approvedRoot: approval.root, approvalExpiresAt: approval.until, approvedExec: approval.trustedExec
    }) }
  }
  return { receive, summary, async call(msg) {
    const allowed = { invite: ['root', 'project', 'trustedExec'], join: ['invite', 'root'],
      cancelInvite: ['project'], probe: ['project'], recover: ['project', 'id', 'root'] }
    check(Object.keys(msg).every(k => k === 'op' || allowed[msg.op].includes(k)), 'invalid arguments')
    if (msg.op === 'invite') return invite(msg)
    if (msg.op === 'cancelInvite') {
      revoke(msg.project)
      return { project: msg.project }
    }
    if (msg.op === 'probe') {
      const c = config.projects.find(p => p.project === msg.project)
      check(c, 'unknown project')
      return probe(c)
    }
    return join(msg)
  } }
}
