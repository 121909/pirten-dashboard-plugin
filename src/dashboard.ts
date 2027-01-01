import type { AccountStatus, DashboardSnapshot, RecentRecord } from './protocol'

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
    case 'retracted':
      return value
    case 'excluded':
      return 'covered'
    default:
      return 'unknown'
  }
}

function recentRecord(value: unknown, local: boolean): RecentRecord[] {
  const record = object(value)
  if (!record) return []
  const reasons = Array.isArray(record.all_reasons) ? record.all_reasons : []
  const labels = [text(record.reason_label), ...reasons.map(item => text(object(item)?.label) ?? text(item))]
  const hints = [text(record.reason_hint, 500), ...reasons.map(item => text(object(item)?.hint, 500))]
  const deadline = timestamp(record.deadline)
  const actionId = record.action_id

  return [{
    verdict: verdict(record.verdict ?? record.pre_retract_status),
    userTurns: count(record.user_turns),
    assistantTurns: count(record.assistant_turns),
    reason: [...new Set(labels.filter(Boolean))].join('、') || text(record.reason_code),
    reasonHint: [...new Set(hints.filter(Boolean))].join(' ') || null,
    adoption: text(record.adoption) ?? text(record.adoption_label),
    judgedAt: timestamp(record.judged_at),
    recordedAt: timestamp(record.recorded_at),
    deadline,
    ...(local && deadline && deadline > Date.now() && typeof actionId === 'string' && /^[a-f0-9]{32}$/.test(actionId)
      ? { actionId } : {})
  }]
}

function reasonCount(value: unknown): DashboardSnapshot['reasons'] {
  const reason = object(value)
  const label = text(reason?.label) ?? text(reason?.code)
  const total = count(reason?.count)
  return label !== null && total !== null ? [{ label, count: total }] : []
}

function accountStatus(value: unknown): AccountStatus[] {
  const data = object(value)
  if (!data || typeof data.ok !== 'boolean') return []
  const polling = object(data.polling)
  const state = polling?.state
  const source = polling?.resume_source
  const prefix = typeof data.username_prefix === 'string' ? Array.from(data.username_prefix.trim()).slice(0, 3).join('') : ''
  return [{
    prefix: prefix || null,
    state: data.ok ? 'ready' : data.state === 'login' || data.state === 'loading' ? data.state : 'unavailable',
    polling: state === 'paused' || state === 'active' ? state : 'unknown',
    limited: state === 'paused' && polling?.reason === 'rate_limited',
    resumeAt: timestamp(polling?.resume_at),
    resumeSource: source === 'retry_after' || source === 'upstream_reset' || source === 'beijing_midnight'
      || source === 'retry_backoff' ? source : null,
    suspended: data.suspended === true,
    cached: data.cached === true,
    passRate: percent(data.pass_rate_pct),
    concurrency: count(data.concurrency),
    todayCostUsd: usdAmount(data.today_cost_usd)
  }]
}

/** Project the API response onto the fields the sidebar displays. */
export function toSnapshot(value: unknown, allowActions = false): DashboardSnapshot | null {
  const data = object(value)
  if (!data || typeof data.ok !== 'boolean') return null
  const accounts = Array.isArray(data.accounts) ? data.accounts.slice(0, 8).flatMap(accountStatus) : []
  if (!accounts.length && (object(data.polling)?.state === 'paused' || (data.ok && (data.polling || data.username_prefix)))) {
    accounts.push(...accountStatus(data))
  }

  const quality = data.ok ? object(data.quality) : undefined
  const summary = object(quality?.summary)
  const qualityStanding = object(quality?.standing)
  const statusStanding = data.ok ? object(object(data.status)?.standing) : undefined
  if (!accounts.length && !summary && !statusStanding && !qualityStanding) return null

  const standing = { ...qualityStanding, ...statusStanding }
  const reasons = Array.isArray(quality?.reason_counts) ? quality.reason_counts : []
  const legacy = Array.isArray(quality?.recent_all)
    ? quality.recent_all
    : (Array.isArray(quality?.recent) ? quality.recent : [])
  const sessions = Array.isArray(quality?.retractable) ? quality.retractable : legacy.slice(0, 30)
  const local = allowActions && data.retraction_local === true && Array.isArray(quality?.retractable)
    && object(data.polling)?.state !== 'paused'

  return {
    ...(accounts.length ? { accounts } : {}),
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
    reasons: reasons.flatMap(reasonCount).sort((a, b) => b.count - a.count).slice(0, 20),
    ...(local ? { localActions: true } : {}),
    recent: sessions.flatMap(entry => recentRecord(entry, local))
  }
}
