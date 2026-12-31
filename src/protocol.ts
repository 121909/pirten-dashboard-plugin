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

export type QuotaNotice = {
  state: 'clear' | 'triggered' | 'historical' | 'restricted' | 'unknown'
  status: string | null
  title: string | null
  at: number | null
  recovery: string | null
}

export type AccountTier = {
  name: string
  status: string | null
  passRate: number | null
  passed: number | null
  judged: number | null
  concurrency: number | null
  allowance: string | null
  allowanceUsd: number | null
  compute: string | null
  review: string | null
  benefits: string[]
  benefitsLabel: string | null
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
  quotaNotice: QuotaNotice | null
  accountTier: AccountTier | null
  reasons: { label: string; count: number }[]
  recent: RecentRecord[]
}

export type DashboardError = 'unavailable' | 'http' | 'invalid' | 'need_token' | 'credentials'

export type DashboardReply =
  | { ok: true; snapshot: DashboardSnapshot }
  | { ok: false; error: DashboardError }

export type TokenReply =
  | { ok: true; tokenConfigured: true }
  | { ok: false; error: DashboardError | 'remote' | 'invalid_token' | 'address_changed' }

declare module 'orca' {
  interface PluginRequests {
    'dashboard.read': { output: DashboardReply }
    'dashboard.saveToken': { input: { address: string; token: string }; output: TokenReply }
  }
}
