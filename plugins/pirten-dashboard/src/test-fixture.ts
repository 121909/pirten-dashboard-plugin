import type { DashboardSnapshot } from './protocol'

export const fixtureOnly = 'synthetic-test-marker'

export const apiFixture = {
  ok: true,
  fetched_at: 1_768_917_600,
  cached: false,
  session_cookie: fixtureOnly,
  quality: {
    summary: {
      pass_rate_pct: 87.5, pass_percent: 90, hold_percent: 80,
      passed: 7, failed: 1, judged: 8, in_progress: 4, status: 'exempt'
    },
    reason_counts: [
      { label: '轮次不足', count: 1, hint: fixtureOnly },
      { label: '达到质量要求', count: 7 }
    ],
    recent: [{
      verdict: 'fail',
      user_turns: 2,
      assistant_turns: 3,
      reason_label: '轮次不足',
      reason_hint: fixtureOnly,
      adoption: '不予采用',
      judged_at: '2026-01-20T14:00:00Z',
      recorded_at: '2026-01-20T13:55:00Z',
      retract_token: fixtureOnly
    }],
    retractable: [{ retract_token: fixtureOnly }]
  },
  status: {
    standing: { pending: 3, parallel: 2, parallel_min: 1, parallel_max: 5, suspended: false },
    access_token: fixtureOnly
  }
}

export const snapshotFixture: DashboardSnapshot = {
  fetchedAt: apiFixture.fetched_at * 1000,
  cached: false,
  passRate: 87.5,
  passTarget: 90,
  holdTarget: 80,
  passed: 7,
  failed: 1,
  judged: 8,
  pending: 3,
  concurrency: 2,
  concurrencyMin: 1,
  concurrencyMax: 5,
  standing: 'exempt',
  suspended: false,
  reasons: [
    { label: '达到质量要求', count: 7 },
    { label: '轮次不足', count: 1 }
  ],
  recent: [{
    verdict: 'fail',
    userTurns: 2,
    assistantTurns: 3,
    reason: '轮次不足',
    adoption: '不予采用',
    judgedAt: Date.parse('2026-01-20T14:00:00Z'),
    recordedAt: Date.parse('2026-01-20T13:55:00Z')
  }]
}
