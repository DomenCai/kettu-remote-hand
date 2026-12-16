import { setup, usage } from './setup.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { check } from './files.mjs'
import { fields } from './project.mjs'
import { config, configure, home, socketPath } from './config.mjs'
import { initialize } from './state.mjs'
import { invoke, listen } from './wire.mjs'

function serve() {
  process.umask(0o077)
  const c = config()
  check(!fs.lstatSync(socketPath, { throwIfNoEntry: false }), 'existing assistant socket, check manually')
  const lock = path.join(home, 'serving')
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
  process.on('exit', () => fs.rmSync(lock, { force: true }))
  for (const project of c.projects) initialize(project)
  listen(c)
}

const [op, ...args] = process.argv.slice(2)
try {
  if (op === '--help' || (op === 'setup' && args[0] === '--help'))
    console.log(usage + '\n旧版离线设置 trust <project> on|off 需先停源电脑助手')
  else if (op === 'setup' || (!op && process.stdin.isTTY)) await setup(args)
  else if (['init', 'bind', 'allow', 'trust', 'auto', 'panel'].includes(op)) console.log(JSON.stringify(configure(op, args)))
  else if (op === 'serve' && !args.length) serve()
  else {
    check(args.length <= 1 && Object.hasOwn(fields, op), usage + '\ninit|bind|allow|trust|auto|panel|serve|prepare|refresh|status|diff|apply|run|exec|wait|cancel|jobs')
    console.log(JSON.stringify(await invoke(op, JSON.parse(args[0] ?? '{}')), null, 2))
  }
} catch (e) {
  console.error(e instanceof SyntaxError ? 'invalid JSON' : e.status ? 'git failed, check repository' : e.message)
  process.exitCode = 1
}
