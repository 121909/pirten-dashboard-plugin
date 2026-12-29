import { assert, mountWorker, test } from 'orca/testing'
import { toSnapshot } from './dashboard'
import { apiFixture, fixtureOnly, snapshotFixture } from './test-fixture'
import * as main from './worker'

test('keeps only dashboard fields, sorts reason counts and normalizes timestamps', () => {
  const snapshot = toSnapshot(apiFixture)
  assert.deepEqual(snapshot, snapshotFixture)
  assert.equal(JSON.stringify(snapshot).includes(fixtureOnly), false)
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
    adoption: null,
    judgedAt: null,
    recordedAt: null
  }])
  assert.equal(toSnapshot({ ok: false, quality: apiFixture.quality }), null)
  assert.equal(toSnapshot({ ok: true }), null)
})

test('worker reads the fixed endpoint without credentials, redirects or duplicate concurrent requests', async () => {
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
    assert.equal(calls[0].url, 'http://127.0.0.1:8765/api/data')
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
  const worker = await mountWorker(main)
  try {
    globalThis.fetch = async () => { throw new Error(fixtureOnly) }
    assert.deepEqual(await worker.request('dashboard.read'), { ok: false, error: 'unavailable' })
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
