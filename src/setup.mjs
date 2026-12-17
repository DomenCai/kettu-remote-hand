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

function launchAgent() {
  const dir = path.join(os.homedir(), 'Library/LaunchAgents')
  const file = path.join(dir, label + '.plist')
  const domain = 'gui/' + process.getuid()
  const target = domain + '/' + label
  const run = (...args) => spawnSync('launchctl', args).status === 0
  fs.mkdirSync(dir, { recursive: true })
  const changed = !fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== plist()
  const loaded = run('print', target)
  if (changed) {
    fs.writeFileSync(file + '.tmp', plist(), { mode: 0o600 })
    fs.renameSync(file + '.tmp', file)
    if (loaded) check(run('bootout', target), '无法卸载原有 LaunchAgent')
  }
  if (changed || !loaded) check(run('bootstrap', domain, file), '无法注册 LaunchAgent')
  check(run('kickstart', target), '无法启动 LaunchAgent')
}

const ready = () => control('hello').then(() => true, () => false)

export async function setup(reset = false) {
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
  } else launchAgent()
  for (let i = 0; i < 150; i++) {
    if (await ready()) return control('setup', { reset })
    await delay(100)
  }
  check(false, '助手启动失败，请检查 ' + log, 'offline')
}

export const fields = {
  setup: [], mirror: ['peer', 'handRoot', 'name'], info: [], status: [], sync: ['direction', 'paths'],
  diff: ['path'], resolve: ['path', 'keep', 'content'], view: ['path'],
  exec: ['command', 'cwd', 'timeoutMs', 'waitMs', 'job'], wait: ['job', 'waitMs', 'stdoutOffset', 'stderrOffset'],
  cancel: ['job'], jobs: []
}

export function invoke(tool, args) {
  check(Object.hasOwn(fields, tool) && object(args) && Object.keys(args).every(key => fields[tool].includes(key)),
    '工具名或参数无效')
  return tool === 'setup' ? setup() : control('tool', { tool, args })
}
