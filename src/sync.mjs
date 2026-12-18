import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { allowed, content, read, same, scan, textEntry, validateNames, write } from './files.mjs'
import { check, failure, home, loadJSON, saveJSON } from './state.mjs'

const dir = m => path.join(home, m.id)
export const forget = m => fs.rmSync(dir(m), { recursive: true, force: true })
const index = m => path.join(dir(m), 'index.json')
const blob = (m, entry) => path.join(dir(m), entry.hash)
// 每次从镜像推送的补丁单独存放，日志只记文件名；按会话查看「这次对话 brain 改了什么」时读取。
const patchFile = (m, id) => path.join(dir(m), 'patches', id + '.json')
export const details = m => loadJSON(index(m))
export const patches = (m, id) => fs.existsSync(patchFile(m, id)) ? loadJSON(patchFile(m, id)) : {}
// 按会话记下每个文件「第一次推送前」和「最后一次推送后」的内容，看这次对话的净变化。
const sessionFile = (m, id) => path.join(dir(m), 'sessions', encodeURIComponent(id) + '.json')
const keptBlob = (m, hash) => path.join(dir(m), 'kept', hash)
const lines = bytes => { const t = bytes.toString(); return t ? t.replace(/\n$/, '').split('\n') : [] }

function keep(m, entry, bytes) {
  if (entry?.type !== 'text') return null
  if (!fs.existsSync(keptBlob(m, entry.hash))) {
    fs.mkdirSync(path.dirname(keptBlob(m, entry.hash)), { recursive: true, mode: 0o700 })
    fs.writeFileSync(keptBlob(m, entry.hash), bytes, { mode: 0o600 })
  }
  return entry.hash
}

// 只算本工具发起的普通推送；冲突处理写回的内容不计入净变化。
function rememberSession(m, id, pushes) {
  const file = sessionFile(m, id)
  const record = fs.existsSync(file) ? loadJSON(file) : { files: {} }
  for (const { path: name, prior, next, bytes } of pushes) {
    if (!(name in record.files)) {
      record.files[name] = { before: keep(m, prior, prior?.type === 'text' ? fs.readFileSync(blob(m, prior)) : null) }
    }
    record.files[name].after = keep(m, next, bytes)
  }
  record.at = Date.now()
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  saveJSON(file, record)
  // 只留最近 100 个会话，删掉不再被引用的内容。
  const all = fs.readdirSync(path.dirname(file)).map(n => path.join(path.dirname(file), n))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
  for (const old of all.slice(100)) fs.rmSync(old, { force: true })
  const used = new Set(all.slice(0, 100).flatMap(f => Object.values(loadJSON(f).files).flatMap(x => [x.before, x.after])))
  const kept = path.dirname(keptBlob(m, 'x'))
  if (fs.existsSync(kept)) for (const hash of fs.readdirSync(kept)) if (!used.has(hash)) fs.rmSync(keptBlob(m, hash), { force: true })
}

// 把 git diff 的输出整理成给人看的样子：去掉文件头，@@ 行只留「第 N 行」，不显示「文件末尾无换行」。
export function pretty(raw) {
  let add = 0, del = 0, hunk = false
  const out = []
  for (const line of String(raw).split('\n')) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (h) {
      hunk = true
      out.push('@@ 第 ' + (h[3] === '0' ? h[1] : h[2]) + ' 行 @@')
      continue
    }
    if (!hunk) {
      if (line.startsWith('mode ') || line === '非文本文件') out.push(line)
      continue
    }
    if (line.startsWith('\\')) continue
    if (line.startsWith('+')) add++
    else if (line.startsWith('-')) del++
    out.push(line)
  }
  return { add, del, text: out.join('\n').replace(/\n+$/, '') }
}

export function sessionDiff(m, id) {
  const file = sessionFile(m, id)
  const record = fs.existsSync(file) ? loadJSON(file) : { files: {} }
  const read = hash => fs.readFileSync(keptBlob(m, hash))
  const files = Object.entries(record.files).sort(([a], [b]) => a.localeCompare(b)).map(([name, { before, after }]) => {
    if (before === after) return { path: name, kind: 'unchanged', add: 0, del: 0, text: '' }
    if (!before && !after) return { path: name, kind: 'unchanged', add: 0, del: 0, text: '' }
    if (!before) {
      const all = lines(read(after))
      return { path: name, kind: 'added', add: all.length, del: 0, more: Math.max(0, all.length - 80),
        text: all.slice(0, 80).map(l => '+' + l).join('\n') }
    }
    if (!after) return { path: name, kind: 'deleted', add: 0, del: lines(read(before)).length, text: '' }
    const result = spawnSync('git', ['diff', '--no-index', '--no-ext-diff', '--no-color', '-U1', '--',
      keptBlob(m, before), keptBlob(m, after)], { encoding: 'utf8', maxBuffer: 48 << 20, cwd: home })
    check([0, 1].includes(result.status), '无法生成差异', 'internal')
    const p = pretty(result.stdout)
    return { path: name, kind: 'modified', ...p, text: p.text.slice(0, 15000) }
  })
  const pushes = details(m).log.filter(e => e.session === id && e.pushed?.length)
    .map(e => ({ at: e.at, trigger: e.trigger, pushed: e.pushed })).slice(0, 50)
  let budget = 200000
  for (const f of files) {
    budget -= f.text.length
    if (budget < 0) f.text = null
  }
  return { files, pushes }
}

// 镜像目录的身份：目录被移走后在原处重建，设备号或 inode 会变。
export const dirId = root => { const s = fs.statSync(root); return s.dev + ':' + s.ino }

// 0.5.3 及以前的镜像里有一个只存同步快照的 .git，确认是本工具建的再删掉。
function dropSnapshotRepo(m) {
  const gitDir = path.join(m.root, '.git')
  if (!fs.lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) return
  const author = spawnSync('git', ['log', '-1', '--format=%an'], { cwd: m.root, encoding: 'utf8' }).stdout?.trim()
  if (author === 'Remote Hand') fs.rmSync(gitDir, { recursive: true, force: true })
}

export function initialize(m) {
  fs.mkdirSync(dir(m), { mode: 0o700 })
  saveJSON(index(m), { base: [], changes: [], log: [] })
}

// 基线中的二进制在镜像侧对应缺失，不能据此删除源文件。
function decide(base, local, hand, tracked) {
  const skip = reason => ({ state: 'notWritten', reason })
  if (local?.type === 'too_large') return skip('too_large')
  if (hand?.type === 'ignored') return local || base ? skip('ignored') : null
  if (['skipped', 'too_large'].includes(hand?.type) || local?.type === 'skipped') return null
  const changed = !same(local, base?.type === 'binary' ? null : base)
  const upstream = !same(hand, base)
  if (!changed && !upstream) return null
  if (changed && upstream && same(local, hand) && local?.type !== 'binary') return { state: 'advance' }
  if (changed && hand?.type === 'binary') return { state: 'conflict' }
  if (changed && local?.type === 'binary') return skip('binary')
  if (changed && (local?.type === 'symlink' || base?.type === 'symlink')) return skip('symlink')
  if (changed && upstream) return { state: 'conflict' }
  if (upstream) return { state: !local && !hand ? 'advance' : 'pull' }
  if (!local && !tracked) return skip('untracked_delete')
  return { state: 'push' }
}

async function compare(m, call, base) {
  // 镜像目录被移走又重建时，空目录不能被视为用户删除了所有文件。
  const id = fs.existsSync(m.root) ? dirId(m.root) : null
  if (id && !m.rootId) {
    dropSnapshotRepo(m)
    m.rootId = id
  }
  check(id && id === m.rootId, '镜像目录已移走或重建，停止同步', 'not_found')
  const local = scan(m.root, base.keys())
  const known = [...new Set([...local.keys(), ...base.keys()])]
  const result = await call({ op: 'scan', known })
  const hand = new Map(result.entries)
  const tracked = new Set(result.tracked)
  const names = [...new Set([...known, ...hand.keys()])].sort()
  validateNames(names)
  const rows = []
  let binary = 0, skipped = 0
  for (const path of names) {
    const h = hand.get(path)
    const b = local.get(path) ?? (base.has(path) ? null : read(m.root, path).entry)
    if (h?.type === 'binary') binary++
    if (['skipped', 'too_large'].includes(h?.type) || b?.type === 'skipped') skipped++
    const action = decide(base.get(path), b, h, tracked.has(path))
    if (action) rows.push({ path, ...action, local: b, hand: h })
  }
  return { rows, binary, skipped, root: result.root, local, hand }
}

// 两边各自未超限，合并后仍可能超限。写入前按实际同步范围核算。
function checkCapacity(entries, rows, direction) {
  let count = entries.size
  let total = 0
  const bytes = entry => entry?.type === 'text' ? entry.size : 0
  for (const entry of entries.values()) total += bytes(entry)
  for (const row of rows) {
    if (row.state !== direction) continue
    const old = entries.get(row.path)
    const next = direction === 'push' ? row.local : row.hand?.type === 'binary' ? null : row.hand
    count += Number(!!next) - Number(!!old)
    total += bytes(next) - bytes(old)
  }
  check(total <= 256 << 20 && count <= 20000, '同步后项目将超过 256 MiB 或 20000 个文件')
}

const change = ({ path, state, reason }) => reason ? { path, state, reason } : { path, state }

export async function status(m, call) {
  const { rows, binary, skipped } = await compare(m, call, new Map(details(m).base))
  return { changes: rows.filter(r => r.state !== 'advance').map(change), binary, skipped }
}

function* batches(rows, side) {
  let files = [], bytes = 0
  for (const row of rows) {
    const n = row[side]?.type === 'text' ? row[side].size : 0
    if (files.length && (bytes + n > 4 << 20 || files.length >= 512)) {
      yield files
      files = []
      bytes = 0
    }
    files.push(row)
    bytes += n
  }
  if (files.length) yield files
}

async function download(call, rows) {
  const data = await call({ op: 'read', files: rows.map(r => ({ path: r.path, expected: r.hand })) })
  return data.map(s => s === null ? null : Buffer.from(s, 'base64'))
}

async function upload(call, files, written) {
  const result = await call({ op: 'write', files: files.map(({ path, hand, next, bytes }) => ({
    path, expected: hand, mode: next?.mode, data: bytes?.toString('base64') ?? null
  })) })
  for (const file of files.slice(0, result.count)) written?.(file)
  check(!result.error, result.error, result.code)
}

async function resolve(m, call, row, args, advance) {
  check(row?.state === 'conflict' && [row.hand, row.local].every(e => !e || e.type === 'text'),
    '只能处理当前有冲突的文本路径', 'conflict')
  const { keep, content: merged } = args
  const { path, local, hand } = row
  check(['mirror', 'hand', 'content'].includes(keep))
  let next, bytes
  if (keep === 'content') {
    check(typeof merged === 'string' && Buffer.from(merged).toString() === merged, '请提供合并文本')
    bytes = Buffer.from(merged)
    next = textEntry(bytes, local?.mode ?? hand.mode)
  } else if (keep === 'mirror') {
    next = local
    bytes = content(m.root, path, local)
  } else {
    next = hand
    bytes = (await download(call, [row]))[0]
  }
  if (keep !== 'hand') await upload(call, [{ ...row, next, bytes }])
  if (keep !== 'mirror') write(m.root, path, local, next, bytes)
  advance(path, next, bytes)
}

export function validateSync({ direction, paths }) {
  check(['pull', 'push', 'both'].includes(direction), '同步方向无效')
  check(paths === undefined || (Array.isArray(paths) && paths.length && paths.every(allowed)), '同步路径无效')
}

export async function sync(m, call, save, { trigger, direction, paths, resolution, session }) {
  const data = details(m)
  const base = new Map(data.base)
  const done = []
  const entry = { id: randomUUID(), at: Date.now(), trigger, direction, session: session ?? m.session ?? null,
    ok: false, error: null, pushed: [], pulled: [], conflicts: [], notWritten: [] }
  const pushedPatches = {}
  const sessionPushes = []
  let patchBudget = 100000
  function advance(name, next, bytes) {
    if (next?.type === 'text' && !fs.existsSync(blob(m, next)))
      fs.writeFileSync(blob(m, next), bytes, { mode: 0o600 })
    if (next) base.set(name, next)
    else base.delete(name)
    done.push(name)
  }
  let error
  try {
    const { rows, binary, skipped, root, local, hand } = await compare(m, call, base)
    m.handRoot = root
    data.changes = rows.filter(r => r.state !== 'advance').map(change)
    m.counts = { push: 0, pull: 0, conflict: 0, notWritten: 0, binary, skipped }
    const selected = rows.filter(r => !paths || paths.some(p => r.path === p || r.path.startsWith(p + '/')))
    if (resolution) {
      const row = selected.find(r => r.path === resolution.path)
      await resolve(m, call, row, resolution, advance)
      if (resolution.keep !== 'hand') entry.pushed.push(row.path)
      if (resolution.keep !== 'mirror') entry.pulled.push(row.path)
    } else {
      if (direction !== 'push') checkCapacity(local, selected, 'pull')
      if (direction !== 'pull') checkCapacity(hand, selected, 'push')
      for (const r of selected) {
        if (r.state === 'conflict') entry.conflicts.push(r.path)
        if (r.state === 'notWritten') entry.notWritten.push(r.path)
        if (r.state === 'advance') advance(r.path, r.hand, content(m.root, r.path, r.local))
      }
      const pulls = selected.filter(r => r.state === 'pull' && direction !== 'push')
      for (const batch of batches(pulls, 'hand')) {
        const bytes = await download(call, batch)
        batch.forEach(({ path, local, hand }, i) => {
          if (hand?.type !== 'binary' || local) {
            write(m.root, path, local, hand?.type === 'binary' ? null : hand, bytes[i])
            entry.pulled.push(path)
          }
          advance(path, hand, bytes[i])
        })
      }
      const pushes = selected.filter(r => r.state === 'push' && direction !== 'pull')
      for (const batch of batches(pushes, 'local')) {
        const files = batch.map(r => ({ ...r, prior: base.get(r.path), next: r.local, bytes: content(m.root, r.path, r.local) }))
        // 推送前源电脑上的内容就是基线（state 为 push 时源电脑没改过），补丁 = 基线 → 推送的内容。
        for (const f of files) {
          if (patchBudget <= 0) break
          const text = patch(m, f.path, '推送后', f.prior, f.next, f.bytes, '推送前', 1).slice(0, 20000)
          pushedPatches[f.path] = text
          patchBudget -= text.length
        }
        await upload(call, files, f => {
          if (entry.session) sessionPushes.push({ path: f.path, prior: f.prior, next: f.next, bytes: f.bytes })
          advance(f.path, f.next, f.bytes)
          entry.pushed.push(f.path)
        })
      }
    }
    entry.ok = true
  } catch (e) {
    error = e
    entry.error = failure(e).error
  }
  // 面板展示比对后仍待处理的路径，已推拉的路径只进日志。
  const synced = new Set(done)
  data.changes = data.changes.filter(r => !synced.has(r.path))
  for (const key of ['push', 'pull', 'conflict', 'notWritten']) m.counts[key] = 0
  for (const row of data.changes) m.counts[row.state]++
  let left = 200
  for (const key of ['conflicts', 'notWritten', 'pushed', 'pulled']) {
    if (entry[key].length > left) entry.truncated = true
    entry[key] = entry[key].slice(0, left)
    left -= entry[key].length
  }
  if (entry.pushed.length) {
    const kept = Object.fromEntries(entry.pushed.filter(p => p in pushedPatches).map(p => [p, pushedPatches[p]]))
    fs.mkdirSync(path.dirname(patchFile(m, entry.id)), { recursive: true, mode: 0o700 })
    saveJSON(patchFile(m, entry.id), kept)
  }
  // 基线里旧内容在本次末尾才删，先把会话需要的推送前内容留下来。
  if (sessionPushes.length) {
    try {
      rememberSession(m, entry.session, sessionPushes)
    } catch (e) {
      console.error('session record failed', e.message)
    }
  }
  data.log.unshift(entry)
  for (const old of data.log.splice(500)) fs.rmSync(patchFile(m, old.id), { force: true })
  const current = new Set([...base.values()].map(f => f.hash))
  const old = new Set(data.base.map(([, f]) => f.hash))
  data.base = [...base]
  saveJSON(index(m), data)
  for (const key of old) if (key && !current.has(key)) fs.rmSync(path.join(dir(m), key), { force: true })
  m.lastSync = { at: entry.at, trigger, direction, ok: entry.ok, error: entry.error }
  m.state = entry.ok ? 'ready' : 'error'
  save()
  if (error) throw error
  return entry
}

function patch(m, name, label, base, next, bytes, from = '基线', context = 3) {
  const header = '--- ' + from + '/' + name + '\n+++ ' + label + '/' + name + '\n'
  if (same(base, next)) return header
  if ([base, next].some(f => f && f.type !== 'text')) return header + '非文本文件\n'
  const result = spawnSync('git', ['diff', '--no-index', '--no-ext-diff', '--no-color', '-U' + context, '--',
    base ? blob(m, base) : '/dev/null', '-'], { input: bytes ?? Buffer.alloc(0), encoding: 'utf8',
    maxBuffer: 48 << 20, cwd: home })
  check([0, 1].includes(result.status), '无法生成差异', 'internal')
  const start = result.stdout.indexOf('@@ ')
  const mode = base && next && base.mode !== next.mode ? 'mode ' + (base?.mode ?? 0).toString(8) +
    ' → ' + (next?.mode ?? 0).toString(8) + '\n' : ''
  return header + mode + (start < 0 ? '' : result.stdout.slice(start))
}

export async function diff(m, call, name) {
  check(allowed(name), '文件路径无效')
  const base = new Map(details(m).base)
  const { rows } = await compare(m, call, base)
  const row = rows.find(r => r.path === name && r.state !== 'advance')
  check(row, '该文件没有待同步差异', 'not_found')
  const local = content(m.root, name, row.local)
  const [hand] = row.hand?.type === 'text' ? await download(call, [row]) : [null]
  const text = patch(m, name, '镜像', base.get(name), row.local, local) + '\n' +
    patch(m, name, '源电脑', base.get(name), row.hand, hand)
  return { path: name, state: row.state, diff: text.slice(0, 20000), ...(text.length > 20000 && { truncated: true }) }
}
