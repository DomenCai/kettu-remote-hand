import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { check, hash, inside } from './state.mjs'

export const maxFile = 16 << 20
const excluded = /^(?:\.git.*|\.env.*|\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.config|\.netrc|\.npmrc|\.yarnrc.*|\.pypirc|\.kettu.*|\.claude|\.codex|\.vscode|\.idea|node_modules|vendor|dist|build|target|coverage|\.venv|venv|__pycache__|\.next|\.cache|\.DS_Store|id_(rsa|ed25519|ecdsa|dsa).*|.*(?:secret|credential|password|token|private[-_]?key).*|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|der|crt|mobileprovision|local))$/i

export function allowed(name) {
  return typeof name === 'string' && name.length <= 500 && Buffer.from(name).toString() === name && name.toLowerCase() !== 'claude.local.md' && name.split('/').every(part =>
    part && part.trim() === part && !/[\x00-\x1f\x7f\\:]|[. ]$/u.test(part) && !excluded.test(part.normalize('NFKC')))
}

export function git(root, args, input) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'core.autocrlf=false', ...args], {
    cwd: root, input, encoding: 'utf8', maxBuffer: 32 << 20, stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0', GIT_AUTHOR_NAME: 'Remote Hand', GIT_AUTHOR_EMAIL: 'snapshot@localhost',
      GIT_COMMITTER_NAME: 'Remote Hand', GIT_COMMITTER_EMAIL: 'snapshot@localhost' }
  })
  check(!result.error && result.signal === null, 'Git 执行失败或输出过大')
  if (args[0] === 'ls-files' || args[0] === 'check-ignore') {
    check(!result.stderr, 'Git 无法可靠列出文件')
  }
  if (result.status && args[0] === 'check-ignore' && result.status === 1) return ''
  check(!result.status, 'Git 操作失败，请检查仓库')
  return result.stdout
}

export function gitRoot(input) {
  check(typeof input === 'string' && path.isAbsolute(input) && !input.includes('\0'), '项目需要绝对路径')
  check(fs.existsSync(input), '找不到项目目录', 'not_found')
  const root = fs.realpathSync(input)
  check(git(root, ['rev-parse', '--show-toplevel']).trimEnd() === root, '项目必须是 Git 工作树根目录')
  return root
}
