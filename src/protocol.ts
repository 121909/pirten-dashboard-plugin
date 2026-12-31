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

export type DashboardError = 'unavailable' | 'http' | 'invalid' | 'need_token' | 'credentials'

export type DashboardReply =
  | { ok: true; snapshot: DashboardSnapshot }
  | { ok: false; error: DashboardError }

export type GatewaySnapshot = {
  graph: import('./routes.js').RouteGraph
  fetchedAt: number | null
  cached: boolean | null
  usableKeyCount: number | null
  models: { model: string; state: string; candidates: string }[]
  accounts: {
    name: string
    provider: string
    channel: string | null
    priority: number | null
    enabled: boolean | null
    available: boolean | null
    allowRouteSkip: boolean | null
    expiresAt: number | null
    maxRpm: number | null
    maxConcurrent: number | null
    rpmWaitSeconds: number | null
    lowBalance: string
    rules: string[]
    events: { detail: string; at: number | null; resetAt: number | null; guessed: boolean }[]
  }[]
  providers: string[]
  keys: {
    label: string
    routes: string[]
    inFlight: number | null
    maxConcurrent: number | null
    usage: string[]
    limit: string
  }[]
}

export type GatewayReply = {
  snapshot: GatewaySnapshot | null
  pause: { reason: string; resumeAt: number | null } | null
}

export type TokenReply =
  | { ok: true; tokenConfigured: true }
  | { ok: false; error: DashboardError | 'remote' | 'invalid_token' | 'address_changed' }

declare module 'orca' {
  interface PluginRequests {
    'dashboard.read': { output: DashboardReply }
    'dashboard.gateway': { output: GatewayReply }
    'dashboard.saveToken': { input: { address: string; token: string }; output: TokenReply }
  }
}
