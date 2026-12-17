import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { check, home, object, panelPort, port, prepareHome } from './state.mjs'
import { control } from './wire.mjs'

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const label = 'sh.kettu.remote-hand'
const log = path.join(home, 'assistant.log')
const escape = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

export function plist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>
    <string>${escape(process.execPath)}</string>
    <string>${escape(cli)}</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>REMOTE_HAND_HOME</key><string>${escape(home)}</string>
    <key>REMOTE_HAND_PORT</key><string>${port}</string>
    <key>REMOTE_HAND_PANEL_PORT</key><string>${panelPort}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${escape(log)}</string>
  <key>StandardErrorPath</key><string>${escape(log)}</string>
</dict></plist>
`
}

const agentDir = path.join(os.homedir(), 'Library/LaunchAgents')
const agentFile = path.join(agentDir, label + '.plist')

async function launchAgent() {
  const domain = 'gui/' + process.getuid()
  const target = domain + '/' + label
  const run = (...args) => spawnSync('launchctl', args).status === 0
  fs.mkdirSync(agentDir, { recursive: true })
  const changed = !fs.existsSync(agentFile) || fs.readFileSync(agentFile, 'utf8') !== plist()
  const loaded = run('print', target)
  if (changed) {
    fs.writeFileSync(agentFile + '.tmp', plist(), { mode: 0o600 })
    fs.renameSync(agentFile + '.tmp', agentFile)
    if (loaded) {
      check(run('bootout', target), '无法卸载原有 LaunchAgent')
      // bootout 是异步的：服务还没卸干净就 bootstrap，launchctl 会报 I/O 错误。
      for (let i = 0; i < 100 && run('print', target); i++) await delay(100)
    }
  }
  if (changed || !loaded) check(run('bootstrap', domain, agentFile), '无法注册 LaunchAgent')
  check(run('kickstart', target), '无法启动 LaunchAgent')
}

const ready = () => control('hello').then(() => true, () => false)

export async function setup(reset = false, open = true) {
  check(Number(process.versions.node.split('.')[0]) >= 22, '需要 Node 22 或更高版本')
  check(spawnSync('git', ['--version']).status === 0, '请先安装 Git')
  prepareHome()
  fs.closeSync(fs.openSync(log, 'a', 0o600))
  if (process.env.REMOTE_HAND_NO_LAUNCHD === '1') {
    if (!await ready()) {
      const fd = fs.openSync(log, 'a')
      try {
        spawn(process.execPath, [cli, 'serve'], { cwd: home, detached: true, stdio: ['ignore', fd, fd] }).unref()
      } finally {
        fs.closeSync(fd)
      }
    }
  } else await launchAgent()
  for (let i = 0; i < 150; i++) {
    if (await ready()) return control('setup', { reset, open })
    await delay(100)
  }
  check(false, '助手启动失败，请检查 ' + log, 'offline')
}

// MCP 启动时调用：助手没在跑，或 LaunchAgent 指向的不是本版本的脚本（插件升级后版本目录会变），就自动安装或修复。
// 只比对脚本路径，不比 node 路径：Kettu 和终端找到的 node 可能不同，比整份 plist 会让两边来回改写、反复重启助手。
export async function repair() {
  if (process.env.REMOTE_HAND_NO_LAUNCHD === '1' || process.platform !== 'darwin') return
  const current = fs.existsSync(agentFile) && fs.readFileSync(agentFile, 'utf8').includes('<string>' + escape(cli) + '</string>')
  if (current && await ready()) return
  await setup(false, false)
}

// Kettu 把同一插件的各个版本装在同一插件 ID 目录下的不同 v-* 目录里，在本版本旁边按版本号找新版本。
export function findVersion(version, parent = path.dirname(path.dirname(path.dirname(cli)))) {
  for (const name of fs.readdirSync(parent)) {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(parent, name, 'plugin.json'), 'utf8'))
      const target = path.join(parent, name, 'src', 'cli.mjs')
      if (p.name === 'kettu-remote-hand' && p.version === version && fs.existsSync(target)) return target
    } catch {}
  }
  return null
}

// 面板发现插件已更新、助手还是旧版时调用：用独立进程运行新版本的 repair，它重新注册 LaunchAgent，本进程随即被替换。
export function upgrade(version) {
  const target = findVersion(version)
  check(target, '在 Kettu 插件目录里找不到 Remote Hand ' + version + '，请确认插件已更新', 'not_found')
  const fd = fs.openSync(log, 'a')
  try {
    spawn(process.execPath, [target, 'repair'], { cwd: home, detached: true, stdio: ['ignore', fd, fd] }).unref()
  } finally {
    fs.closeSync(fd)
  }
  return { started: true }
}

export const fields = {
  setup: [], mirror: ['peer', 'handRoot', 'name'], info: [], status: [], sync: ['direction', 'paths'],
  diff: ['path'], resolve: ['path', 'keep', 'content'], view: ['path'],
  exec: ['command', 'cwd', 'timeoutMs', 'waitMs', 'job'], wait: ['job', 'waitMs', 'stdoutOffset', 'stderrOffset'],
  cancel: ['job'], jobs: []
}

export async function invoke(tool, args, repairing) {
  check(Object.hasOwn(fields, tool) && object(args) && Object.keys(args).every(key => fields[tool].includes(key)),
    '工具名或参数无效')
  if (tool === 'setup') return setup()
  await repairing
  return control('tool', { tool, args })
}
