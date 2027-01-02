import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { createServer, type RequestListener } from 'node:http'
import { networkInterfaces } from 'node:os'
import { promisify } from 'node:util'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { ADDRESS_KEY, BIND_HOST_KEY, DEFAULT_ADDRESS } from './address'
import { openCredentials } from './credentials'
import { toSnapshot } from './dashboard'
import { apiFixture, fixtureOnly, snapshotFixture } from './test-fixture'

test('worker refuses remote, stale and repeated operations; posts only an opaque local id to data', async () => {
  const original = globalThis.fetch
  const id = 'a'.repeat(32)
  const record = { action_id: id, verdict: 'pass', deadline: Date.now() + 60_000, retract_token: fixtureOnly }
  const quality = { ...apiFixture.quality, retractable: [record] }
  const extraId = 'b'.repeat(32)
  const primary = { ...apiFixture, retraction_local: true, quality }
  const extra = { ...primary, quality: { ...quality, retractable: [{ ...record, action_id: extraId }] } }
  try {
    for (const address of [DEFAULT_ADDRESS, 'http://127.0.0.1:8765', 'http://[::1]:8765']) {
      const worker = await mountWorker(main, { host: mockHost({ storage: { [ADDRESS_KEY]: address } }) })
      const posts: string[] = []
      globalThis.fetch = async (url, init) => {
        assert.equal(String(url), `${address}/api/data`)
        if (init?.method === 'POST') {
          posts.push(String(init.body))
          assert.equal(init.redirect, 'error')
          return Response.json({ ok: true, retracted: true, private: fixtureOnly })
        }
        return Response.json({ ...primary, accounts: [primary, extra] })
      }
      try {
        const input = { address, id, confirmed: true } as const
        const read = await worker.request('dashboard.read')
        assert.equal(JSON.stringify(read).includes(fixtureOnly), false)
        const local = address !== DEFAULT_ADDRESS && process.platform !== 'win32'
        assert.equal(JSON.stringify(read).includes(id), local)
        assert.equal(JSON.stringify(read).includes(extraId), false)
        assert.equal((await worker.request('dashboard.retract', { ...input, id: extraId })).ok, false)
        const reply = await worker.request('dashboard.retract', input)
        assert.deepEqual(reply, local ? { ok: true } : { ok: false, error: 'denied' })
        assert.equal((await worker.request('dashboard.retract', input)).ok, false)
        assert.deepEqual(posts.map(value => JSON.parse(value)), local ? [{ action: 'retract', id, confirmed: true }] : [])
        assert.deepEqual(worker.logs, [])
      } finally {
        await worker.deactivate()
      }
    }
  } finally {
    globalThis.fetch = original
  }
})
import { mountFrame } from './test-panel'
import * as main from './worker'

const exec = promisify(execFile)

test('reads only hostdzire quality data and renders no gateway after opening and refreshing', async () => {
  const originalFetch = globalThis.fetch
  const calls: string[] = []
  const host = mockHost()
  globalThis.fetch = async url => {
    calls.push(String(url))
    return Response.json(apiFixture)
  }
  const worker = await mountWorker(main, { host })
  let view: Awaited<ReturnType<typeof mountFrame>> | undefined
  try {
    assert.equal(DEFAULT_ADDRESS, 'http://172.19.0.2:8765')
    view = await mountFrame(host)
    await view.press({ text: '刷新' })
    assert.deepEqual(calls, [`${DEFAULT_ADDRESS}/api/data`, `${DEFAULT_ADDRESS}/api/data`])
    assert.match(view.tree(), /今日消费/)
    assert.ok(!/原因统计|达到质量要求/.test(view.tree()))
    assert.match(view.tree(), /导入账号/)
    assert.match(view.tree(), /并发档位/)
    assert.ok(!/agent2api|路由|网关/.test(view.tree()))
    assert.equal(view.document.querySelector('#graph'), null)
    assert.equal(view.document.querySelector('#routes'), null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(worker.logs, [])
  } finally {
    await view?.unmount()
    await worker.deactivate()
    globalThis.fetch = originalFetch
  }
})

test('renders masked accounts, a cold pause and independent recovery using only dashboard reads', async () => {
  const originalFetch = globalThis.fetch
  const calls: string[] = []
  const active = { state: 'active' }
  const paused = { state: 'paused', reason: 'rate_limited', resume_at: 1800000000, resume_source: 'retry_after' }
  const first = { ok: false, username_prefix: '山河🌟示例', polling: paused, error: fixtureOnly }
  const other = {
    ok: true, username_prefix: 'abc-private', polling: active, pass_rate_pct: 90, concurrency: 3,
    today_cost_usd: 1.2, username: fixtureOnly, extra: fixtureOnly
  }
  let payload: unknown = { ...first, accounts: [first, other] }
  const host = mockHost()
  globalThis.fetch = async url => {
    calls.push(String(url))
    return Response.json(payload)
  }
  const worker = await mountWorker(main, { host })
  let view: Awaited<ReturnType<typeof mountFrame>> | undefined
  try {
    const snapshot = toSnapshot(payload)
    assert.equal(snapshot?.accounts?.[0].resumeAt, 1800000000000)
    assert.equal(snapshot?.accounts?.[1].resumeAt, null)
    assert.equal(JSON.stringify(snapshot).includes(fixtureOnly), false)
    view = await mountFrame(host)
    const tree = view.tree()
    assert.match(tree, /主账号 · 山河🌟…/)
    assert.match(tree, /账号 2 · abc…/)
    assert.match(tree, /限流 · 退避重试中/)
    assert.match(tree, /下次重试：.*Retry-After/)
    assert.ok(!/暂停轮询|北京时间零点|额度用尽/.test(tree))
    assert.match(tree, /暂无快照/)
    assert.match(tree, /轮询正常 · 未限流/)
    assert.match(tree, /通过率 90% · 并发 3 · 今日 \$1.2000/)
    assert.ok(!/示例|abc-private|质量通过率|agent2api|网关/.test(tree))
    payload = { ...apiFixture, accounts: [{ ...first, ok: true, polling: active }, { ...other, cached: true, polling: paused }] }
    await view.press({ text: '刷新' })
    assert.match(view.tree(), /上次缓存/)
    assert.match(view.tree(), /质量通过率/)
    assert.match(view.tree(), /今日消费/)
    payload = { ...apiFixture, accounts: [{ ...first, ok: true, polling: active }, other] }
    await view.press({ text: '刷新' })
    assert.ok(!/退避重试中|下次重试|上次缓存/.test(view.tree()))
    assert.deepEqual(calls, Array(3).fill(`${DEFAULT_ADDRESS}/api/data`))
    assert.deepEqual(view.errors, [])
  } finally {
    await view?.unmount()
    await worker.deactivate()
    globalThis.fetch = originalFetch
  }
})

test('stacks all eight details, keeps extra sessions read-only and preserves collapse by account', async () => {
  const active = { state: 'active' }
  const session = { ...apiFixture.quality.recent[0], deadline: Date.now() + 60_000, action_id: 'a'.repeat(32) }
  const primary = {
    ...apiFixture, username_prefix: 'abc', polling: active, retraction_local: true,
    quality: { ...apiFixture.quality, retractable: [session] }
  }
  const extra = Array.from({ length: 8 }, (_, i) => ({
    ...primary, account_id: String(i + 1).repeat(24), username_prefix: `名${i + 1}`,
    today_cost_usd: 10 + i, cached: true, polling: { state: 'paused', reason: 'rate_limited' },
    account_tier: { name: 'B 档', benefits: ['优先排队'], internal: fixtureOnly },
    quota_notice: { title: '额度提示', recovery: '等待恢复', internal: fixtureOnly },
    quality: {
      summary: { ...apiFixture.quality.summary, pass_rate_pct: 75, passed: 6 },
      reason_counts: apiFixture.quality.reason_counts,
      retractable: Array(23).fill({ ...session, adoption: '已采用' })
    },
    status: { standing: { parallel: 4, pending: 1 } }, accounts: [primary]
  }))
  let rows = [primary, ...extra]
  const snapshot = () => toSnapshot({ ...rows[0], accounts: rows }, true)!
  assert.equal(snapshot().accounts?.length, 8)
  assert.equal(JSON.stringify(snapshot()).includes(fixtureOnly), false)
  const view = await mountFrame(mockHost({ requests: {
    'dashboard.read': () => ({ ok: true, snapshot: snapshot() })
  } }))
  try {
    const blocks = view.document.querySelectorAll('.account')
    assert.equal(blocks.length, 8)
    assert.equal(blocks[0].querySelector('h1')?.textContent, '87.5%')
    assert.equal(blocks[0].querySelectorAll('article').length, 1)
    assert.equal(blocks[0].querySelector('.retract button')?.textContent, '撤回')
    for (let i = 1; i < blocks.length; i++) {
      const block = blocks[i]
      assert.equal(block.querySelector('h1')?.textContent, '75%')
      assert.equal(block.querySelectorAll('article').length, 20)
      assert.equal(block.querySelector('button'), null)
      assert.ok(block.textContent?.includes(`名${i}…`))
      assert.ok(block.textContent?.includes(`$${9 + i}.0000`))
      for (const label of ['退避重试中', '上次缓存', '并发档位 4', '附加账号 · 只读', '已采用',
        '账号档位 · B 档', '优先排队', '额度提示', '等待恢复']) assert.ok(block.textContent?.includes(label))
    }
    assert.ok(!/原因统计|达到质量要求/.test(view.tree()))
    blocks[1].querySelector('details')!.removeAttribute('open')
    rows = [{ ...primary, ok: false }, extra[1], extra[0]]
    await view.press({ text: '刷新' })
    const refreshed = view.document.querySelectorAll('.account')
    assert.equal(refreshed[0].querySelector('details'), null)
    assert.ok(refreshed[1].querySelector('details[open]'))
    assert.ok(refreshed[2].querySelector('details:not([open])'))
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('accepts standalone legacy polling without a snapshot and ignores untrusted labels', () => {
  const snapshot = toSnapshot({ ok: false, username: fixtureOnly, polling: {
    state: 'paused', reason: 'rate_limited', resume_at: 'bad date', resume_source: fixtureOnly
  } })
  assert.equal(snapshot?.accounts?.[0].limited, true)
  assert.equal(snapshot?.accounts?.[0].resumeAt, null)
  assert.equal(snapshot?.accounts?.[0].resumeSource, null)
  assert.equal(snapshot?.accounts?.[0].prefix, null)
  assert.equal(JSON.stringify(snapshot).includes(fixtureOnly), false)
})

test('keeps only dashboard fields, drops aggregate reasons and normalizes timestamps', () => {
  const snapshot = toSnapshot(apiFixture)
  assert.deepEqual(snapshot, snapshotFixture)
  assert.equal(JSON.stringify(snapshot).includes(fixtureOnly), false)
})

test('handles absent and invalid spending values from remote dashboards', () => {
  for (const cost of [undefined, null, '1.25', Infinity, -1]) {
    assert.equal(toSnapshot({ ...apiFixture, today_cost_usd: cost })?.todayCostUsd, null)
  }
  assert.equal(toSnapshot({ ...apiFixture, today_cost_usd: 0 })?.todayCostUsd, 0)
})

test('preserves zero values and accepts quality standing when summary is absent', () => {
  const snapshot = toSnapshot({
    ok: true,
    fetched_at: 'invalid timestamp',
    cached: 'false',
    quality: {
      standing: { pass_rate: 0, judged: 0, pending: 0, suspended: true },
      recent: [null, { verdict: 'pending', user_turns: 0, assistant_turns: -1, reason_code: 'too_short' }]
    }
  })
  assert.equal(snapshot?.passRate, 0)
  assert.equal(snapshot?.judged, 0)
  assert.equal(snapshot?.pending, 0)
  assert.equal(snapshot?.suspended, true)
  assert.equal(snapshot?.fetchedAt, null)
  assert.equal(snapshot?.cached, null)
  assert.deepEqual(snapshot?.recent, [{
    verdict: 'pending',
    userTurns: 0,
    assistantTurns: null,
    reason: 'too_short',
    reasonHint: null,
    adoption: null,
    judgedAt: null,
    recordedAt: null,
    deadline: null
  }])
  assert.equal(toSnapshot({ ok: false, quality: apiFixture.quality }), null)
  assert.equal(toSnapshot({ ok: true }), null)
})

test('uses the complete ordered session list, including excluded steps and an empty list', () => {
  const session = {
    verdict: 'excluded', user_turns: 2, assistant_turns: 0, adoption: '不予采用',
    reason_label: '本步模型未思考', all_reasons: [{ label: '本步模型未思考' }, { label: '客户端自动请求' }],
    recorded_at: '2026-12-31T08:35:48Z', judged_at: '2026-12-31T08:35:49Z',
    deadline: '2027-01-01T08:35:48Z', retract_token: fixtureOnly
  }
  const quality = { ...apiFixture.quality, recent_all: apiFixture.quality.recent, retractable: [session, { verdict: 'pending' }] }
  const snapshot = toSnapshot({ ...apiFixture, quality })
  assert.deepEqual(snapshot?.recent.map(entry => entry.verdict), ['covered', 'pending'])
  assert.equal(snapshot?.recent[0].reason, '本步模型未思考、客户端自动请求')
  assert.equal(snapshot?.recent[0].deadline, Date.parse(session.deadline))
  assert.equal(JSON.stringify(snapshot).includes(fixtureOnly), false)
  assert.deepEqual(toSnapshot({ ...apiFixture, quality: { ...quality, retractable: [] } })?.recent, [])
})

test('prefers recent_all with pending records in order and falls back to recent', () => {
  const passRecord = {
    verdict: 'pass', user_turns: 3, assistant_turns: 58,
    reason_label: '', reason_hint: '', adoption: '冷静期内',
    judged_at: '2026-12-31T08:49:42Z', recorded_at: '2026-12-31T08:49:42Z',
    retract_token: fixtureOnly
  }
  const pendingRecord = {
    verdict: 'pending', user_turns: 2, assistant_turns: 13,
    reason_code: 'short_trajectory', reason_label: '助手回复轮数不足',
    reason_hint: '当前有效历史助手消息为 13 轮，至少需要 15 轮。',
    adoption: '冷静期内', judged_at: '', recorded_at: '2026-12-31T08:35:48Z',
    pre_retract_status: 'pending', retract_token: fixtureOnly
  }
  const olderRecord = {
    verdict: 'pass', user_turns: 3, assistant_turns: 46,
    reason_label: '', adoption: '冷静期内',
    judged_at: '2026-12-31T08:29:01Z', recorded_at: '2026-12-31T08:29:00Z'
  }
  const snapshot = toSnapshot({
    ...apiFixture,
    quality: {
      ...apiFixture.quality,
      recent: [passRecord, olderRecord],
      recent_all: [passRecord, pendingRecord, olderRecord]
    }
  })
  assert.equal(snapshot?.recent.length, 3)
  assert.deepEqual(snapshot?.recent.map(item => item.verdict), ['pass', 'pending', 'pass'])
  assert.deepEqual(snapshot?.recent[1], {
    verdict: 'pending', userTurns: 2, assistantTurns: 13,
    reason: '助手回复轮数不足', reasonHint: '当前有效历史助手消息为 13 轮，至少需要 15 轮。',
    adoption: '冷静期内', judgedAt: null, recordedAt: Date.parse('2026-12-31T08:35:48Z'), deadline: null
  })
  assert.equal(JSON.stringify(snapshot).includes(fixtureOnly), false)

  const fallback = toSnapshot({
    ...apiFixture,
    quality: { ...apiFixture.quality, recent: [passRecord], recent_all: 'invalid' }
  })
  assert.equal(fallback?.recent.length, 1)
  assert.equal(fallback?.recent[0].verdict, 'pass')
  assert.equal(fallback?.recent[0].reasonHint, null)

  const empty = toSnapshot({ ...apiFixture, quality: { ...apiFixture.quality, recent_all: [] } })
  assert.deepEqual(empty?.recent, [])
})

test('maps covered verdict to covered while keeping truly unknown verdicts as unknown', () => {
  const snapshot = toSnapshot({
    ...apiFixture,
    quality: {
      ...apiFixture.quality,
      recent_all: [
        {
          verdict: 'covered', user_turns: 5, assistant_turns: 62,
          reason_code: 'copyleft_license', reason_label: '开源许可限制，不予采用',
          reason_hint: '检测到受许可约束的代码，本次不计入通过率。',
          adoption: '冷静期内', judged_at: '2026-12-31T05:35:50Z', recorded_at: '2026-12-31T05:35:49Z',
          pre_retract_status: 'covered', retract_token: 'example-token'
        },
        { verdict: 'future_verdict', recorded_at: '2026-12-31T05:00:00Z' }
      ]
    }
  })
  assert.deepEqual(snapshot?.recent[0], {
    verdict: 'covered', userTurns: 5, assistantTurns: 62,
    reason: '开源许可限制，不予采用', reasonHint: '检测到受许可约束的代码，本次不计入通过率。',
    adoption: '冷静期内', judgedAt: Date.parse('2026-12-31T05:35:50Z'), recordedAt: Date.parse('2026-12-31T05:35:49Z'), deadline: null
  })
  assert.equal(snapshot?.recent[1].verdict, 'unknown')
  assert.equal(JSON.stringify(snapshot).includes('example-token'), false)
})

test('worker reads the default endpoint without credentials, redirects or duplicate concurrent requests', async () => {
  const originalFetch = globalThis.fetch
  const worker = await mountWorker(main)
  const calls: { url: string; init: RequestInit | undefined }[] = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return Response.json(apiFixture)
  }
  try {
    const replies = await Promise.all([worker.request('dashboard.read'), worker.request('dashboard.read')])
    for (const reply of replies) assert.deepEqual(reply, { ok: true, snapshot: snapshotFixture })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, `${DEFAULT_ADDRESS}/api/data`)
    assert.equal(calls[0].init?.method, 'GET')
    assert.equal(calls[0].init?.credentials, 'omit')
    assert.equal(calls[0].init?.redirect, 'error')
    assert.equal(calls[0].init?.headers, undefined)
    assert.deepEqual(worker.logs, [])
  } finally {
    globalThis.fetch = originalFetch
    await worker.deactivate()
  }
})

test('worker reports fixed errors and releases a failed request for retry', async () => {
  const originalFetch = globalThis.fetch
  const address = 'https://remote.example:8765'
  const worker = await mountWorker(main, { host: mockHost({ storage: { [ADDRESS_KEY]: address } }) })
  const calls: string[] = []
  try {
    globalThis.fetch = async url => {
      calls.push(String(url))
      throw new Error(fixtureOnly)
    }
    assert.deepEqual(await worker.request('dashboard.read'), { ok: false, error: 'unavailable' })
    assert.deepEqual(
      await worker.request('dashboard.saveToken', { address, token: fixtureOnly }),
      { ok: false, error: 'remote' }
    )
    assert.deepEqual(calls, [`${address}/api/data`])
    globalThis.fetch = async () => new Response(fixtureOnly, { status: 503 })
    assert.deepEqual(await worker.request('dashboard.read'), { ok: false, error: 'http' })
    globalThis.fetch = async () => new Response(fixtureOnly)
    assert.deepEqual(await worker.request('dashboard.read'), { ok: false, error: 'invalid' })
    assert.deepEqual(worker.logs, [])
  } finally {
    globalThis.fetch = originalFetch
    await worker.deactivate()
  }
})

test('distinguishes missing and expired tokens and returns only a boolean after a local save', async () => {
  const originalFetch = globalThis.fetch
  const worker = await mountWorker(main, { host: mockHost({ storage: { [ADDRESS_KEY]: 'http://127.0.0.1:8765' } }) })
  let data = { ok: false, need_token: true, error: fixtureOnly }
  const token = JSON.stringify({ auth_token: fixtureOnly, userAgent: 'synthetic-browser' })
  try {
    globalThis.fetch = async (url, init) => {
      if (init?.method === 'POST') {
        assert.equal(String(url), `http://127.0.0.1:8765/api/data`)
        assert.equal(init?.redirect, 'error')
        assert.deepEqual(JSON.parse(String(init?.body)), { action: 'save', token })
        return Response.json(apiFixture)
      }
      return Response.json(data)
    }
    assert.deepEqual(await worker.request('dashboard.read'), { ok: false, error: 'need_token' })
    data = { ok: false, need_token: false, error: `Token 已失效: ${fixtureOnly}` }
    assert.deepEqual(await worker.request('dashboard.read'), { ok: false, error: 'need_token' })
    assert.deepEqual(
      await worker.request('dashboard.saveToken', { address: 'http://127.0.0.1:8765', token }),
      { ok: true, tokenConfigured: true }
    )
    assert.deepEqual(worker.host.data().secrets, {})
    assert.deepEqual(worker.logs, [])
  } finally {
    globalThis.fetch = originalFetch
    await worker.deactivate()
  }
})

async function listen(handler?: RequestListener) {
  const service = createServer(handler)
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  const address = service.address()
  if (!address || typeof address === 'string') throw new Error('Missing test port')
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => service.close(error => error ? reject(error) : resolve()))
  }
}

test('deactivation leaves an existing loopback service running', async () => {
  const service = await listen((_, res) => res.end(JSON.stringify(apiFixture)))
  const worker = await mountWorker(main, { host: mockHost({ storage: { [ADDRESS_KEY]: service.origin } }) })
  try {
    assert.deepEqual(await worker.request('dashboard.read'), { ok: true, snapshot: snapshotFixture })
    await worker.deactivate()
    const response = await fetch(`${service.origin}/api/data`)
    assert.equal(response.ok, true)
    await response.body?.cancel()
  } finally {
    await worker.deactivate()
    await service.close()
  }
})

test('launches the bundled Python on an unused IPv4 loopback port and cleans it up', async () => {
  const port = await listen()
  await port.close()
  const dataUrl = `${port.origin}/api/data`
  const inheritedToken = process.env.PIRTEN_TOKEN
  delete process.env.PIRTEN_TOKEN
  const worker = await mountWorker(main, { host: mockHost({ storage: { [ADDRESS_KEY]: port.origin } }) })
  try {
    await assert.rejects(fetch(dataUrl))
    assert.deepEqual(await worker.request('dashboard.read'), { ok: false, error: 'need_token' })
    const response = await fetch(dataUrl)
    assert.equal(response.ok, true)
    assert.equal((await response.json()).need_token, true)
    const unauthorized = await fetch(`${port.origin}/api/token`, { method: 'POST' })
    assert.equal(unauthorized.status, 403)
    await unauthorized.body?.cancel()
    await worker.deactivate()
    await assert.rejects(fetch(dataUrl))
  } finally {
    await worker.deactivate()
    if (inheritedToken !== undefined) process.env.PIRTEN_TOKEN = inheritedToken
  }
})

function firstNonLoopbackIPv4(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) return entry.address
    }
  }
}

test('launches on 0.0.0.0, keeps the worker origin on loopback, and protects token writes', async () => {
  const port = await listen()
  await port.close()
  const host = mockHost({ storage: { [ADDRESS_KEY]: port.origin, [BIND_HOST_KEY]: '0.0.0.0' } })
  const inheritedToken = process.env.PIRTEN_TOKEN
  delete process.env.PIRTEN_TOKEN
  const worker = await mountWorker(main, { host })
  try {
    assert.deepEqual(await worker.request('dashboard.read'), { ok: false, error: 'need_token' })
    if (process.platform === 'linux') {
      const { stdout } = await exec('ss', ['-ltnp'])
      assert.match(stdout, new RegExp(`0\\.0\\.0\\.0:${new URL(port.origin).port}\\b`))
    }
    const networkHost = firstNonLoopbackIPv4() ?? '127.0.0.1'
    const networkOrigin = `http://${networkHost}:${new URL(port.origin).port}`
    const response = await fetch(`${networkOrigin}/api/data`)
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal('worker_credentials' in payload, false)
    const unauthorized = await fetch(`${networkOrigin}/api/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'synthetic' })
    })
    assert.equal(unauthorized.status, 403)
    await unauthorized.body?.cancel()
  } finally {
    await worker.deactivate()
    if (inheritedToken !== undefined) process.env.PIRTEN_TOKEN = inheritedToken
    if (process.platform === 'linux') {
      const { stdout } = await exec('ss', ['-ltnp'])
      assert.equal(new RegExp(`0\\.0\\.0\\.0:${new URL(port.origin).port}\\b`).test(stdout), false)
    }
  }
})

test('uses a configured non-loopback IPv4 origin and restarts its owned server when the bind host changes', async () => {
  const bindHost = firstNonLoopbackIPv4()
  if (!bindHost) return
  const port = await listen()
  await port.close()
  const host = mockHost({ storage: { [ADDRESS_KEY]: port.origin, [BIND_HOST_KEY]: bindHost } })
  const inheritedToken = process.env.PIRTEN_TOKEN
  delete process.env.PIRTEN_TOKEN
  const worker = await mountWorker(main, { host })
  const originalFetch = globalThis.fetch
  const healthPids: number[] = []
  const dataOrigins: string[] = []
  globalThis.fetch = async (url, init) => {
    const response = await originalFetch(url, init)
    if (new Headers(init?.headers).has('X-Dashboard-Probe')) {
      const body = await response.clone().json() as { pid?: number }
      if (typeof body.pid === 'number') healthPids.push(body.pid)
    } else if (String(url).endsWith('/api/data')) dataOrigins.push(new URL(String(url)).origin)
    return response
  }
  let view: Awaited<ReturnType<typeof mountFrame>> | undefined
  try {
    view = await mountFrame(host)
    await view.toggle({ type: 'Collapsible', label: '看板地址' })
    await view.type({ label: '本地服务监听地址' }, '0.0.0.0')
    await view.press({ text: '保存监听地址' })
    assert.ok(healthPids.length >= 2)
    assert.notEqual(healthPids[0], healthPids.at(-1))
    assert.deepEqual(dataOrigins, [port.origin.replace('127.0.0.1', bindHost), port.origin])
  } finally {
    await view?.unmount()
    globalThis.fetch = originalFetch
    await worker.deactivate()
    if (inheritedToken !== undefined) process.env.PIRTEN_TOKEN = inheritedToken
  }
})

test('reads a non-loopback bound service via loopback address and recovers without restarting it', async () => {
  const bindHost = firstNonLoopbackIPv4()
  if (!bindHost) return
  const port = await listen()
  await port.close()
  const host = mockHost({ storage: { [ADDRESS_KEY]: port.origin, [BIND_HOST_KEY]: bindHost } })
  const worker = await mountWorker(main, { host })
  try {
    const read = await worker.request('dashboard.read')
    assert.deepEqual(read, { ok: false, error: 'need_token' })
    // Second read must keep using the same process rather than restarting on origin mismatch.
    const again = await worker.request('dashboard.read')
    assert.deepEqual(again, { ok: false, error: 'need_token' })
  } finally {
    await worker.deactivate()
  }
})

test('prefers secrets for managed credentials and migrates the storage fallback when available', async () => {
  const key = 'pirtenCredentials'
  const record = { auth_token: fixtureOnly }
  const host = mockHost({ results: { 'secrets.protection': { status: 'unavailable' } } })
  const worker = await mountWorker({
    default: async orca => {
      const credentials = await openCredentials(orca)
      await credentials.save(record)
    }
  }, { host })
  await worker.deactivate()
  assert.deepEqual(host.data().secrets, {})
  assert.equal(host.data().storage[key], JSON.stringify(record))

  const protectedHost = mockHost({
    results: { 'secrets.protection': { status: 'os-keyring' } },
    storage: { [key]: JSON.stringify(record) }
  })
  const reopened = await mountWorker({
    default: async orca => {
      const credentials = await openCredentials(orca)
      assert.equal(credentials.value, JSON.stringify(record))
    }
  }, { host: protectedHost })
  await reopened.deactivate()
  assert.equal(protectedHost.data().secrets[key], JSON.stringify(record))
  assert.equal(protectedHost.data().storage[key], undefined)
})

const accountDocument = JSON.stringify({ auth_token: fixtureOnly, username: 'example-account' })

test('imports pasted and uploaded JSON through the worker without echoing or retaining account contents', async () => {
  const original = globalThis.fetch
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const content = accountDocument
  const calls: string[] = []
  let view: Awaited<ReturnType<typeof mountFrame>> | undefined
  let reads = 0
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'GET') {
      reads++
      return Response.json(apiFixture)
    }
    assert.equal(String(url), `${DEFAULT_ADDRESS}/api/accounts/import`)
    assert.equal(init?.method, 'POST')
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    calls.push(String(init.body))
    const valid = init.body === content
    return Response.json({ ok: valid, raw: fixtureOnly }, { status: valid ? 201 : 400 })
  }
  try {
    view = await mountFrame(host)
    await view.toggle({ type: 'Collapsible', label: '导入账号' })
    const text = view.document.querySelector<HTMLInputElement>('#accountText')!
    const file = view.document.querySelector<HTMLInputElement>('#accountFile')!
    assert.equal(text.type, 'password')
    assert.equal(file.type, 'file')
    await view.type({ label: '粘贴账号 JSON' }, content)
    await view.press({ text: '确认导入' })
    assert.equal(text.value, '')
    assert.match(view.tree(), /已新增账号/)
    for (const value of [content, fixtureOnly, '{}', 'x'.repeat(16385), new Uint8Array([0xff])]) {
      Object.defineProperty(file, 'files', { value: [new Blob([value])], configurable: true })
      await view.press({ text: '确认导入' })
      assert.equal(file.value, '')
      assert.match(view.tree(), value === content ? /已新增账号/ : /有效的账号 JSON/)
      assert.ok(!view.tree().includes(fixtureOnly))
    }
    await view.type({ label: '粘贴账号 JSON' }, content)
    Object.defineProperty(file, 'files', { value: [new Blob([content])], configurable: true })
    await view.press({ text: '确认导入' })
    assert.match(view.tree(), /有效的账号 JSON/)
    assert.equal(text.value, '')
    assert.deepEqual(calls, [content, content])
    assert.equal(reads, 3)
    assert.ok(!JSON.stringify(host.data().storage).includes(fixtureOnly))
    assert.deepEqual(worker.logs, [])
    assert.deepEqual(view.errors, [])
  } finally {
    await view?.unmount()
    await worker.deactivate()
    globalThis.fetch = original
  }
})

test('rejects stale and non-hostdzire import destinations and enforces UTF-8 byte limits before sending', async () => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls++; throw new Error(fixtureOnly) }
  const other = 'https://remote.example:8765'
  try {
    for (const address of [DEFAULT_ADDRESS, other]) {
      const worker = await mountWorker(main, { host: mockHost({ storage: { [ADDRESS_KEY]: address } }) })
      try {
        const submit = (address: string, content: string) => worker.request('dashboard.importAccount', { address, content })
        assert.deepEqual(await submit(other, fixtureOnly), { ok: false, error: 'denied' })
        if (address === other) assert.deepEqual(await submit(DEFAULT_ADDRESS, fixtureOnly), { ok: false, error: 'denied' })
        assert.deepEqual(await submit(address, '测'.repeat(6000)), { ok: false, error: 'invalid' })
      } finally {
        await worker.deactivate()
      }
    }
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = original
  }
})

test('reports only fixed import errors and never retries uncertain writes', async () => {
  const original = globalThis.fetch
  const worker = await mountWorker(main, { host: mockHost() })
  const cases = [
    [400, 'invalid'], [403, 'denied'], [404, 'unsupported'], [409, 'full'],
    [500, 'failed'], [201, 'failed'], [0, 'failed']
  ] as const
  let writes = 0
  try {
    for (const [status, error] of cases) {
      globalThis.fetch = async () => {
        writes++
        if (!status) throw new Error(fixtureOnly)
        return Response.json({ ok: false, error: fixtureOnly }, { status })
      }
      const reply = await worker.request('dashboard.importAccount', {
        address: DEFAULT_ADDRESS, content: accountDocument
      })
      assert.deepEqual(reply, { ok: false, error })
    }
    assert.equal(writes, cases.length)
    assert.deepEqual(worker.logs, [])
  } finally {
    globalThis.fetch = original
    await worker.deactivate()
  }
})

test('keeps only well-formed, local, primary inferred links in session actions', () => {
  const ref = 'a1b2c3d4e5f6'
  const quality = { summary: {}, retractable: [{ worker_ref: ref }, { worker_ref: 'bad-value' }] }
  const data = { ok: true, retraction_local: true, quality }
  const snapshot = toSnapshot(data, true)
  assert.equal(snapshot?.recent[0].workerRef, ref)
  assert.equal(snapshot?.recent[1].workerRef, undefined)
  assert.equal(toSnapshot(data, false)?.recent[0].workerRef, undefined)
  assert.equal(toSnapshot({ ...data, retraction_local: false }, true)?.recent[0].workerRef, undefined)
  assert.equal(toSnapshot({ ...data, polling: { state: 'paused' } }, true)?.recent[0].workerRef, undefined)
  const legacy = { ...data, quality: { summary: {}, recent: quality.retractable } }
  assert.equal(toSnapshot(legacy, true)?.recent[0].workerRef, undefined)
})
