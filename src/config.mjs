import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomBytes } from 'node:crypto'
import { check, hash, revision } from './files.mjs'
import { busy } from './jobs.mjs'
import { saveJSON } from './state.mjs'

export const home = process.env.REMOTE_HAND_HOME || path.join(os.homedir(), '.kettu-remote-hand')
export const socketPath = path.join(home, 'control.sock')
export const file = path.join(home, 'config.json')
export const tokenFile = path.join(home, 'api.token')
const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
const validPort = n => Number.isInteger(n) && n > 0 && n <= 65535
const inside = (a, b) => a === b || b.startsWith(a + '/')

export function privateHome(create = false) {
  check(path.isAbsolute(home) && Buffer.byteLength(socketPath) < 104, 'use a short absolute state path')
  if (create) fs.mkdirSync(home, { mode: 0o700, recursive: true })
  const st = fs.lstatSync(home)
  check(st.isDirectory() && !(st.mode & 0o077) && st.uid === process.getuid(), 'use a private 0700 state directory')
  const real = fs.realpathSync(home)
  for (let dir = real; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    check(!fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false }), 'keep credentials outside Git worktrees')
  }
  return real
}

export function secret(name) {
  const st = fs.lstatSync(name)
  check(st.isFile() && st.nlink === 1 && st.uid === process.getuid() && !(st.mode & 0o077), 'use a private 0600 key')
  return fs.readFileSync(name)
}

export function readConfig() {
  privateHome()
  check(fs.lstatSync(file).isFile(), 'invalid config')
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!data.projects) {
    const { project, root, controller, commands, ...settings } = data
    return { ...settings, projects: [{ project, root, controller, commands, legacy: true }] }
  }
  return data
}

export function validate(raw, creating = false) {
  const { role, port, peerPort, projects, apiPort, autoStart } = raw
  check(['brain', 'hand'].includes(role) && [port, peerPort].every(validPort) && port !== peerPort &&
    (apiPort === undefined || (validPort(apiPort) && ![port, peerPort].includes(apiPort))) &&
    (autoStart === undefined || typeof autoStart === 'boolean') && Array.isArray(projects), 'invalid config')
  const rootHome = privateHome()
  const names = new Set(), dirs = [rootHome], keys = new Set()
  function register(dir, legacyRoot) {
    check(typeof dir === 'string' && path.isAbsolute(dir) && dir !== '/' && path.resolve(dir) === dir &&
      !/[\x00-\x1f\x7f]/.test(dir), 'use canonical absolute paths')
    let parent = dir
    while (!fs.lstatSync(parent, { throwIfNoEntry: false })) parent = path.dirname(parent)
    check(fs.realpathSync(parent) === parent && fs.statSync(parent).isDirectory(), 'ambiguous root')
    const folded = dir.normalize('NFC').toLowerCase()
    for (const other of dirs) {
      // 0.2 的 Hand 项目可能位于同一 Bot 控制目录下。只豁免这对严格祖先关系。
      if (other === legacyRoot && other.startsWith(dir + '/')) continue
      const d = other.normalize('NFC').toLowerCase()
      check(!inside(d, folded) && !inside(folded, d), 'overlapping or ambiguous roots')
    }
    dirs.push(dir)
    return dir
  }
  const configs = projects.map(({ project, root, controller, commands, legacy, paired, trustedExec }) => {
    check(trustedExec === undefined || (role === 'hand' && typeof trustedExec === 'boolean'), 'invalid trustedExec')
    check(id(project) && !names.has(project.toLowerCase()), 'invalid or duplicate project')
    names.add(project.toLowerCase())
    register(root)
    if (role === 'hand') check(fs.statSync(root).isDirectory(), 'invalid root')
    if (controller !== undefined) {
      const legacyRoot = legacy === true && role === 'hand' ? root : undefined
      check(fs.statSync(register(controller, legacyRoot)).isDirectory(), 'invalid controller')
    }
    const tasks = role === 'brain' ? register(path.join(path.dirname(root), 'tasks')) : undefined
    const keyFile = path.join(home, legacy ? 'pair.key' : 'pair-' + project + '.key')
    let key
    if (!creating || fs.existsSync(keyFile)) {
      key = secret(keyFile)
      check(key.length === 32 && !keys.has(key.toString('hex')), 'expected unique 32-byte project key')
      keys.add(key.toString('hex'))
    }
    return { project, role, root, controller, commands, paired, trustedExec, tasks, key, keyFile, home: rootHome }
  })
  let token
  if (apiPort && !creating) {
    token = secret(tokenFile).toString()
    check(/^[a-f0-9]{64}$/.test(token) && !keys.has(token), 'invalid or reused panel secret')
  }
  return { role, port, peerPort, projects: configs, apiPort, token, autoStart, fingerprint: hash(JSON.stringify([raw, ...keys, token])) }
}

export function config() {
  return validate(readConfig())
}

export function configure(op, args) {
  process.umask(0o077)
  if (op === 'init') {
    const [role, port = 43801, peerPort = 43802] = args
    check(args.length === 1 || args.length === 3, 'init hand|brain [port peerPort]')
    privateHome(true)
    const data = { role, port: Number(port), peerPort: Number(peerPort), projects: [] }
    validate(data)
    fs.writeFileSync(file, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
    return { role, port: data.port, peerPort: data.peerPort }
  }
  const data = readConfig()
  check(!fs.lstatSync(socketPath, { throwIfNoEntry: false }) && !fs.existsSync(path.join(home, 'serving')) &&
    !fs.existsSync(path.join(home, 'starting')), op === 'trust'
      ? '助手运行中，请在源电脑使用 setup hand --trust <project> 或 setup hand --untrust <project>'
      : 'stop local assistant before configuring')
  let result = {}
  const [project, value, ...rest] = args
  if (op === 'bind') {
    check(args.length === 2 || args.length === 3, 'bind project root [controller]')
    data.projects.push({ project, root: value, controller: rest[0] })
    const { keyFile } = validate(data, true).projects.at(-1)
    if (data.role === 'hand') {
      revision(value)
      fs.writeFileSync(keyFile, randomBytes(32), { flag: 'wx', mode: 0o600 })
    } else check(fs.existsSync(keyFile), 'securely copy pair-<project>.key before binding')
    result = { project, keyFile }
  } else if (op === 'trust') {
    const p = data.projects.find(p => p.project === project)
    check(data.role === 'hand' && p && args.length === 2 && ['on', 'off'].includes(value), '离线用法 trust <project> on|off（仅源电脑），在线请用 setup hand --trust <project> 或 --untrust <project>')
    p.trustedExec = value === 'on'
    result = { project, trustedExec: p.trustedExec }
  } else if (op === 'allow') {
    const p = data.projects.find(p => p.project === project)
    check(data.role === 'hand' && p && id(value) && rest.length && path.isAbsolute(rest[0]),
      'allow project command /absolute/executable [args...]')
    p.commands ??= {}
    check(!Object.hasOwn(p.commands, value), 'command exists')
    p.commands = { ...p.commands, [value]: rest }
  } else if (op === 'panel') {
    check(args.length <= 1, 'panel [port|off]')
    if (project === 'off') {
      delete data.apiPort
      data.panelDisabled = true
    } else {
      delete data.panelDisabled
      data.apiPort = Number(project ?? 43803)
      validate(data, true)
      if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
      result = { apiUrl: 'http://127.0.0.1:' + data.apiPort, tokenFile }
    }
  } else {
    check(op === 'auto' && args.length === 1 && ['on', 'off'].includes(project), 'auto on|off')
    data.autoStart = project === 'on'
  }
  validate(data)
  saveJSON(file, data)
  return result
}

export function authorize(c, { trust, untrust, approve, trustedExec }) {
  check(c.role === 'hand', '仅 Hand 本机可以授权')
  const data = readConfig()
  check(validate(data).fingerprint === c.fingerprint, '配置已改变，请先重启助手')
  check([trust, untrust, approve].filter(Boolean).length === 1, '一次只能更改一项授权')
  if (trust || untrust) {
    const project = trust || untrust
    const entry = data.projects.find(p => p.project === project)
    check(entry, '未找到已绑定项目，请检查项目名')
    check(!untrust || !busy(entry), '该项目仍在执行命令，权限未变。请等待完成，或在任务的命令记录中取消后再关闭可信执行')
    entry.trustedExec = !!trust
    const next = validate(data)
    saveJSON(file, data)
    c.projects.find(p => p.project === project).trustedExec = entry.trustedExec
    c.fingerprint = next.fingerprint
  } else {
    check(typeof approve === 'string' && path.isAbsolute(approve) && fs.realpathSync(approve) === approve, 'use an absolute Git root')
    validate({ ...data, projects: [...data.projects, { project: randomBytes(16).toString('hex'), root: approve }] }, true)
    revision(approve)
    c.approval = { root: approve, trustedExec, until: Date.now() + 600000 }
  }
  return true
}
