import { allowed, check } from './files.mjs'
import { atRoot, load, taskId } from './state.mjs'
import { brain, taskAt } from './brain.mjs'
import { validateJob } from './jobs.mjs'
import { hand } from './hand.mjs'

export const fields = {
  prepare: ['mode'], status: ['task'], diff: ['task', 'paths'], apply: ['task', 'paths', 'review'],
  refresh: ['task'], run: ['task', 'command'],
  exec: ['task', 'command', 'cwd', 'timeoutMs', 'waitMs', 'job'],
  wait: ['task', 'job', 'waitMs', 'stdoutOffset', 'stderrOffset'],
  cancel: ['task', 'job'], jobs: ['task']
}

function validate({ op, ...args }) {
  check(typeof op === 'string' && Object.hasOwn(fields, op) &&
    Object.keys(args).every(k => fields[op].includes(k)), 'invalid arguments')
  if (op === 'prepare') check(['persistent', 'isolated'].includes(args.mode ?? 'isolated'), 'invalid mode')
  if (op === 'apply' || Object.hasOwn(args, 'paths')) {
    check(Array.isArray(args.paths) && args.paths.length && args.paths.every(allowed) &&
      args.paths.length === new Set(args.paths).size, 'invalid paths')
  }
  if (['exec', 'wait', 'cancel'].includes(op)) validateJob({ op, ...args })
  if (op === 'run') check(typeof args.command === 'string', 'command required')
  if (Object.hasOwn(args, 'review')) check(typeof args.review === 'string', 'invalid review')
}

export function dispatch(c, peer, request) {
  validate(request)
  if (request.op !== 'prepare') load(c, taskId(request.task))
  if (c.role === 'brain') return brain(c, peer, request)
  return peer(request)
}

export function remote(c, peer, request) {
  if (c.role === 'brain') return dispatch(c, peer, request)
  if (['exec', 'run'].includes(request.op)) {
    const { files, ...args } = request
    validate(args)
    check(Array.isArray(files), 'mirror required')
  } else if (['wait', 'cancel', 'jobs'].includes(request.op)) validate(request)
  return hand(c, request)
}

export function resolveLocal(config, { cwd, op, args }) {
  check(args && typeof args === 'object' && !Array.isArray(args) && !Object.hasOwn(args, 'op'), 'invalid arguments')
  const request = { op, ...args }
  validate(request)
  atRoot(cwd)
  const matches = []
  for (const c of config.projects) {
    if (op === 'prepare') {
      if (cwd === c.root || cwd === c.controller) matches.push(c)
    } else if (c.role === 'hand') {
      if (cwd === c.root) matches.push(c)
    } else {
      const task = taskAt(c, cwd)
      if (task && !Object.hasOwn(args, 'task')) {
        request.task = task
        matches.push(c)
      }
    }
  }
  check(matches.length === 1, op === 'prepare' ? 'prepare requires project root' : 'wrong cwd or task argument')
  return { c: matches[0], request }
}

export function local(config, peer, msg) {
  const { c, request } = resolveLocal(config, msg)
  return dispatch(c, msg => peer(c, msg), request)
}
