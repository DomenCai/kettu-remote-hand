import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { check, hash, inside } from './state.mjs'

export const maxFile = 16 << 20
const excluded = /^(?:\.git.*|\.env.*|\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.config|\.netrc|\.npmrc|\.yarnrc.*|\.pypirc|\.kettu.*|\.claude|\.codex|\.vscode|\.idea|node_modules|vendor|dist|build|target|coverage|\.venv|venv|__pycache__|\.next|\.cache|\.DS_Store|id_(rsa|ed25519|ecdsa|dsa).*|.*(?:secret|credential|password|token|private[-_]?key).*|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|der|crt|mobileprovision|local))$/i

export function allowed(name) {
  return typeof name === 'string' && name.length <= 500 && Buffer.from(name).toString() === name &&
    name.toLowerCase() !== 'claude.local.md' && name.split('/').every(part =>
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

export function same(a, b) {
  return a?.type === b?.type && a?.hash === b?.hash && a?.mode === b?.mode &&
    a?.size === b?.size && a?.target === b?.target
}

export function textEntry(bytes, mode) {
  check(bytes.length <= maxFile && isUtf8(bytes) && !bytes.includes(0) &&
    !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(bytes.toString()), '只支持安全的 UTF-8 文本')
  check(mode === 0o644 || mode === 0o755, '文件模式无效')
  return { type: 'text', size: bytes.length, hash: hash(bytes), mode }
}

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false })
const skipped = { type: 'skipped' }

// 缺失、过滤和无法安全访问必须分开，后两者不能参与删除判断。
function parentDir(root, name, create = false) {
  check(allowed(name) && fs.realpathSync(root) === root, '路径不安全', 'forbidden')
  let dir = root
  for (const part of name.split('/').slice(0, -1)) {
    dir = path.join(dir, part)
    let st = stat(dir)
    if (!st && create) {
      fs.mkdirSync(dir)
      st = stat(dir)
    }
    if (!st) return null
    if (!st.isDirectory() || stat(path.join(dir, '.git'))) return false
  }
  return dir
}

function linkTarget(root, file, target) {
  const dest = path.resolve(path.dirname(file), target)
  if (!inside(root, dest) || !allowed(path.relative(root, dest))) return null
  if (!fs.existsSync(dest)) return null
  const actual = fs.realpathSync(dest)
  if (!inside(root, actual) || !allowed(path.relative(root, actual))) return null
  return path.relative(path.dirname(file), dest)
}

export function read(root, name, source = false) {
  const parent = parentDir(root, name)
  if (parent === false) return { entry: skipped }
  if (!parent) return { entry: null }
  return inspect(path.join(root, name), parent, source ? root : null)
}

function inspect(file, parent, sourceRoot) {
  const st = stat(file)
  if (!st) return { entry: null }
  if (st.isSymbolicLink()) {
    const raw = fs.readlinkSync(file)
    const target = sourceRoot ? linkTarget(sourceRoot, file, raw) : raw
    return { entry: target ? { type: 'symlink', target } : skipped }
  }
  if (!st.isFile() || st.nlink !== 1) return { entry: skipped }
  if (st.size > maxFile) return { entry: { type: 'too_large' } }
  check(fs.realpathSync(path.dirname(file)) === parent, '父目录已变化', 'conflict')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const current = fs.fstatSync(fd)
    check(current.ino === st.ino && current.dev === st.dev && fs.realpathSync(path.dirname(file)) === parent,
      '读取时文件已变化', 'conflict')
    const bytes = fs.readFileSync(fd)
    if (!isUtf8(bytes) || bytes.includes(0)) return { entry: { type: 'binary', size: bytes.length }, bytes }
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(bytes.toString())) return { entry: skipped }
    return { entry: textEntry(bytes, st.mode & 0o111 ? 0o755 : 0o644), bytes }
  } finally {
    fs.closeSync(fd)
  }
}

export function ignored(root, names) {
  if (!names.length) return new Set()
  return new Set(git(root, ['check-ignore', '-z', '--stdin'], names.join('\0') + '\0').split('\0').filter(Boolean))
}

export function tracked(root) {
  return new Set(git(root, ['ls-files', '-z', '--cached']).split('\0').filter(allowed))
}

export function validateNames(names) {
  const spellings = new Map()
  for (const name of names) {
    check(allowed(name), '路径无效')
    let prefix = ''
    for (const part of name.split('/')) {
      prefix += '/' + part
      const key = prefix.normalize('NFC').toLowerCase()
      check(!spellings.has(key) || spellings.get(key) === prefix, '文件名存在大小写或编码冲突', 'conflict')
      spellings.set(key, prefix)
    }
  }
}

export function scan(root, known, source = false) {
  const names = new Set(known)
  const selected = new Set()
  function walk(dir) {
    for (const item of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const name = dir ? dir + '/' + item.name : item.name
      if (!allowed(name)) continue
      check(!name.includes('\ufffd'), '文件名编码无效')
      if (!item.isDirectory()) selected.add(name)
      else if (!stat(path.join(root, name, '.git'))) walk(name)
    }
  }
  if (source) {
    const list = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
    check(!list.includes('\ufffd'), '文件名编码无效')
    for (const name of list.split('\0')) if (allowed(name)) selected.add(name)
  } else {
    check(fs.realpathSync(root) === root, '镜像根路径发生变化', 'forbidden')
    walk('')
  }
  for (const name of selected) names.add(name)
  validateNames(names)
  const candidates = source ? [...names].filter(n => !selected.has(n) && parentDir(root, n) !== false) : []
  const ignore = ignored(root, candidates)
  const entries = new Map()
  let bytes = 0
  for (const name of names) {
    let entry
    if (ignore.has(name)) entry = { type: 'ignored' }
    else {
      entry = read(root, name, source).entry
      if (source && entry && !selected.has(name)) entry = skipped
    }
    if (!entry) continue
    if (entry.type === 'text') bytes += entry.size
    entries.set(name, entry)
    check(bytes <= 256 << 20 && entries.size <= 20000, '项目超过 256 MiB 或 20000 个文件')
  }
  return entries
}

export function content(root, name, expected, source = false) {
  const { entry, bytes } = read(root, name, source)
  check(same(entry, expected), '文件已变化，请重新同步：' + name, 'conflict')
  return entry?.type === 'text' ? bytes : null
}

// 逐层创建并校验目录，再用 cwd 固定父目录，避免最后一步被链接重定向。
export function write(root, name, expected, next, bytes) {
  check(!next || next.type === 'symlink' || same(textEntry(bytes, next.mode), next), '内容校验失败')
  const parent = parentDir(root, name, true)
  check(parent && fs.realpathSync(parent) === parent, '禁止穿过链接或嵌套仓库', 'forbidden')
  const file = path.basename(name)
  const cwd = process.cwd()
  const temp = '.kettu-' + randomUUID()
  process.chdir(parent)
  try {
    check(process.cwd() === parent, '父目录已变化', 'conflict')
    if (next?.type === 'symlink') {
      const dest = path.resolve(parent, next.target)
      check(!path.isAbsolute(next.target) && inside(root, dest) && allowed(path.relative(root, dest)) &&
        parentDir(root, path.relative(root, dest)) !== false, '链接目标不安全', 'forbidden')
      if (fs.existsSync(dest)) check(linkTarget(root, path.join(parent, file), next.target), '链接越界', 'forbidden')
      // macOS 的 link() 会跟随源链接，新增链接直接使用排他创建。
      if (!expected) return fs.symlinkSync(next.target, file)
      fs.symlinkSync(next.target, temp)
    } else if (next) {
      fs.writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 })
    }
    try {
      const current = inspect(file, parent).entry
      check(same(current, expected), '写入时文件已变化：' + name, 'conflict')
      if (next?.type === 'text') {
        // 已有文件只变更可执行位，保留源电脑的读写权限。
        const mode = current?.type === 'text' ? (stat(file).mode & 0o666) | (next.mode & 0o111) : next.mode
        fs.chmodSync(temp, mode)
      }
      if (!next) {
        if (current) fs.unlinkSync(file)
      } else if (current) fs.renameSync(temp, file)
      else fs.linkSync(temp, file)
    } finally {
      if (next && stat(temp)) fs.unlinkSync(temp)
    }
  } finally {
    process.chdir(cwd)
  }
}
