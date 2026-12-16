import http from 'node:http'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { check } from './files.mjs'
import { load, taskId, tasks } from './state.mjs'
import { jobRequest } from './jobs.mjs'
import { dispatch, fields } from './project.mjs'

export const version = '0.4.0'

export function panel(config, peer, body, answer, pairing) {
  const reviews = new Map()
  const auth = Buffer.from('Bearer ' + config.token)
  async function call(message) {
    const { op, project, ...args } = message
    if (op === 'list') {
      check(Object.keys(message).length === 1)
      return { role: config.role, version, ...pairing.summary(), projects: config.projects.map(c =>
        ({ project: c.project, root: c.root, paired: c.paired, trustedExec: c.trustedExec, tasks: tasks(c) })) }
    }
    if (['invite', 'join', 'probe', 'cancelInvite', 'recover'].includes(op)) return pairing.call(message)
    const c = config.projects.find(c => c.project === project)
    if (c && ['jobs', 'wait', 'cancel'].includes(op)) {
      const keys = op === 'jobs' ? ['task'] : ['task', 'job']
      check(Object.keys(args).length === keys.length && keys.every(k => Object.hasOwn(args, k)), 'invalid arguments')
      load(c, taskId(args.task))
      const request = { op, ...args }
      return c.role === 'hand' ? jobRequest(c, request) : peer(c, request)
    }
    check(c && ['prepare', 'status', 'diff', 'refresh', 'apply'].includes(op), 'project or operation denied')
    const keys = fields[op]
    check(Object.keys(args).length === keys.length && keys.every(k => Object.hasOwn(args, k)), 'invalid arguments')
    if (['diff', 'apply'].includes(op)) check(Array.isArray(args.paths) && args.paths.length === 1, 'one path required')
    const binding = JSON.stringify([project, args.task, args.paths])
    if (op === 'apply') {
      const saved = reviews.get(args.review)
      check(saved && saved.binding === binding && Date.now() < saved.expires, 'missing or stale review')
      reviews.delete(args.review)
      args.review = saved.digest
    }
    const result = await dispatch(c, msg => peer(c, msg), { op, ...args })
    if (op === 'diff') {
      check(!result.changes.some(row => row.patch?.length > 20000), 'preview too large, use CLI')
      const token = randomUUID()
      if (reviews.size >= 256) reviews.delete(reviews.keys().next().value)
      reviews.set(token, { binding, digest: result.review, expires: Date.now() + 300000 })
      result.review = token
    }
    return result
  }
  return http.createServer({ requestTimeout: 30000 }, async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    const supplied = Buffer.from(req.headers.authorization ?? '')
    if (req.method !== 'POST' || req.url !== '/v1' || req.headers.origin ||
      !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '') ||
      supplied.length !== auth.length || !timingSafeEqual(supplied, auth)) {
      res.writeHead(403).end('{"error":"denied"}')
      return
    }
    const timer = setTimeout(() => res.end('{"error":"timeout, check status before retrying"}'), 90000)
    try {
      const data = JSON.parse((await body(req, 16384)).toString())
      const output = JSON.stringify(await answer(call, data))
      if (!res.writableEnded) res.end(Buffer.byteLength(output) > 256 * 1024 ?
        '{"error":"result too large for 256 KiB, use CLI and check status"}' : output)
    } catch {
      if (!res.writableEnded) res.writeHead(400).end('{"error":"invalid or oversized request"}')
    } finally {
      clearTimeout(timer)
    }
  })
}
