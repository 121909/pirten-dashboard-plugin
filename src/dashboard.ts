import type { AccountTier, DashboardSnapshot, QuotaNotice, RecentRecord } from './protocol'

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function percent(value: unknown): number | null {
  return typeof value === 'number' && value >= 0 && value <= 100 ? value : null
}

function usdAmount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function text(value: unknown, limit = 100): string | null {
  return typeof value === 'string' ? value.trim().slice(0, limit) || null : null
}

function bool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function timestamp(value: unknown): number | null {
  // fetched_at uses Unix seconds. Recent records use ISO timestamps.
  const ms = typeof value === 'number'
    ? (value < 1e12 ? value * 1000 : value)
    : (typeof value === 'string' ? Date.parse(value) : NaN)
  return ms > 0 && ms <= 8.64e15 ? Math.round(ms) : null
}

function verdict(value: unknown): RecentRecord['verdict'] {
  switch (value) {
    case 'pass':
    case 'fail':
    case 'covered':
    case 'pending':
      return value
    default:
      return 'unknown'
  }
}

function recentRecord(value: unknown): RecentRecord[] {
  const record = object(value)
  if (!record) return []

  return [{
    verdict: verdict(record.verdict),
    userTurns: count(record.user_turns),
    assistantTurns: count(record.assistant_turns),
    reason: text(record.reason_label) ?? text(record.reason_code),
    reasonHint: text(record.reason_hint, 500),
    adoption: text(record.adoption),
    judgedAt: timestamp(record.judged_at),
    recordedAt: timestamp(record.recorded_at)
  }]
}

function reasonCount(value: unknown): DashboardSnapshot['reasons'] {
  const reason = object(value)
  const label = text(reason?.label) ?? text(reason?.code)
  const total = count(reason?.count)
  return label !== null && total !== null ? [{ label, count: total }] : []
}

function quotaNotice(value: unknown): QuotaNotice | null {
  const quota = object(value)
  if (!quota) return null
  const { state } = quota
  return {
    state: state === 'clear' || state === 'triggered' || state === 'historical' || state === 'restricted'
      ? state : 'unknown',
    status: text(quota.status, 500),
    title: text(quota.title, 500),
    at: timestamp(quota.at),
    recovery: text(quota.recovery, 500)
  }
}

function accountTier(value: unknown): AccountTier | null {
  const tier = object(value)
  if (!tier) return null
  const name = text(tier.name)
  if (!name) return null
  return {
    name,
    status: text(tier.status),
    passRate: percent(tier.pass_rate_pct),
    passed: count(tier.passed),
    judged: count(tier.judged),
    concurrency: count(tier.concurrency),
    allowance: text(tier.allowance),
    allowanceUsd: usdAmount(tier.allowance_usd),
    compute: text(tier.compute, 500),
    review: text(tier.review),
    benefits: Array.isArray(tier.benefits)
      ? tier.benefits.map(item => text(item)).filter(item => item !== null).slice(0, 10)
      : [],
    benefitsLabel: text(tier.benefits_label)
  }
}

/** Project the API response onto the fields the sidebar displays. */
export function toSnapshot(value: unknown): DashboardSnapshot | null {
  const data = object(value)
  if (data?.ok !== true) return null

  const quality = object(data.quality)
  const summary = object(quality?.summary)
  const qualityStanding = object(quality?.standing)
  const statusStanding = object(object(data.status)?.standing)
  if (!summary && !statusStanding && !qualityStanding) return null

  const standing = { ...qualityStanding, ...statusStanding }
  const reasons = Array.isArray(quality?.reason_counts) ? quality.reason_counts : []
  // Prefer recent_all (includes pending records); fall back for older backends.
  const recent = Array.isArray(quality?.recent_all)
    ? quality.recent_all
    : (Array.isArray(quality?.recent) ? quality.recent : [])

  return {
    fetchedAt: timestamp(data.fetched_at),
    cached: bool(data.cached),
    todayCostUsd: usdAmount(data.today_cost_usd),
    passRate: percent(summary?.pass_rate_pct) ?? percent(standing.pass_rate),
    passTarget: percent(summary?.pass_percent) ?? percent(standing.pass_percent),
    holdTarget: percent(summary?.hold_percent) ?? percent(standing.hold_percent),
    passed: count(summary?.passed) ?? count(standing.passed),
    failed: count(summary?.failed) ?? count(standing.failed),
    judged: count(summary?.judged) ?? count(standing.judged),
    pending: count(standing.pending) ?? count(summary?.in_progress),
    concurrency: count(standing.parallel) ?? count(summary?.concurrency),
    concurrencyMin: count(standing.parallel_min) ?? count(summary?.concurrency_min),
    concurrencyMax: count(standing.parallel_max) ?? count(summary?.concurrency_max),
    standing: text(summary?.status) ?? text(standing.status),
    suspended: bool(standing.suspended),
    quotaNotice: quotaNotice(data.quota_notice),
    accountTier: accountTier(data.account_tier),
    reasons: reasons.flatMap(reasonCount).sort((a, b) => b.count - a.count).slice(0, 20),
    recent: recent.slice(0, 30).flatMap(recentRecord)
  }
}
