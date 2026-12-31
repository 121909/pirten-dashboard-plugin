import type { DashboardSnapshot } from './protocol'

export const fixtureOnly = 'synthetic-test-marker'

export const gatewayFixture = {
  ok: true, cached: false, fetched_at: 1_768_917_600, usableKeyCount: 3,
  polling: { state: 'active' },
  accounts: [{
    id: 'first', name: '东区一号', provider: 'example', channel: 'direct', priority: 0,
    enabled: true, available: true, allowRouteSkip: false, maxRpm: 30, maxConcurrent: 2,
    rpmWaitSeconds: 4, lowBalance: { mode: 'warn', threshold: 2.5 }, expiresAt: 1_800_000_000,
    limiters: [{ type: 'rpm', action: 'wait', threshold: 30, reset: '1m' }],
    limiterGroups: [{ target: 'account', action: 'skip', enabled: false,
      conditions: [{ metric: 'requests', comparison: '>=', threshold: 80, window: '1h', models: ['gpt-6.3-astra'] }] }],
    rateLimits: [{ model: 'gpt-6.2-sol', status: 429, kind: 'quota_exceeded', scope: 'model',
      at: 1_768_917_599, resetAt: 1_768_917_660, state: 'active', guessed: true }]
  }, { id: 'second', name: '西区二号', provider: 'example', enabled: false, available: false }],
  gptModels: [
    { model: 'gpt-6.3-astra', state: 'candidate', accounts: [{ name: '东区一号', state: 'candidate' }, { name: '西区二号', state: 'unavailable' }] },
    { model: 'gpt-6.2-sol', state: 'limited', accounts: [{ name: '东区一号', state: 'limited' }] },
    { model: 'gpt-6.1-sol', state: 'unmapped', accounts: [] }
  ],
  modelsByProvider: { example: ['gpt-6.3-astra', 'gpt-6.2-sol'] },
  providerNames: { example: '示例线路' },
  keys: [{
    label: 'Key #2', key: fixtureOnly, inFlight: 0, maxConcurrent: 4,
    allowedModels: ['gpt-6.3-astra'], modelListMode: 'allow', allowedProviders: ['example'], providerListMode: 'allow',
    allowedAccounts: ['first'], accountListMode: 'allow', allowedRoutingGroups: ['daily'], routingGroupListMode: 'deny',
    usage: { daily: { requests: 7, tokens: 42 } }, usageLimit: { daily: { maxRequests: 80 }, secret: fixtureOnly }
  }]
}

export const apiFixture = {
  ok: true,
  fetched_at: 1_768_917_600,
  cached: false,
  today_cost_usd: 1.2345,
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
