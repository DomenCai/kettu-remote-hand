import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))
const dist = path.join(root, 'dist')
const output = path.join(dist, 'remote-hand')
const entries = [
  'plugin.json', 'mcp.json', 'sh.kettu/main.js', 'skills/remote-hand/SKILL.md',
  'RemoteHand.command', 'src/setup.mjs', 'src/pairing.mjs',
  'src/brain.mjs', 'src/config.mjs', 'src/hand.mjs', 'src/jobs.mjs', 'src/panel.mjs', 'src/state.mjs',
  'src/cli.mjs', 'src/mcp.mjs', 'src/project.mjs', 'src/files.mjs', 'src/wire.mjs', 'README.md'
]
fs.mkdirSync(dist, { recursive: true })
if (!fs.lstatSync(dist).isDirectory()) throw Error('unsafe dist')
const staging = fs.mkdtempSync(path.join(dist, 'build-'))
for (const name of entries) {
  const source = path.join(root, name)
  if (!fs.lstatSync(source).isFile() || fs.realpathSync(source) !== source) throw Error('unsafe source')
  fs.mkdirSync(path.dirname(path.join(staging, name)), { recursive: true })
  fs.copyFileSync(source, path.join(staging, name))
}
if (fs.existsSync(output)) {
  const existing = fs.readdirSync(output, { recursive: true })
  if (!fs.lstatSync(output).isDirectory() || existing.some(name =>
    !entries.some(file => file === name || file.startsWith(name + path.sep)))) throw Error('unexpected dist content')
  fs.rmSync(output, { recursive: true })
}
fs.renameSync(staging, output)
console.log(output)
