import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { once } from 'node:events'
import { check, failure, home, loadState, object, overview, panelPort, port, prepareHome, socketPath, validPort } from './state.mjs'
import { control, controlServer, host, tunnel } from './wire.mjs'
import { shutdown, startCleanup } from './jobs.mjs'
import { brain } from './brain.mjs'
import { hand } from './hand.mjs'
import { panel } from './panel.mjs'
import { invoke, repair, setup } from './setup.mjs'

async function acquire() {
  const lock = path.join(home, 'serving')
  if (fs.existsSync(lock)) {
    const pid = Number(fs.readFileSync(lock, 'utf8'))
    if (Number.isSafeInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0)
        check(false, '已有助手在运行', 'busy')
      } catch (e) {
        if (e.code !== 'ESRCH') throw e
      }
    }
    fs.unlinkSync(lock)
  }
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
  process.on('exit', () => fs.rmSync(lock, { force: true }))
  if (fs.existsSync(socketPath)) {
    check(fs.lstatSync(socketPath).isSocket(), '控制接口路径已被占用')
    const probe = net.connect(socketPath)
    try {
      await once(probe, 'connect')
      check(false, '控制接口正在使用', 'busy')
    } catch (e) {
      if (e.code !== 'ECONNREFUSED') throw e
      fs.unlinkSync(socketPath)
    } finally {
      probe.destroy()
    }
  }
}

async function serve() {
  process.umask(0o077)
  prepareHome()
  check(validPort(port) && validPort(panelPort) && port !== panelPort, '端口配置无效')
  await acquire()
  const state = loadState()
  const mirrors = brain(state)
  startCleanup(home)
  const controlApi = controlServer(({ op, args, cwd }) => {
    if (op === 'hello') return { pid: process.pid }
    if (op === 'status') return overview(state)
    if (op === 'setup') {
      // 用户主动安装总是打开认领窗口：重装插件后面板令牌丢了，要能让新面板认领并替换旧令牌。
      // MCP 自动修复（open: false）只在从未认领时打开。
      if (args.reset) state.tokenHash = null
      if (args.open || !state.tokenHash) state.claimUntil = Date.now() + 600000
      state.save()
      const apiUrl = 'http://' + host + ':' + panelPort
      return { device: state.device, status: 'running', apiUrl,
        next: '请用户在插件设置里手动保存本机助手地址 ' + apiUrl + '（change_settings 改不了），10 分钟内在「远程助手」面板点「检查本机助手」' }
    }
    check(op === 'tool' && object(args?.args))
    return mirrors.tool(args.tool, args.args, cwd)
  })
  const servers = [tunnel(state, hand), panel(state, mirrors), controlApi]
  try {
    for (const [i, server] of servers.entries()) {
      if (server === controlApi) server.listen(socketPath)
      else server.listen([port, panelPort][i], host)
      await once(server, 'listening')
    }
    fs.chmodSync(socketPath, 0o600)
  } catch (e) {
    for (const s of servers) s.close()
    throw e
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    shutdown()
    for (const s of servers) s.close()
  })
  console.log('ready', port, panelPort)
}

const [op, ...args] = process.argv.slice(2)
try {
  if (op === 'serve' && !args.length) await serve()
  else {
    check(args.length <= 1 && op, '请使用 serve、setup、repair、status 或 hand_* 工具')
    let result
    if (op === 'setup') {
      check(!args.length || args[0] === '--reset-panel')
      result = await setup(args.length === 1)
    } else if (op === 'repair') result = (await repair()) ?? { repaired: true }
    else if (op === 'status') result = await control('status')
    else {
      check(op.startsWith('hand_'), '请使用 hand_* 工具名')
      result = await invoke(op.slice(5), JSON.parse(args[0] ?? '{}'))
    }
    console.log(JSON.stringify(result, null, 2))
  }
} catch (e) {
  console.error(JSON.stringify(failure(e)))
  process.exitCode = 1
}
