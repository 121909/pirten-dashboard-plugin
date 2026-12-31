import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { openCredentials } from './credentials'
import { toSnapshot } from './dashboard'
import { apiFixture, fixtureOnly, snapshotFixture } from './test-fixture'
import * as main from './worker'

test('keeps only dashboard fields, sorts reason counts and normalizes timestamps', () => {
  const snapshot = toSnapshot(apiFixture)
  assert.deepEqual(snapshot, snapshotFixture)
  assert.equal(JSON.stringify(snapshot).includes(fixtureOnly), false)
})

test('handles absent and invalid spending values', () => {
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
    recordedAt: null
  }])
  assert.equal(toSnapshot({ ok: false, quality: apiFixture.quality }), null)
  assert.equal(toSnapshot({ ok: true }), null)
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
    adoption: '冷静期内', judgedAt: null, recordedAt: Date.parse('2026-12-31T08:35:48Z')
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
    adoption: '冷静期内', judgedAt: Date.parse('2026-12-31T05:35:50Z'), recordedAt: Date.parse('2026-12-31T05:35:49Z')
  })
  assert.equal(snapshot?.recent[1].verdict, 'unknown')
  assert.equal(JSON.stringify(snapshot).includes('example-token'), false)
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
