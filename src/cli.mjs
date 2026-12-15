import fs from 'node:fs'
import path from 'node:path'
import { check } from './files.mjs'
import { fields, initialize, local, remote } from './project.mjs'
import { home, invoke, transport } from './wire.mjs'

function serve() {
  process.umask(0o077)
  const state = fs.lstatSync(home)
  check(path.isAbsolute(home) && state.isDirectory() && !(state.mode & 0o077) &&
    state.uid === process.getuid(), 'use a private 0700 state directory')
  const c = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'))
  c.home = fs.realpathSync(home)
  for (let dir = c.home; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    check(!fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false }), 'keep credentials outside Git worktrees')
  }
  check(['brain', 'hand'].includes(c.role) && typeof c.project === 'string' &&
    /^[A-Za-z0-9_-]{1,64}$/.test(c.project) && path.isAbsolute(c.root) &&
    [c.port, c.peerPort].every(n => Number.isInteger(n) && n > 0 && n <= 65535) &&
    c.port !== c.peerPort, 'invalid config')
  if (c.controller) c.controller = fs.realpathSync(c.controller)
  if (c.role === 'hand') c.root = fs.realpathSync(c.root)
  check(!c.home.startsWith(c.root + '/') && c.home !== c.root, 'keep config outside project')
  const file = path.join(home, 'pair.key')
  const st = fs.lstatSync(file)
  check(st.isFile() && st.nlink === 1 && st.uid === process.getuid() && !(st.mode & 0o077), 'use a private 0600 pair.key')
  const key = fs.readFileSync(file)
  check(key.length === 32, 'expected 32 random bytes')
  initialize(c)
  const { peer, listen } = transport(c, key)
  listen(msg => local(c, peer, msg), msg => remote(c, peer, msg))
}

const [op, raw, ...rest] = process.argv.slice(2)
try {
  check(!rest.length && (op === 'serve' || Object.hasOwn(fields, op)), 'usage: node src/cli.mjs serve|prepare|status|diff|apply|run [JSON]')
  if (op === 'serve') serve()
  else console.log(JSON.stringify(await invoke(op, JSON.parse(raw ?? '{}')), null, 2))
} catch (e) {
  console.error(e instanceof SyntaxError ? 'invalid JSON' : e.status ? 'git failed, check repository' : e.message)
  process.exitCode = 1
}
