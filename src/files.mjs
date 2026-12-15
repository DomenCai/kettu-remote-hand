import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'

export function check(ok, message = 'invalid request') {
  if (!ok) throw new Error(message)
}

const maxFile = 128 * 1024
const maxTotal = 2 * 1024 * 1024
const excluded = /^(?:\.git.*|\.env.*|\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.config|\.netrc|\.npmrc|\.yarnrc.*|\.pypirc|\.kettu.*|\.claude|\.codex|\.vscode|\.idea|node_modules|vendor|dist|build|target|coverage|\.venv|venv|__pycache__|\.next|\.cache|\.DS_Store|id_(rsa|ed25519|ecdsa|dsa).*|.*(?:secret|credential|password|token|private[-_]?key).*|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|der|crt|mobileprovision|local))$/i

export function allowed(name) {
  return typeof name === 'string' && name.length <= 500 && name.split('/').every(part =>
    part && !/[\x00-\x1f\x7f\\:]|[. ]$/u.test(part) && !excluded.test(part.normalize('NFKC')))
}

function validText(text) {
  return typeof text === 'string' && Buffer.byteLength(text) <= maxFile &&
    !text.includes('\0') && Buffer.from(text).toString() === text &&
    !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)
}

export function validate(files) {
  let size = 0
  const seen = new Set()
  check(Array.isArray(files) && files.length <= 2000, 'too many files')
  for (const { name, text, mode } of files) {
    check(allowed(name) && validText(text) && [0o644, 0o755].includes(mode), 'unsupported file')
    const key = name.normalize('NFC').toLowerCase()
    check(!seen.has(key), 'duplicate path')
    seen.add(key)
    size += Buffer.byteLength(text)
    check(size <= maxTotal, 'snapshot over 2 MiB')
  }
}

// 每层都检查，路径缺失和无法观测必须区分。
export function read(root, name) {
  check(allowed(name), 'unsafe path')
  let file = root
  for (const part of name.split('/').slice(0, -1)) {
    file = path.join(file, part)
    const parent = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!parent) return null
    check(parent.isDirectory() && !fs.lstatSync(path.join(file, '.git'), { throwIfNoEntry: false }),
      'unsafe parent or nested repository')
  }
  file = path.join(root, name)
  const st = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!st) return null
  check(st.isFile() && st.nlink === 1 && st.size <= maxFile, 'unsupported file: ' + name)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const bytes = fs.readFileSync(fd)
    const text = bytes.toString()
    check(isUtf8(bytes) && validText(text), 'binary or sensitive file: ' + name)
    return { name, text, mode: st.mode & 0o111 ? 0o755 : 0o644 }
  } finally {
    fs.closeSync(fd)
  }
}

export function git(root, args, input) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'core.autocrlf=false', ...args], {
    cwd: root, input, encoding: 'utf8', maxBuffer: 8 << 20, stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0', GIT_AUTHOR_NAME: 'Remote Hand', GIT_AUTHOR_EMAIL: 'snapshot@localhost',
      GIT_COMMITTER_NAME: 'Remote Hand', GIT_COMMITTER_EMAIL: 'snapshot@localhost' }
  })
}

export function revision(root) {
  check(git(root, ['rev-parse', '--show-toplevel']).trimEnd() === root, 'expected Git root')
  return git(root, ['symbolic-ref', 'HEAD']).trim() + '@' + git(root, ['rev-parse', '--verify', 'HEAD']).trim()
}

export function ignored(root, names) {
  if (!names.length) return new Set()
  try {
    return new Set(git(root, ['check-ignore', '--no-index', '-z', '--stdin'], names.join('\0') + '\0').split('\0'))
  } catch (e) {
    if (e.status === 1) return new Set()
    throw e
  }
}

export function snapshot(root) {
  const rev = revision(root)
  const names = [...new Set(git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
    .split('\0').filter(allowed))]
  const skip = ignored(root, names)
  const files = []
  let skipped = 0, size = 0
  for (const name of names) {
    if (skip.has(name)) continue
    try {
      const entry = read(root, name)
      if (entry) {
        files.push(entry)
        size += Buffer.byteLength(entry.text)
      }
    } catch (e) {
      if (e.code || !/^(unsupported file|binary or sensitive file|unsafe parent)/.test(e.message)) throw e
      skipped++
    }
    check(files.length <= 2000 && size <= maxTotal, 'snapshot exceeds 2000 files or 2 MiB')
  }
  validate(files)
  check(revision(root) === rev, 'branch drift')
  return { rev, files, skipped }
}

export function mirrorFiles(root) {
  const files = []
  let size = 0
  function walk(dir) {
    for (const item of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const name = dir ? dir + '/' + item.name : item.name
      if (!allowed(name)) continue
      if (item.isDirectory()) {
        check(!fs.lstatSync(path.join(root, name, '.git'), { throwIfNoEntry: false }), 'nested repository')
        walk(name)
      } else {
        const entry = read(root, name)
        check(entry, 'file disappeared')
        files.push(entry)
        size += Buffer.byteLength(entry.text)
        check(files.length <= 2000 && size <= maxTotal, 'snapshot exceeds 2000 files or 2 MiB')
      }
    }
  }
  walk('')
  validate(files)
  return files
}

// 不对真实仓库执行 add、checkout 或更新索引的 diff。
export function patch(before, after) {
  const name = after?.name ?? before.name
  const lines = (text, prefix) => text.match(/[^\n]*\n|[^\n]+$/g)?.map(line =>
    prefix + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n')).join('') ?? ''
  const count = text => text.split('\n').length - Number(text.endsWith('\n'))
  const range = text => count(text) ? '1,' + count(text) : '0,0'
  const a = before?.text ?? '', b = after?.text ?? ''
  return '--- ' + (before ? 'a/' + name : '/dev/null') + '\n+++ ' +
    (after ? 'b/' + name : '/dev/null') + '\n@@ -' + range(a) + ' +' + range(b) + ' @@\n' +
    lines(a, '-') + lines(b, '+')
}

export function write(root, entry, previous) {
  const parent = path.dirname(path.join(root, entry.name))
  const target = path.basename(entry.name)
  const temp = '.kettu-' + randomUUID()
  // 同步区内用当前目录固定父目录，避免上层目录被换成链接后仍沿原路径写入。
  const cwd = process.cwd()
  process.chdir(parent)
  try {
    check(process.cwd() === parent, 'unsafe parent')
    const mode = previous ? fs.lstatSync(target).mode & 0o777 : 0o644
    fs.writeFileSync(temp, entry.text, { flag: 'wx', mode: 0o600 })
    try {
      fs.chmodSync(temp, mode)
      if (previous) {
        check(equal(read('.', target), previous), 'conflict during write')
        fs.renameSync(temp, target)
      } else {
        fs.linkSync(temp, target)
      }
    } finally {
      if (fs.existsSync(temp)) fs.unlinkSync(temp)
    }
  } finally {
    process.chdir(cwd)
  }
}

export function equal(a, b) {
  return a?.text === b?.text && a?.mode === b?.mode
}

export function run(root, commands, name) {
  check(typeof name === 'string' && Object.hasOwn(commands, name), 'command denied')
  const argv = commands[name]
  check(Array.isArray(argv) && argv.every(s => typeof s === 'string') && path.isAbsolute(argv[0]), 'bad command config')
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd: root, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  check(!result.error, 'command failed or timed out, check Hand before retrying')
  return { exit: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr }
}
