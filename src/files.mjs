import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'

export function check(ok, message = 'invalid request') {
  if (!ok) throw new Error(message)
}

const maxFile = 4 << 20
const maxTotal = 128 << 20
const maxCount = 12000
export const batchSize = 4 << 20
export const hash = text => createHash('sha256').update(text).digest('hex')
export const index = files => new Map(files.map(f => [f.name, f]))
export const describe = ({ name, text, mode }) => ({ name, mode, hash: hash(text), size: Buffer.byteLength(text) })
export const equal = (a, b) => a?.hash === b?.hash && a?.mode === b?.mode && a?.size === b?.size

const excluded = /^(?:\.git.*|\.env.*|\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.config|\.netrc|\.npmrc|\.yarnrc.*|\.pypirc|\.kettu.*|\.claude|\.codex|\.vscode|\.idea|node_modules|vendor|dist|build|target|coverage|\.venv|venv|__pycache__|\.next|\.cache|\.DS_Store|id_(rsa|ed25519|ecdsa|dsa).*|.*(?:secret|credential|password|token|private[-_]?key).*|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|der|crt|mobileprovision|local))$/i

export function allowed(name) {
  return typeof name === 'string' && name.length <= 500 && Buffer.from(name).toString() === name && name.split('/').every(part =>
    part && part.trim() === part && !/[\x00-\x1f\x7f\\:]|[. ]$/u.test(part) && !excluded.test(part.normalize('NFKC')))
}

function validText(text) {
  return typeof text === 'string' && Buffer.byteLength(text) <= maxFile &&
    !text.includes('\0') && Buffer.from(text).toString() === text &&
    !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)
}

export function validate(files) {
  let size = 0
  const seen = new Map()
  check(Array.isArray(files) && files.length <= maxCount, 'too many files')
  for (const f of files) {
    check(allowed(f.name) && [0o644, 0o755].includes(f.mode) && typeof f.hash === 'string' &&
      /^[a-f0-9]{64}$/.test(f.hash) && Number.isInteger(f.size) && f.size >= 0 && f.size <= maxFile, 'unsupported file')
    let prefix = ''
    for (const part of f.name.split('/')) {
      prefix += '/' + part
      const key = prefix.normalize('NFC').toLowerCase()
      const leaf = prefix === '/' + f.name
      check(!seen.has(key) || (!leaf && seen.get(key) === prefix), 'ambiguous or duplicate path')
      seen.set(key, leaf ? null : prefix)
    }
    size += f.size
    check(size <= maxTotal, 'snapshot over 128 MiB')
  }
}

export function verify(file, text) {
  check(validText(text) && equal(describe({ ...file, text }), file), 'content changed, check status')
  return { name: file.name, mode: file.mode, text }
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
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'core.autocrlf=false', ...args], {
    cwd: root, input, encoding: 'utf8', maxBuffer: 8 << 20, stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_OPTIONAL_LOCKS: '0', GIT_AUTHOR_NAME: 'Remote Hand', GIT_AUTHOR_EMAIL: 'snapshot@localhost',
      GIT_COMMITTER_NAME: 'Remote Hand', GIT_COMMITTER_EMAIL: 'snapshot@localhost' }
  })
  check(!result.error && result.signal === null, 'git failed or output too large')
  if (args[0] === 'ls-files' || args[0] === 'check-ignore') {
    check(!result.stderr, 'git failed, unreliable observation')
  }
  if (result.status) throw Object.assign(Error('git failed'), { status: result.status })
  return result.stdout
}

export function revision(root) {
  check(git(root, ['rev-parse', '--show-toplevel']).trimEnd() === root, 'expected Git root')
  const branch = git(root, ['rev-parse', '--symbolic-full-name', 'HEAD']).trim()
  check(branch.startsWith('refs/heads/'), 'branch drift or detached HEAD')
  return branch + '@' + git(root, ['rev-parse', '--verify', 'HEAD']).trim()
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

function collector() {
  const files = []
  let size = 0
  return {
    add(entry) {
      const file = describe(entry)
      size += file.size
      check(files.length < maxCount && size <= maxTotal, 'snapshot exceeds 12000 files or 128 MiB')
      files.push(file)
    },
    finish() {
      validate(files)
      return files
    }
  }
}

export function snapshot(root) {
  const rev = revision(root)
  check(!git(root, ['ls-files', '-u', '-z']), 'unmerged index')
  const raw = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
  check(!raw.includes('\ufffd'), 'unreliable path encoding')
  const names = [...new Set(raw.split('\0').filter(allowed))]
  const skip = ignored(root, names)
  const result = collector()
  let skipped = 0
  for (const name of names) {
    if (skip.has(name)) continue
    try {
      const file = read(root, name)
      if (file) result.add(file)
      else skipped++
    } catch (e) {
      if (e.code || !/^(unsupported file|binary or sensitive file|unsafe parent)/.test(e.message)) throw e
      skipped++
    }
  }
  check(revision(root) === rev, 'branch drift')
  return { rev, files: result.finish(), skipped }
}

export function mirrorFiles(root) {
  const result = collector()
  function walk(dir) {
    for (const item of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      check(!item.name.includes('\ufffd'), 'unreliable path encoding')
      const name = dir ? dir + '/' + item.name : item.name
      if (!allowed(name)) continue
      if (item.isDirectory()) {
        check(!fs.lstatSync(path.join(root, name, '.git'), { throwIfNoEntry: false }), 'nested repository')
        walk(name)
      } else {
        const entry = read(root, name)
        check(entry, 'file disappeared')
        result.add(entry)
      }
    }
  }
  walk('')
  return result.finish()
}

// 不对真实仓库执行 add、checkout 或更新索引的 diff。
export function patch(before, after) {
  const name = after?.name ?? before.name
  function lines(text, prefix) {
    if (!text) return ''
    const out = prefix + text.replaceAll('\n', '\n' + prefix)
    return text.endsWith('\n') ? out.slice(0, -1) : out + '\n\\ No newline at end of file\n'
  }
  function range(text) {
    if (!text) return '0,0'
    const count = text.length - text.replaceAll('\n', '').length + Number(!text.endsWith('\n'))
    return '1,' + count
  }
  const a = before?.text ?? '', b = after?.text ?? ''
  return '--- ' + (before ? 'a/' + name : '/dev/null') + '\n+++ ' +
    (after ? 'b/' + name : '/dev/null') + '\n@@ -' + range(a) + ' +' + range(b) + ' @@\n' +
    lines(a, '-') + lines(b, '+')
}

export function write(root, entry, previous) {
  const current = read(root, entry.name)
  check(equal(current && describe(current), previous), 'conflict during write')
  const parent = path.dirname(path.join(root, entry.name))
  if (!current) fs.mkdirSync(parent, { recursive: true })
  const target = path.basename(entry.name)
  const temp = '.kettu-' + randomUUID()
  // 同步区内用当前目录固定父目录，避免上层目录被换成链接后仍沿原路径写入。
  const cwd = process.cwd()
  process.chdir(parent)
  try {
    check(process.cwd() === parent, 'unsafe parent')
    const mode = previous ? fs.lstatSync(target).mode & 0o777 : entry.mode
    fs.writeFileSync(temp, entry.text, { flag: 'wx', mode: 0o600 })
    try {
      fs.chmodSync(temp, mode)
      if (previous) {
        check(equal(describe(read('.', target)), previous), 'conflict during write')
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
