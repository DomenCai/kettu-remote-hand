import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { config, configure, file, home, privateHome, readConfig, secret, socketPath, tokenFile, validate } from './config.mjs'
import { check } from './files.mjs'
import { saveJSON } from './state.mjs'
import { control, wake } from './wire.mjs'

const exists = name => fs.lstatSync(name, { throwIfNoEntry: false })
const lock = path.join(home, 'serving')
export const usage = 'setup hand|brain [--restart] [--copy] [--ports port peerPort apiPort]\n仅源电脑可追加 --trust <project>、--untrust <project> 或 --approve-root <Git根目录>，三选一'
const revoked = project => '已关闭 ' + project + ' 的可信执行。预设命令、文件同步和项目绑定仍保留。'
const absolute = input => {
  const value = input.trim().replace(/^(['"])(.*)\1$/, '$2')
  check(path.isAbsolute(value) || value.startsWith('~/'), '请输入绝对路径或 ~/ 路径')
  return value.startsWith('~/') ? path.resolve(os.homedir(), value.slice(2)) : path.resolve(value)
}
async function ask(prompt) {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try { return await rl.question(prompt) } finally { rl.close() }
}
const dir = fileURLToPath(new URL('../', import.meta.url))

// 旧版没有退出接口。先握手，再核对私有锁、进程命令和实际持有的控制套接字。
async function restart(c) {
  const instance = await control(c, 'hello')
  check(typeof instance === 'string', '无法识别旧助手')
  const pid = Number(secret(lock).toString())
  check(Number.isSafeInteger(pid) && pid > 1, '无法核实助手 PID')
  const info = await control(c, 'setupInfo').catch(() => null)
  check(!info?.busy, 'Hand 仍在执行命令，请等待结束再重启')
  if (info?.pid !== pid) verifyLegacy(pid)
  check(await control(c, 'hello') === instance, '助手已切换，请重新 setup')
  process.kill(pid, 'SIGTERM')
  for (let i = 0; i < 200 && (exists(lock) || exists(socketPath)); i++) await delay(50)
  check(!exists(lock) && !exists(socketPath), '助手仍在退出，请稍后重新 setup')
}

function verifyLegacy(pid) {
  const cmd = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' })
  const sockets = spawnSync('/usr/sbin/lsof', ['-a', '-p', String(pid), '-U', '-Fn'], { encoding: 'utf8' })
  check(/\bnode\s+.*\bcli\.mjs serve\s*$/.test(cmd.stdout) &&
    sockets.stdout?.split('\n').includes('n' + socketPath), '无法核实进程，请在旧助手前台按 Ctrl+C 后重新 setup')
}

async function choose(c, options) {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    if (c.role === 'hand' && !options.trust && !options.untrust && !options.approve) {
      for (const [i, p] of c.projects.entries()) console.error(i + 1, p.project, p.root, p.trustedExec ? '可信执行已开启（选编号可关闭）' : '可信执行未开启')
      const input = (await rl.question('已有项目输入编号，新项目粘贴 Git 根目录（支持 ~/，回车跳过）> ')).trim()
      if (input) {
        const root = /^\d+$/.test(input) ? c.projects[Number(input) - 1]?.root : absolute(input)
        check(root, '项目编号不存在，请重新 setup')
        const p = c.projects.find(item => item.root === root)
        if (!p) options.approve = root
        if (p?.trustedExec) {
          const yes = await rl.question('关闭 ' + p.project + ' 的可信执行？保留预设命令和文件同步。回车保持不变 [y/N] ')
          if (yes === 'y') options.untrust = p.project
        } else {
          const yes = await rl.question('允许配对电脑在 ' + (p?.root ?? options.approve) + ' 以本机用户身份执行任意命令（权限不限于项目目录，无需逐条确认）？[y/N] ')
          options.trustedExec = yes === 'y'
          if (p && options.trustedExec) options.trust = p.project
        }
      }
    }
    if (!options.untrust && !options.copy && process.platform === 'darwin') options.copy = await rl.question('复制本机面板密钥到剪贴板？仅粘贴到本机 apiToken，用后清空。[y/N] ') === 'y'
  } finally { rl.close() }
}

export async function setup(args) {
  process.umask(0o077)
  console.error('请先将完整安装包放在固定目录，例如 ~/Applications/RemoteHand，再从该目录启动。当前入口 ' + dir)
  let role = args.shift(), continuing = false
  if (!role && process.stdin.isTTY) {
    if (exists(file)) {
      role = config().role
      const choice = await ask('已设置为 ' + role + '，保留原角色、项目和面板密钥。回车继续，s 设置授权或复制密钥，q 退出 > ')
      if (choice === 'q') return
      check(choice === '' || choice === 's', '不能直接切换角色，原设置已保留。请重新打开并按回车继续')
      continuing = choice === ''
    } else {
      const choice = await ask('本机角色 1 真实项目 Hand / 2 镜像 Brain（回车取消）> ')
      if (!choice) return
      role = ({ 1: 'hand', 2: 'brain' })[choice] ?? choice
    }
  }
  check(['hand', 'brain'].includes(role), usage)
  const options = {}
  while (args.length) {
    const arg = args.shift()
    if (arg === '--copy') options.copy = true
    else if (arg === '--ports') {
      check(args.length >= 3, '--ports port peerPort apiPort')
      const [port, peerPort, apiPort] = args.splice(0, 3).map(Number)
      options.ports = { port, peerPort, apiPort }
    } else if (arg === '--restart') options.restart = true
    else {
      check(role === 'hand' && !options.trust && !options.untrust && !options.approve &&
        ['--trust', '--untrust', '--approve-root'].includes(arg) && args[0] && !args[0].startsWith('--'), usage)
      options[arg === '--approve-root' ? 'approve' : arg.slice(2)] = args.shift()
    }
  }
  if (options.approve) {
    options.approve = absolute(options.approve)
    options.trustedExec = true
  }
  const target = options.trust || options.untrust
  if (target) check(exists(file), '未找到已绑定项目，请先在源电脑配对')
  privateHome(true)
  const starting = path.join(home, 'starting')
  check(!exists(starting), '已有启动锁，请等待启动完成或核实残留锁')
  const installed = exists(file)
  let data = installed ? readConfig() : { role, port: 43801, peerPort: 43802, projects: [] }
  const hadPanel = !!data.apiPort
  if (options.ports) {
    check(!installed || Object.entries(options.ports).every(([k, v]) => data[k] === v), '端口冲突，原配置已保留，请去掉 --ports')
    Object.assign(data, options.ports)
  }
  if (installed) validate(data)
  check(data.role === role, '角色冲突，原配置已保留。请运行 node src/cli.mjs setup ' + data.role)
  if (target) check(data.projects.some(p => p.project === target), '未找到已绑定项目，请检查项目名')
  const running = exists(socketPath)
  // 撤权无需启用面板，也不应先唤醒仍持有授权的旧进程。
  if (options.untrust && !running && !options.restart && !options.copy) {
    configure('trust', [options.untrust, 'off'])
    console.log(revoked(options.untrust))
    return
  }
  const controlOnly = target && running && !options.restart && !options.copy
  check(controlOnly || !data.panelDisabled, '面板已停用。确认恢复后运行 node src/cli.mjs panel，再重新 setup')
  const hint = '当前助手缺少所需能力。请确认没有运行中的命令，执行 node src/cli.mjs setup ' + role + ' --restart 后重新设置'
  if (running) {
    check(installed && running.isSocket() && exists(lock), '无法核实已有助手，请检查控制套接字和锁')
    const current = config()
    const info = await control(current, 'setupInfo').catch(() => null)
    if (controlOnly && (options.trust ? info?.pairing : info?.untrust)) {
      await control(current, 'authorize', { trust: options.trust, untrust: options.untrust })
      console.log(options.untrust ? revoked(target) : '已开启 ' + target + ' 的可信执行')
      return
    }
    if (!options.restart && (!info?.pairing || (role === 'hand' && !info.untrust) || !data.apiPort)) {
      check(!data.panelDisabled, '旧助手不支持在线撤权。请等待命令结束后停止助手，用 trust <project> off 关闭可信执行')
      check(process.stdin.isTTY && await ask('需要升级助手。确认没有运行中的任务并立即重启？[y/N] ') === 'y', hint)
      options.restart = true
    }
    if (options.restart) {
      const previous = config()
      await restart(previous)
      data = readConfig()
      check(validate(data).fingerprint === previous.fingerprint, '退出期间配置已更新，请重新 setup')
    }
  }
  if (!exists(socketPath)) {
    check(!exists(lock), '已有服务锁，请等待助手就绪或核实残留锁')
    check(installed || !fs.readdirSync(home).length, '目录已有资料但缺少配置，请先核实原安装目录')
    check(data.apiPort || !exists(tokenFile), '面板曾停用，请先执行 node src/cli.mjs panel 恢复，再重新 setup')
    if (!data.apiPort || data.autoStart === undefined) {
      data.apiPort ??= 43803
      data.autoStart ??= true
      check(![data.port, data.peerPort].includes(data.apiPort), '面板端口冲突，请先运行 node src/cli.mjs panel 加空闲端口')
      validate(data, true)
      const create = !exists(tokenFile)
      if (create) fs.writeFileSync(tokenFile, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
      try {
        validate(data)
        if (installed) saveJSON(file, data)
        else fs.writeFileSync(file, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
      } catch (e) {
        if (create) fs.unlinkSync(tokenFile)
        throw e
      }
    }
    try { await wake() } catch {
      throw Error('启动失败，请检查回环端口 ' + data.port + ' 和 ' + data.apiPort + ' 是否占用，运行 node src/cli.mjs serve 查看原因')
    }
  }
  const c = config()
  const info = await control(c, 'setupInfo')
  check(info?.pairing && (role !== 'hand' || info.untrust), hint)
  if (process.stdin.isTTY && (!continuing || !installed || !hadPanel)) await choose(c, options)
  const { trust, untrust, approve, trustedExec } = options
  if (trust || untrust || approve) await control(c, 'authorize', { trust, untrust, approve, trustedExec })
  if (untrust) {
    console.log(revoked(untrust))
    if (!options.copy) return
  }
  if (options.copy) {
    check(process.platform === 'darwin' && spawnSync('/usr/bin/pbcopy', [], { input: c.token }).status === 0,
      '复制失败，请在本机打开 ' + tokenFile)
  }
  console.log(role + ' 助手' + (running && !options.restart ? '已在运行' : '已启动') +
    '，本机端口 ' + c.port + '，隧道端口 ' + c.peerPort + '，按需启动' + (c.autoStart ? '已开启' : '保持关闭'))
  console.log('本机面板 http://127.0.0.1:' + c.apiPort + (hadPanel ? '，已复用原面板密钥。' : '，在 Kettu 的 apiToken 安全输入框填入一次。'))
  if (!continuing || !hadPanel) console.log(options.copy ? '已复制，请粘贴后清空剪贴板' : '本机密钥文件 ' + tokenFile + '，Mac 复制请追加 --copy')
  if (trust) console.log('已允许 ' + trust + ' 的配对电脑在本机执行命令')
  if (approve) console.log('10 分钟内在本机面板确认目录并生成邀请。' + (trustedExec ? '允许授权配对电脑执行命令。' : '未授权执行命令。'))
  console.log('首次在两端「远程助手」互选电脑。断线时检查对端在线状态和转发端口，手动暂停须在本机面板恢复。')
}
