import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

// 同一条流程可用 Node VM 或宿主的 PluginViews 驱动，文件和 HTTP 均走真实助手。
export async function panelFlow({ data, act }, { repo, main }) {
  const home = { view: 'tunnels' }
  async function open(entry, action, row) {
    const reply = await act(entry, action, row)
    assert.ok(reply.open, reply.error)
    return reply.open
  }
  const list = await open(home, 'list')
  const projects = (await data(list)).rows
  assert.equal(projects.length, 2)
  const project = projects.find(r => r.id === 'alpha').actions[0].open
  const hand = repo('alpha'), brain = main('alpha')
  const write = (dir, file, text) => fs.writeFileSync(path.join(dir, file), text)
  const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8')
  const first = await data(project)
  assert.equal(first.actions.find(a => a.primary).id, 'persistent')
  assert.ok((await act(project, 'persistent')).notice)
  const prepare = async mode => {
    const button = (await data(project)).actions.find(a => a.id === 'prepare.' + mode)
    assert.ok(button.confirm)
    return open(project, button.id)
  }
  const stable = await prepare('persistent')
  assert.equal((await data(stable)).fields[1].value, brain)
  write(hand, 'a', 'updated')
  const reused = await prepare('persistent')
  assert.equal(reused.params.task, stable.params.task)
  assert.match((await data(reused)).subtitle, /复用.*刷新/)
  assert.equal(read(brain, 'a'), 'alpha')
  const pulled = await open(reused, 'pull')
  assert.equal((await data(pulled)).rows.length, 0)
  assert.equal(read(brain, 'a'), 'updated')
  write(brain, 'a', 'edit')
  write(brain, 'other', 'not selected')
  const isolated = await prepare('isolated')
  assert.equal((await data(project)).actions.find(a => a.primary).id, 'prepare.persistent')
  const dir = (await data(isolated)).fields[1].value
  assert.equal(read(dir, 'a'), 'updated')
  assert.ok(!fs.existsSync(path.join(dir, 'other')))
  assert.ok((await act(isolated, 'pull')).error)
  assert.ok((await act({ ...stable, params: { ...stable.params, project: 'beta' } }, 'status')).error)
  async function preview() {
    const changes = await open(stable, 'status')
    const row = (await data(changes)).rows.find(row => row.title === 'a')
    const view = await open(changes, 'diff', row.id)
    const detail = await data(view)
    assert.match(detail.body, /-updated/)
    assert.ok(detail.actions[0].confirm.includes('a'))
    return { view, apply: () => act(view, detail.actions[0].id) }
  }
  const stale = await preview()
  write(brain, 'a', 'new edit')
  assert.match((await stale.apply()).error, /过期/)
  assert.equal(read(hand, 'a'), 'updated')
  const confirm = await preview()
  assert.ok((await confirm.apply()).notice)
  assert.ok((await confirm.apply()).error)
  assert.equal(read(hand, 'a'), 'new edit')
  assert.ok(!fs.existsSync(path.join(hand, 'other')))
  assert.equal(read(repo('beta'), 'a'), 'beta')
  const after = await data(confirm.view)
  assert.equal(after.actions.length, 1)
  assert.equal(after.actions[0].id, 'status')
  assert.ok(!after.body)
  const status = await open(confirm.view, after.actions[0].id)
  const rows = (await data(status)).rows
  assert.equal(rows.length, 1)
  assert.equal(rows[0].title, 'other')
  for (const size of [20001, 270000]) {
    write(brain, 'other', 'x'.repeat(size))
    const result = await act(status, 'diff', rows[0].id)
    assert.match(result.error, /过大/)
    assert.ok(!result.open)
  }
  assert.ok(!fs.existsSync(path.join(hand, 'other')))
  const long = ['d'.repeat(140), 'e'.repeat(140), 'f'.repeat(140)].join('/')
  fs.mkdirSync(path.join(dir, long), { recursive: true })
  write(dir, long + '/long', 'new')
  const longStatus = await open(isolated, 'status')
  const longRow = (await data(longStatus)).rows.find(row => row.title + row.subtitle === long + '/long')
  assert.match((await act(longStatus, 'diff', longRow.id)).error, /过大/)
  for (let i = 0; i < 205; i++) write(dir, 'page-' + i, 'file ' + i)
  const page1 = await data(await open(isolated, 'status'))
  assert.equal(page1.rows.length, 100)
  const page2 = await data(page1.actions.find(a => a.label === '下一页').open)
  const page3 = page2.actions.find(a => a.label === '下一页').open
  const last = (await data(page3)).rows.at(-1)
  const lastPreview = await data(await open(page3, 'diff', last.id))
  assert.equal(lastPreview.fields[1].value, last.title)
  assert.ok(lastPreview.body.includes('+++ b/' + last.title))
  // 即使每个文件都很小，序列化后的状态清单也会超过宿主的 256 KiB 限额。
  for (let i = 0; i < 650; i++) write(dir, long + '/' + i, 'x')
  assert.match((await act(isolated, 'status')).error, /过大/)
  assert.ok((await act(home, 'close')).notice)
  assert.ok((await act(home, 'list')).error)
  assert.ok((await act(stable, 'status')).error)
  assert.match((await data(home)).text, /已暂停/)
  assert.ok((await act(home, 'connect')).notice)
}
