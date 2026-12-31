import { test } from 'node:test'
import { assert, mockHost, mountWorker } from 'orca/testing'
import { parseCredentials } from './credentials'
import { fetchSnapshot } from './pirten'
import { rateLimit, savedPause } from './rate-limit'
import { apiFixture, fixtureOnly } from './test-fixture'
import * as main from './worker'

const now = Date.parse('2026-12-31T15:58:00Z') / 1000
const creds = { auth_token: 'example-pass', user_agent: 'Example browser', refresh_token: 'example-refresh' }
const saved = JSON.stringify(creds)
const signal = new AbortController().signal
const origin = 'https://free.pirten.com'
const quality = '/contribute/quality?limit=20'
const status = '/contribute/status'
const usage = '/api/v1/usage/dashboard/stats?timezone=Asia%2FShanghai'
const refresh = '/api/v1/auth/refresh'
const hostWithCredentials = () => mockHost({
  secrets: { pirtenCredentials: saved }, results: { 'secrets.protection': { status: 'os-keyring' } }
})
const success = (url: string) => Response.json(url.endsWith(quality) ? apiFixture.quality : url.endsWith(status)
  ? apiFixture.status : { data: { today_actual_cost: 0, today_cost: 42 } })

test('accepts plain, legacy and current credentials and rejects malformed input', () => {
  assert.deepEqual(parseCredentials(saved), creds)
  assert.equal(parseCredentials('Bearer example-pass')?.auth_token, creds.auth_token)
  assert.equal(parseCredentials('{"token":"example-pass","userAgent":"test"}')?.user_agent, 'test')
  for (const raw of ['', '{}', '{broken', 'not\na\ntoken', JSON.stringify({ ...creds, user_agent: 'bad\ragent' })]) {
    assert.equal(parseCredentials(raw), null)
  }
})

test('retry delays and HTTP dates outrank upstream resets; fallback is next Beijing midnight', () => {
  const hints = new Headers({ 'retry-after': '120', 'x-ratelimit-reset': String(now + 10) })
  assert.deepEqual(rateLimit(429, null, hints, now), { resume_at: now + 120, source: 'retry_after' })
  hints.set('Retry-After', new Date((now + 180) * 1000).toUTCString())
  assert.equal(rateLimit(429, {}, hints, now)?.resume_at, now + 180)
  hints.set('Retry-After', 'invalid')
  assert.equal(rateLimit(429, { error: { retryAfter: 0 } }, hints, now)?.resume_at, now + 1)
  assert.equal(rateLimit(429, {}, hints, now)?.resume_at, now + 10)
  hints.set('x-ratelimit-reset', String(now - 5))
  assert.deepEqual(rateLimit(429, { retry_after: '-2' }, hints, now), { resume_at: now + 120, source: 'beijing_midnight' })
  assert.equal(rateLimit(429, {}, hints, now + 120)?.resume_at, now + 120 + 86400)
  hints.set('RateLimit-Reset', '11')
  assert.equal(rateLimit(429, {}, hints, now)?.resume_at, now + 11)
})

test('detects explicit limit errors, not historical quota fields, invalid pauses or unrelated failures', () => {
  for (const body of [
    { error: { code: 'QUOTA_EXHAUSTED', reset_at: (now + 11) * 1000 } },
    { code: 429, resetAt: '2026-12-31T23:58:11+08:00' },
    { success: false, data: { message: '今日额度已用尽，请明天重试', reset_time: '2026-12-31T23:58:11' } }
  ]) assert.deepEqual(rateLimit(200, body, new Headers(), now), { resume_at: now + 11, source: 'upstream_reset' })
  for (const body of [{ quota: { status: '触发 429' } }, { summary: { status: '额度已用尽' } }, { error: 'busy' }]) {
    assert.equal(rateLimit(200, body, new Headers({ 'Retry-After': '30' }), now), null)
  }
  assert.equal(savedPause({ resume_at: 0, source: 'retry_after' }), null)
  assert.equal(savedPause({ resume_at: now, source: 'unknown' }), null)
})

test('reads only fixed HTTPS paths, merges and deduplicates pending rows, protects sensitive fields and caches', async ({ mock }) => {
  const calls: string[] = []
  mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls.push(url)
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'error')
    assert.equal(new Headers(options.headers).get('user-agent'), creds.user_agent)
    if (!url.endsWith(quality)) return success(url)
    const row = apiFixture.quality.recent[0]
    return Response.json({ ...apiFixture.quality, retractable: [
      { ...row, verdict: 'pending' }, { ...row, verdict: 'pending', recorded_at: '2026-01-21T03:00:00Z' },
      { ...row, verdict: 'pass', recorded_at: '2026-01-22T03:00:00Z' }
    ] })
  })
  const host = mockHost({ results: { 'secrets.protection': { status: 'os-keyring' } } })
  const worker = await mountWorker(main, { host })
  try {
    assert.deepEqual(await worker.request('dashboard.read'), { ok: false, error: 'need_token' })
    assert.deepEqual(await worker.request('dashboard.saveToken', { token: '{}' }), { ok: false, error: 'invalid_token' })
    assert.deepEqual(await worker.request('dashboard.saveToken', { token: saved }), { ok: true })
    assert.equal(host.data().secrets.pirtenCredentials, saved)
    const [reply, duplicate] = await Promise.all([worker.request('dashboard.read'), worker.request('dashboard.read')])
    assert.deepEqual(reply, duplicate)
    assert.ok(reply.ok)
    assert.equal(reply.snapshot.todayCostUsd, 0)
    assert.equal(reply.snapshot.passRate, 87.5)
    assert.deepEqual(reply.snapshot.recent.map(row => row.verdict), ['pending', 'fail'])
    assert.equal(JSON.stringify(reply).includes(fixtureOnly), false)
    const cache = await worker.request('dashboard.read')
    assert.ok(cache.ok && cache.snapshot.cached)
    assert.deepEqual(calls, [quality, status, usage].map(path => origin + path))
    assert.deepEqual(worker.logs, [])
  } finally { await worker.deactivate() }
})

test('usage falls back to today_cost and non-limit usage failures do not discard quality', async ({ mock }) => {
  for (const [body, expected] of [[{ data: { today_actual_cost: -1, today_cost: 1.23 } }, 1.23], [null, null]] as const) {
    const stub = mock.method(globalThis, 'fetch', async (url: string) => {
      if (!url.endsWith(usage)) return success(url)
      if (!body) throw new Error(fixtureOnly)
      return Response.json(body)
    })
    const value = await fetchSnapshot(creds, signal, async () => {})
    assert.equal(value.todayCostUsd, expected)
    assert.equal(value.passRate, 87.5)
    stub.mock.restore()
  }
})

test('401 refreshes once and persists rotated credentials before retrying', async ({ mock }) => {
  const calls: string[] = []
  mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls.push(url.slice(origin.length))
    if (calls.length === 1) return new Response('', { status: 401 })
    if (url.endsWith(refresh)) {
      assert.equal(options.method, 'POST')
      assert.deepEqual(JSON.parse(String(options.body)), { refresh_token: creds.refresh_token })
      return Response.json({ data: { access_token: 'example-new', refresh_token: 'example-next' } })
    }
    return success(url)
  })
  const host = hostWithCredentials()
  const worker = await mountWorker(main, { host })
  try {
    assert.ok((await worker.request('dashboard.read')).ok)
    assert.deepEqual(calls, [quality, refresh, quality, status, usage])
    assert.deepEqual(JSON.parse(String(host.data().secrets.pirtenCredentials)), {
      ...creds, auth_token: 'example-new', refresh_token: 'example-next'
    })
  } finally { await worker.deactivate() }
})

test('401 and timeout return fixed errors and back off for one minute', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: now * 1000 })
  let count = 0
  mock.method(globalThis, 'fetch', async () => {
    if (++count <= 2) return new Response(fixtureOnly, { status: 401 })
    throw new DOMException(fixtureOnly, 'TimeoutError')
  })
  const worker = await mountWorker(main, { host: hostWithCredentials() })
  try {
    for (const code of ['need_token', 'timeout']) {
      assert.deepEqual(await worker.request('dashboard.read'), { ok: false, error: code })
      assert.deepEqual(await worker.request('dashboard.read'), { ok: false, error: code })
      mock.timers.tick(60000)
    }
    assert.equal(count, 3)
    assert.deepEqual(worker.logs, [])
  } finally { await worker.deactivate() }
})

test('rate limit while refreshing credentials stops without replacing the stored login or leaking the response', async ({ mock }) => {
  const calls: string[] = []
  mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url.slice(origin.length))
    return url.endsWith(refresh) ? new Response(fixtureOnly, { status: 429, headers: { 'Retry-After': '60' } })
      : new Response('', { status: 401 })
  })
  const host = hostWithCredentials()
  const worker = await mountWorker(main, { host })
  try {
    const reply = await worker.request('dashboard.read')
    assert.ok(!reply.ok && reply.error === 'rate_limited')
    assert.equal(reply.polling?.resume_source, 'retry_after')
    assert.equal(JSON.stringify(reply).includes(fixtureOnly), false)
    assert.deepEqual(await worker.request('dashboard.read'), reply)
    assert.deepEqual(calls, [quality, refresh])
    assert.equal(host.data().secrets.pirtenCredentials, saved)
    assert.deepEqual(worker.logs, [])
  } finally { await worker.deactivate() }
})

test('429 on status serves cache, blocks traffic and coalesces manual retries without shortening a pause', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: now * 1000 })
  let count = 0
  mock.method(globalThis, 'fetch', async (url: string) => {
    count++
    if (count === 5) return new Response('', { status: 429, headers: { 'Retry-After': '120' } })
    if (count === 6) throw new Error(fixtureOnly)
    return success(url)
  })
  const host = hostWithCredentials()
  const worker = await mountWorker(main, { host })
  try {
    assert.ok((await worker.request('dashboard.read')).ok)
    mock.timers.tick(30000)
    const paused = await worker.request('dashboard.read')
    assert.ok(paused.ok && paused.snapshot.cached)
    assert.equal(paused.polling?.resume_at, now + 150)
    assert.deepEqual(await worker.request('dashboard.read'), paused)
    assert.equal(count, 5)
    const attempts = await Promise.all([worker.request('dashboard.retry'), worker.request('dashboard.retry')])
    assert.deepEqual(attempts, [paused, paused])
    assert.equal(count, 6)
    assert.equal((await worker.request('dashboard.retry')).polling, undefined)
    assert.equal(count, 9)
    assert.equal(host.data().storage.pirtenPollingPause, undefined)
  } finally { await worker.deactivate() }
})

test('usage 429 persists across restarts, probes automatically and backs off a failed probe', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: now * 1000 })
  let count = 0
  mock.method(globalThis, 'fetch', async (url: string) => {
    count++
    if (count === 3) return Response.json({ code: 429, retry_after: 10 })
    if (count === 4) return new Response('', { status: 503 })
    return success(url)
  })
  const host = hostWithCredentials()
  const first = await mountWorker(main, { host })
  try {
    const reply = await first.request('dashboard.read')
    assert.ok(!reply.ok && reply.error === 'rate_limited')
    assert.equal(reply.polling?.resume_at, now + 10)
  } finally { await first.deactivate() }
  const worker = await mountWorker(main, { host })
  try {
    assert.equal((await worker.request('dashboard.read')).polling?.resume_at, now + 10)
    assert.equal(count, 3)
    mock.timers.tick(10000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(count, 4)
    assert.deepEqual(host.data().storage.pirtenPollingPause, { resume_at: now + 70, source: 'retry_backoff' })
    mock.timers.tick(60000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(count, 7)
    assert.equal(host.data().storage.pirtenPollingPause, undefined)
  } finally { await worker.deactivate() }
})
