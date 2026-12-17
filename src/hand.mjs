import path from 'node:path'
import { check, failure, home } from './state.mjs'
import { allowed, content, gitRoot, ignored, read, scan, textEntry, tracked, write } from './files.mjs'
import { jobRequest } from './jobs.mjs'

const images = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }

export function hand(peer, msg, state) {
  const access = peer.granted
  check(access, '对端没有授予访问权限', 'forbidden')
  // 完全信任时附上本机面板上报的项目列表，供对方「镜像一个项目」时直接选择。
  if (msg.op === 'check') return access.level === 'full' ? { ...access, known: state.known ?? [] } : access
  const full = access.level === 'full'
  const project = access.projects?.find(p => p.root === msg.root)
  check(full || project, '未获该项目授权', 'forbidden')
  const root = gitRoot(msg.root)
  check(full || project.root === root, '授权目录已变化', 'forbidden')
  const { op, files } = msg
  if (op === 'scan') {
    check(Array.isArray(msg.known) && msg.known.length <= 40000)
    return { root, entries: [...scan(root, msg.known, true)], tracked: [...tracked(root)] }
  }
  if (op === 'view') {
    const mimeType = images[path.extname(msg.path).toLowerCase()]
    check(mimeType && allowed(msg.path) && !ignored(root, [msg.path]).size, '图片路径无效', 'forbidden')
    const { entry, bytes } = read(root, msg.path, true)
    check(bytes && entry.size <= 5 << 20, '图片不存在或超过 5 MiB', 'not_found')
    return { type: 'image', data: bytes.toString('base64'), mimeType }
  }
  if (op === 'read' || op === 'write') {
    check(Array.isArray(files) && files.length && files.length <= 512 && files.every(f => allowed(f.path)))
    const names = files.map(f => f.path)
    check(!ignored(root, names).size, '源电脑已忽略该路径', 'forbidden')
    if (op === 'read') {
      let total = 0
      return files.map(f => {
        const bytes = content(root, f.path, f.expected, true)
        total += bytes?.length || 0
        check(total <= 16 << 20, '读取批次过大')
        return bytes?.toString('base64') ?? null
      })
    }
    const indexed = tracked(root)
    // 批内没有异步让出点，同根写请求在助手进程中串行完成。
    let count = 0
    try {
      for (const { path, expected, data, mode } of files) {
        check(!expected || expected.type === 'text', '禁止覆盖二进制或链接', 'forbidden')
        check(data !== null || indexed.has(path), '不能删除未跟踪文件', 'forbidden')
        const bytes = data === null ? null : Buffer.from(data, 'base64')
        write(root, path, expected, bytes && textEntry(bytes, mode), bytes)
        count++
      }
      return { count }
    } catch (e) {
      // 后续文件 CAS 失败时，也要确认并记录已经完成的写入。
      return { count, ...failure(e) }
    }
  }
  check(['exec', 'jobs', 'wait', 'cancel'].includes(op) && /^[a-z0-9-]{8,32}$/.test(msg.mirror))
  check(full || project.exec, '该项目未开放命令执行', 'forbidden')
  return jobRequest({ home, root, peer: peer.id, mirror: msg.mirror }, msg)
}
