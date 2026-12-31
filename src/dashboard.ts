import type { DashboardSnapshot, GatewayReply, GatewaySnapshot, RecentRecord } from './protocol'
import { buildGraph, maskAccount, providerLabels } from './routes.js'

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
    reasons: reasons.flatMap(reasonCount).sort((a, b) => b.count - a.count).slice(0, 20),
    recent: recent.slice(0, 30).flatMap(recentRecord)
  }
}

const gatewayStates = new Map([
  ['candidate', '候选'], ['limited', '限流中'], ['unavailable', '不可用'],
  ['unmapped', '未配置路由'], ['unknown', '状态不明']
])
const pauseReasons = new Set([
  'not_configured', 'unauthorized', 'rate_limited', 'unreachable', 'upstream_error', 'invalid_response'
])
const periods = ['daily', 'weekly', 'monthly', 'total']
const routeFields = [
  ['模型', 'modelListMode', 'allowedModels'], ['Provider', 'providerListMode', 'allowedProviders'],
  ['账号', 'accountListMode', 'allowedAccounts'], ['路由组', 'routingGroupListMode', 'allowedRoutingGroups']
]

function gatewayText(value: unknown): string | null {
  if (typeof value !== 'string' || /sk-|bearer\s|(?:token|password|api[_-]?key)\s*[:=]/i.test(value)) return null
  return text(value, 240)
}

function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(object).filter(item => item !== undefined) : []
}

function names(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap(item => gatewayText(item) ?? []) : []
}

function parts(...values: unknown[]): string {
  return values.map(value => typeof value === 'number' && Number.isFinite(value) ? value : gatewayText(value))
    .filter(value => value !== null).join(' · ') || '—'
}

function gatewayAccount(account: Record<string, unknown>, name: string, providerName: (id: string) => string): GatewaySnapshot['accounts'][number] {
  const balance = object(account.lowBalance)
  const rules = rows(account.limiters).map(rule => parts(
    rule.type, rule.action, rule.threshold, rule.reset, rule.enabled === false ? '停用' : null
  ))
  for (const group of rows(account.limiterGroups)) {
    const conditions = rows(group.conditions).map(rule => parts(
      rule.join, rule.metric, rule.comparison, rule.threshold, rule.window, names(rule.models).join('/')
    ))
    rules.push(parts(group.target, group.action, group.enabled === false ? '停用' : null, conditions.join('；')))
  }
  const provider = gatewayText(account.provider)
  return {
    name, provider: provider ? providerName(provider) : '—',
    channel: gatewayText(account.channel),
    priority: typeof account.priority === 'number' && Number.isFinite(account.priority) ? account.priority : null,
    enabled: bool(account.enabled), available: bool(account.available), allowRouteSkip: bool(account.allowRouteSkip),
    expiresAt: timestamp(account.expiresAt), maxRpm: count(account.maxRpm),
    maxConcurrent: count(account.maxConcurrent), rpmWaitSeconds: count(account.rpmWaitSeconds),
    lowBalance: balance ? parts(balance.mode, balance.threshold)
      : account.lowBalance === true ? '是' : account.lowBalance === false ? '否' : '—',
    rules,
    events: rows(account.rateLimits).map(event => ({
      detail: parts(event.model, event.status, event.kind, event.code, event.scope,
        event.state === 'active' ? '限流中' : event.state === 'historical' ? '历史' : '结束时间未知'),
      at: timestamp(event.at), resetAt: timestamp(event.resetAt), guessed: event.guessed === true
    }))
  }
}

function usageLimit(value: unknown): string {
  if (count(value) !== null) return String(value)
  const limits = object(value)
  if (!limits) return '—'
  const result: string[] = []
  for (const period of ['', ...periods, 'limits']) {
    const group = period ? object(limits[period]) : limits
    for (const [field, amount] of Object.entries(group ?? {})) {
      if (/^(?:requests|tokens|(?:max|daily|weekly|monthly|total)(?:Requests|Tokens))$/.test(field) && count(amount) !== null) {
        result.push(`${period ? period + '.' : ''}${field} ${amount}`)
      }
    }
  }
  return result.join('、') || '—'
}

function gatewaySnapshot(data: Record<string, unknown>): GatewaySnapshot {
  const accountNames = new Map<string, string>()
  const labels = providerLabels(data)
  const providerName = (id: string) => labels.get(id) ?? id
  const accounts = rows(data.accounts).map(account => {
    const id = gatewayText(account.id)
    const name = maskAccount(gatewayText(account.name), data.accountNamesMasked === true)
    if (id && name) accountNames.set(id, name)
    return gatewayAccount(account, name, providerName)
  })
  return {
    fetchedAt: timestamp(data.fetched_at), cached: bool(data.cached), usableKeyCount: count(data.usableKeyCount),
    accounts, graph: buildGraph(data, gatewayText),
    models: rows(data.gptModels).map(model => ({
      model: gatewayText(model.model) ?? '—', state: gatewayStates.get(gatewayText(model.state) ?? '') ?? '—',
      candidates: rows(model.accounts).map(account => {
        const provider = gatewayText(account.provider)
        const name = account.name ? maskAccount(gatewayText(account.name), data.accountNamesMasked === true) : provider ? providerName(provider) : '—'
        return `${name}（${gatewayStates.get(gatewayText(account.state) ?? '') ?? '—'}）`
      }).join('、') || names(model.providers).map(providerName).join('、') || '—'
    })),
    providers: Object.entries(object(data.modelsByProvider) ?? {}).map(([provider, models]) => {
      const id = gatewayText(provider)
      return `${id ? providerName(id) : '—'}：${names(models).join('、') || '—'}`
    }),
    keys: rows(data.keys).map((key, index) => {
      const usage = object(key.usage)
      return {
        label: typeof key.label === 'string' && /^Key #\d+$/.test(key.label) ? key.label : `Key #${index + 1}`,
        routes: routeFields.map(([label, mode, field]) => {
          const allowed = names(key[field]).map(item => field === 'allowedAccounts' ? accountNames.get(item) ?? maskAccount(item)
            : field === 'allowedProviders' ? providerName(item) : item)
          return `${label} (${gatewayText(key[mode]) ?? '—'})：${allowed.join('、') || '—'}`
        }),
        inFlight: count(key.inFlight), maxConcurrent: count(key.maxConcurrent),
        usage: periods.flatMap(period => {
          const window = object(usage?.[period])
          return window ? [`${period}：${count(window.requests) ?? '—'} 请求 / ${count(window.tokens) ?? '—'} tokens`] : []
        }),
        limit: usageLimit(key.usageLimit)
      }
    })
  }
}

export function toGatewayReply(value: unknown, status?: number): GatewayReply {
  const data = object(value)
  const snapshot = data?.ok === true ? gatewaySnapshot(data) : null
  const polling = object(data?.polling)
  if (snapshot && polling?.state !== 'paused') return { snapshot, pause: null }
  const reason = gatewayText(polling?.reason)
  const fallback = status === 401 || status === 403 ? 'unauthorized' : status === 429 ? 'rate_limited' : 'unreachable'
  return {
    snapshot,
    pause: { reason: reason && pauseReasons.has(reason) ? reason : fallback, resumeAt: timestamp(polling?.resume_at) }
  }
}
