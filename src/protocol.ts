export type RecentRecord = {
  verdict: 'pass' | 'fail' | 'pending' | 'unknown'
  userTurns: number | null
  assistantTurns: number | null
  reason: string | null
  adoption: string | null
  judgedAt: number | null
  recordedAt: number | null
}

export type DashboardSnapshot = {
  fetchedAt: number | null
  cached: boolean | null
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

export type DashboardReply =
  | { ok: true; snapshot: DashboardSnapshot }
  | { ok: false; error: 'unavailable' | 'http' | 'invalid' }

declare module 'orca' {
  interface PluginRequests {
    'dashboard.read': { output: DashboardReply }
  }
}
