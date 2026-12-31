import type { DashboardSnapshot } from './protocol'

export const fixtureOnly = 'synthetic-test-marker'

export const apiFixture = {
  ok: true,
  fetched_at: 1_768_917_600,
  cached: false,
  today_cost_usd: 1.2345,
  quota_notice: { state: 'clear', status: '额度状态 · 近期无 429 记录' },
  account_tier: {
    name: '新号待首检', status: '生效中', pass_rate_pct: 70, passed: 7, judged: 10,
    concurrency: 1, allowance: '首检前继承原额度和并发', allowance_usd: 8,
    compute: 'GPT 新会话优先使用旗舰主力算力池 · 满载时自动切入备用算力池',
    review: '尚未进入复核', benefits: ['常规模型'], benefits_label: '已解锁'
  },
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
      reason_hint: '助手回复轮数需达到 15 轮',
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
  todayCostUsd: apiFixture.today_cost_usd,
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
  quotaNotice: { state: 'clear', status: '额度状态 · 近期无 429 记录', title: null, at: null, recovery: null },
  accountTier: {
    name: '新号待首检', status: '生效中', passRate: 70, passed: 7, judged: 10,
    concurrency: 1, allowance: '首检前继承原额度和并发', allowanceUsd: 8,
    compute: 'GPT 新会话优先使用旗舰主力算力池 · 满载时自动切入备用算力池',
    review: '尚未进入复核', benefits: ['常规模型'], benefitsLabel: '已解锁'
  },
  reasons: [
    { label: '达到质量要求', count: 7 },
    { label: '轮次不足', count: 1 }
  ],
  recent: [{
    verdict: 'fail',
    userTurns: 2,
    assistantTurns: 3,
    reason: '轮次不足',
    reasonHint: '助手回复轮数需达到 15 轮',
    adoption: '不予采用',
    judgedAt: Date.parse('2026-01-20T14:00:00Z'),
    recordedAt: Date.parse('2026-01-20T13:55:00Z')
  }]
}
