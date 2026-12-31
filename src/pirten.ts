import { parseCredentials, type Credentials } from './credentials'
import { object, toSnapshot, usdAmount } from './dashboard'
import type { DashboardError, DashboardSnapshot, Pause } from './protocol'
import { rateLimit } from './rate-limit'

const origin = 'https://free.pirten.com'

export class RequestError extends Error {
  constructor(readonly code: DashboardError, readonly pause?: Pause) { super(code) }
}

async function request(path: string, creds: Credentials, signal: AbortSignal, timeout = 15000, refresh = false) {
  const timer = AbortSignal.timeout(timeout)
  const headers = new Headers({ 'User-Agent': creds.user_agent, Accept: 'application/json', 'X-Lang': 'zh', Referer: origin + (refresh ? '/login' : '/quality') })
  if (refresh) {
    headers.set('Content-Type', 'application/json')
    headers.set('Origin', origin)
  } else {
    headers.set('Authorization', `Bearer ${creds.auth_token}`)
  }
  try {
    const response = await fetch(origin + path, {
      method: refresh ? 'POST' : 'GET', headers, credentials: 'omit', redirect: 'error',
      body: refresh ? JSON.stringify({ refresh_token: creds.refresh_token }) : undefined,
      signal: AbortSignal.any([signal, timer])
    })
    let payload: unknown
    try {
      const text = await response.text()
      try { payload = JSON.parse(text) } catch { if (!response.ok) payload = { raw: text.slice(0, 300) } }
    } catch (error) {
      if (response.status !== 429) throw error
    }
    const pause = rateLimit(response.status, payload, response.headers, Date.now() / 1000)
    if (pause) throw new RequestError('rate_limited', pause)
    if (response.status === 401 || (refresh && [400, 403].includes(response.status))) throw new RequestError('need_token')
    if (!response.ok) throw new RequestError('http')
    const data = object(payload)
    if (!data || data.ok === false || data.success === false) throw new RequestError('invalid')
    return data
  } catch (error) {
    if (error instanceof RequestError) throw error
    throw new RequestError(timer.aborted || (error instanceof Error && error.name === 'TimeoutError') ? 'timeout' : 'unavailable')
  }
}

function recentAll(quality: Record<string, unknown>) {
  const records = (value: unknown) => Array.isArray(value)
    ? value.map(object).filter((row): row is Record<string, unknown> => !!row) : []
  const recent = records(quality.recent)
  const known = new Set(recent.map(row => row.recorded_at).filter(Boolean))
  const pending = records(quality.retractable).filter(row => row.verdict === 'pending' && !known.has(row.recorded_at))
  const time = (row: Record<string, unknown>) => typeof row.recorded_at === 'string' ? Date.parse(row.recorded_at) || 0 : 0
  return recent.concat(pending).sort((first, second) => time(second) - time(first)).slice(0, 20)
}

async function fetchData(creds: Credentials, signal: AbortSignal): Promise<DashboardSnapshot> {
  const quality = await request('/contribute/quality?limit=20', creds, signal)
  const status = await request('/contribute/status', creds, signal)
  let cost = null
  try {
    const usage = await request('/api/v1/usage/dashboard/stats?timezone=Asia%2FShanghai', creds, signal, 2000)
    const stats = object(usage.data)
    cost = usdAmount(stats?.today_actual_cost) ?? usdAmount(stats?.today_cost)
  } catch (error) {
    if (!(error instanceof RequestError) || error.pause || signal.aborted) throw error
  }
  const snapshot = toSnapshot({
    ok: true, quality: { ...quality, recent_all: recentAll(quality) }, status,
    today_cost_usd: cost, fetched_at: Date.now() / 1000, cached: false
  })
  if (!snapshot) throw new RequestError('invalid')
  return snapshot
}

export async function fetchSnapshot(creds: Credentials, signal: AbortSignal, save: (next: Credentials) => Promise<void>) {
  try {
    return await fetchData(creds, signal)
  } catch (error) {
    if (!(error instanceof RequestError) || error.code !== 'need_token' || !creds.refresh_token) throw error
  }
  const response = await request('/api/v1/auth/refresh', creds, signal, 20000, true)
  const data = object(response.data)
  const next = parseCredentials(JSON.stringify({
    auth_token: data?.access_token, user_agent: creds.user_agent, refresh_token: data?.refresh_token || creds.refresh_token
  }))
  if (!next) throw new RequestError('need_token')
  await save(next)
  return fetchData(next, signal)
}
