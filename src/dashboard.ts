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
  const reasons = Array.isArray(record.all_reasons) ? record.all_reasons.slice(0, 8) : []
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
    ...(local && typeof record.worker_ref === "string" && /^[a-f0-9]{12}$/.test(record.worker_ref)
      ? { workerRef: record.worker_ref } : {}),
    ...(local && deadline && deadline > Date.now() && typeof actionId === 'string' && /^[a-f0-9]{32}$/.test(actionId)
      ? { actionId } : {})
  }]
}

function accountStatus(data: Record<string, unknown>, index: number): AccountStatus {
  const id = typeof data.account_id === 'string' && /^[a-f0-9]{24}$/.test(data.account_id)
    ? data.account_id : `slot-${index}`
  const details = index > 0 && data.ok === true ? accountDetails(data) : null
  const polling = object(data.polling)
  const state = polling?.state
  const source = polling?.resume_source
  const prefix = typeof data.username_prefix === 'string' ? Array.from(data.username_prefix.trim()).slice(0, 3).join('') : ''
  return {
    id: index === 0 ? 'primary' : id,
    ...(details ? { details } : {}),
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
  }
}

/** Only the top-level primary can supply local actions. Never descend into nested accounts. */
export function toSnapshot(value: unknown, allowActions = false): DashboardSnapshot | null {
  const data = object(value)
  if (!data || typeof data.ok !== 'boolean') return null
  const accounts: AccountStatus[] = []
  const rows = Array.isArray(data.accounts) ? data.accounts.slice(0, 8) : []
  if (rows.length || object(data.polling)?.state === 'paused' || (data.ok && (data.polling || data.username_prefix))) {
    const first = object(rows[0])
    accounts.push(accountStatus(first && typeof first.ok === 'boolean' ? first : data, 0))
    rows.slice(1).forEach((row, i) => {
      const extra = object(row)
      if (extra && typeof extra.ok === 'boolean') accounts.push(accountStatus(extra, i + 1))
    })
  }
  const primary = accountDetails(data, { allowActions, allowEmpty: accounts.length > 0 })
  if (!primary) return null
  return accounts.length ? { ...primary, accounts } : primary
}

function accountDetails(
  data: Record<string, unknown>, primary?: { allowActions: boolean; allowEmpty: boolean }
): DashboardSnapshot | null {
  const quality = data.ok ? object(data.quality) : undefined
  const summary = object(quality?.summary)
  const qualityStanding = object(quality?.standing)
  const statusStanding = data.ok ? object(object(data.status)?.standing) : undefined
  if (!primary?.allowEmpty && !summary && !statusStanding && !qualityStanding) return null

  const standing = { ...qualityStanding, ...statusStanding }
  const legacy = Array.isArray(quality?.recent_all)
    ? quality.recent_all
    : (Array.isArray(quality?.recent) ? quality.recent : [])
  const sessions = Array.isArray(quality?.retractable) ? quality.retractable : legacy.slice(0, 30)
  const local = primary?.allowActions === true && data.retraction_local === true && Array.isArray(quality?.retractable)
    && object(data.polling)?.state !== 'paused'

  const tier = object(data.account_tier)
  const name = text(tier?.name)
  const quota = object(data.quota_notice)
  return {
    ...(tier && name ? { tier: {
      name, status: text(tier.status), allowance: text(tier.allowance), allowanceUsd: usdAmount(tier.allowance_usd),
      compute: text(tier.compute), review: text(tier.review), benefitsLabel: text(tier.benefits_label),
      benefits: Array.isArray(tier.benefits) ? tier.benefits.slice(0, 16).flatMap(item => text(item) ?? []) : []
    } } : {}),
    ...(quota ? { quota: {
      title: text(quota.title), status: text(quota.status), recovery: text(quota.recovery, 500),
      at: timestamp(quota.at), historical: quota.state === 'historical'
    } } : {}),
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
    ...(local ? { localActions: true } : {}),
    recent: (primary ? sessions : sessions.slice(0, 20)).flatMap(entry => recentRecord(entry, local))
  }
}
