import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { assert } from 'orca/testing'
import { apiFixture } from './test-fixture'

const { parseHTML } = createRequire(import.meta.url)('linkedom') as { parseHTML(html: string): { document: Document } }

test('Web uses only data, requires confirmation, never trusts remote action hints and never resubmits', async () => {
  for (const hostname of ['172.19.0.2', '127.0.0.1', '[::1]']) {
    const { document } = parseHTML(readFileSync(new URL('../index.html', import.meta.url), 'utf8'))
    const id = 'b'.repeat(32)
    const record = { verdict: 'pending', action_id: id, deadline: new Date(Date.now() + 60_000).toISOString() }
    const quality = { ...apiFixture.quality, retractable: [record] }
    const calls: string[] = []
    const context = {
      document, location: { hostname }, setInterval: () => 0,
      fetch: async (url: string, init: RequestInit) => {
        calls.push(`${init.method ?? 'GET'} ${url}`)
        if (init.method === 'POST') {
          assert.deepEqual(JSON.parse(String(init.body)), { action: 'retract', id, confirmed: true })
          assert.equal(init.redirect, 'error')
          quality.retractable = []
          return Response.json({ ok: true, retracted: true })
        }
        return Response.json({ ...apiFixture, quality, retraction_local: true })
      }
    }
    runInNewContext(document.querySelector('script[type="module"]')!.textContent!, context)
    await new Promise(resolve => setImmediate(resolve))
    const buttons = document.querySelectorAll<HTMLButtonElement>('#sessionList button')
    if (hostname === '172.19.0.2') {
      assert.equal(buttons.length, 0)
      assert.match(document.getElementById('actionHint')!.textContent!, /当前只读/)
      continue
    }
    buttons[0].click()
    buttons[1].click()
    assert.equal(buttons[0].hidden, false)
    buttons[0].click()
    assert.deepEqual(calls, ['GET /api/data'])
    buttons[2].click()
    buttons[2].click()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, ['GET /api/data', 'POST /api/data', 'GET /api/data'])
    assert.equal(document.getElementById('actionStatus')!.textContent, '已撤回。')
  }
})

test('Web shows session actions rather than the recent verdict table and escapes reason text', async () => {
  const { document } = parseHTML(readFileSync(new URL('../index.html', import.meta.url), 'utf8'))
  const calls: string[] = []
  const record = {
    verdict: 'covered', adoption: '不予采用', user_turns: 2, assistant_turns: 0,
    reason_label: '本步模型未思考', all_reasons: [{ label: '客户端自动请求<img>' }],
    recorded_at: '2026-12-31T08:35:48Z', judged_at: '2026-12-31T08:35:49Z',
    deadline: '2027-01-01T08:35:48Z'
  }
  const quality = { ...apiFixture.quality, retractable: [record] }
  const context = {
    document, setInterval: () => 0,
    fetch: async (url: string) => {
      calls.push(url)
      return { json: async () => ({ ...apiFixture, quality }) }
    }
  }
  runInNewContext(document.querySelector('script[type="module"]')!.textContent!, context)
  await new Promise(resolve => setImmediate(resolve))
  const sessions = document.getElementById('sessions')!
  assert.deepEqual(calls, ['/api/data'])
  assert.match(sessions.textContent!, /会话操作 · 1 条/)
  assert.match(sessions.textContent!, /不计入判定条数/)
  assert.match(sessions.textContent!, /用户 2 轮 · 助手 0 轮/)
  assert.match(sessions.textContent!, /采用状态：不予采用/)
  assert.match(sessions.textContent!, /不计入原因：本步模型未思考、客户端自动请求<img>/)
  assert.match(sessions.textContent!, /本步录制：\d[\s\S]+结算：\d[\s\S]+冷静期截止：\d/)
  assert.equal(sessions.querySelector('table, img, button'), null)
  quality.retractable = []
  runInNewContext('render(data)', { ...context, data: { ...apiFixture, quality }, render: runInNewContext('render', context) })
  assert.match(sessions.textContent!, /暂无记录/)
})
