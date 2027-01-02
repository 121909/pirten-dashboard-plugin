export type RecentRecord = {
  verdict: 'pass' | 'fail' | 'covered' | 'pending' | 'retracted' | 'unknown'
  userTurns: number | null
  assistantTurns: number | null
  reason: string | null
  reasonHint: string | null
  adoption: string | null
  judgedAt: number | null
  recordedAt: number | null
  deadline: number | null
  workerRef?: string
  actionId?: string
}

export type AccountStatus = {
  id: string
  details?: AccountDetails
  prefix: string | null
  state: 'ready' | 'loading' | 'login' | 'unavailable'
  polling: 'paused' | 'active' | 'unknown'
  limited: boolean
  resumeAt: number | null
  resumeSource: 'retry_after' | 'upstream_reset' | 'beijing_midnight' | 'retry_backoff' | null
  suspended: boolean
  cached: boolean
  passRate: number | null
  concurrency: number | null
  todayCostUsd: number | null
}

export type DashboardSnapshot = AccountDetails & {
  localActions?: boolean
  accounts?: AccountStatus[]
}

export type AccountDetails = {
  tier?: {
    name: string
    status: string | null
    allowance: string | null
    allowanceUsd: number | null
    compute: string | null
    review: string | null
    benefits: string[]
    benefitsLabel: string | null
  }
  quota?: {
    title: string | null
    status: string | null
    recovery: string | null
    at: number | null
    historical: boolean
  }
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
  recent: RecentRecord[]
}

export type DashboardError = 'unavailable' | 'http' | 'invalid' | 'need_token' | 'credentials'

export type DashboardReply =
  | { ok: true; snapshot: DashboardSnapshot }
  | { ok: false; error: DashboardError }

export type TokenReply =
  | { ok: true; tokenConfigured: true }
  | { ok: false; error: DashboardError | 'remote' | 'invalid_token' | 'address_changed' }

export const MAX_ACCOUNT_BYTES = 16 * 1024
export type ImportReply = { ok: true } | { ok: false; error: 'invalid' | 'denied' | 'full' | 'unsupported' | 'failed' }

export type RetractReply = { ok: true } | { ok: false; error: 'denied' | 'expired' | 'limited' | 'failed' }

declare module 'orca' {
  interface PluginRequests {
    'dashboard.importAccount': { input: { address: string; content: string }; output: ImportReply }
    'dashboard.read': { output: DashboardReply }
    'dashboard.retract': { input: { address: string; id: string; confirmed: true }; output: RetractReply }
    'dashboard.saveToken': { input: { address: string; token: string }; output: TokenReply }
  }
}
