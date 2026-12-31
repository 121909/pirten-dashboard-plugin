export type RecentRecord = {
  verdict: 'pass' | 'fail' | 'covered' | 'pending' | 'unknown'
  userTurns: number | null
  assistantTurns: number | null
  reason: string | null
  reasonHint: string | null
  adoption: string | null
  judgedAt: number | null
  recordedAt: number | null
}

export type DashboardSnapshot = {
  fetchedAt: number | null
  cached: boolean | null
  todayCostUsd: number | null
  passRate: number | null
  passTarget: number | null
  holdTarget: number | null
  passed: number | null
  failed: number | null
  judged: number | null
  pending: number | null
  concurrency: number | null
  concurrencyMin: number | null
  concurrencyMax: number | null
  standing: string | null
  suspended: boolean | null
  reasons: { label: string; count: number }[]
  recent: RecentRecord[]
}

export type DashboardError = 'unavailable' | 'http' | 'invalid' | 'need_token' | 'credentials' | 'timeout' | 'rate_limited'

export type Pause = {
  resume_at: number
  source: 'retry_after' | 'upstream_reset' | 'beijing_midnight' | 'retry_backoff'
}

export type DashboardReply = (
  | { ok: true; snapshot: DashboardSnapshot }
  | { ok: false; error: DashboardError }
) & { polling?: { state: 'paused'; reason: 'rate_limited'; resume_at: number; resume_source: Pause['source'] } }

export type TokenReply = { ok: true } | { ok: false; error: 'invalid_token' | 'credentials' }

declare module 'orca' {
  interface PluginRequests {
    'dashboard.read': { output: DashboardReply }
    'dashboard.retry': { output: DashboardReply }
    'dashboard.saveToken': { input: { token: string }; output: TokenReply }
  }
}
