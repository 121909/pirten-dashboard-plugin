import type { OrcaWorkerApi } from 'orca/worker'
import { openCredentials, parseCredentials } from './credentials'
import { fetchSnapshot, RequestError } from './pirten'
import type { DashboardReply, DashboardSnapshot, Pause, TokenReply } from './protocol'
import { savedPause } from './rate-limit'

const pauseKey = 'pirtenPollingPause'
const now = () => Date.now() / 1000
let shutdown: (() => Promise<void>) | undefined

export default function activate(orca: OrcaWorkerApi): void {
  const lifetime = new AbortController()
  let credentials: Awaited<ReturnType<typeof openCredentials>> | undefined
  let pause: Pause | null = null
  let initialized = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let last: DashboardSnapshot | null = null
  let failure: { reply: DashboardReply; until: number } | null = null
  let pending = Promise.resolve()
  let inFlight: Promise<DashboardReply> | undefined

  function run<Result>(action: () => Promise<Result>): Promise<Result> {
    const result = pending.then(action)
    pending = result.then(() => undefined, () => undefined)
    return result
  }

  function schedule() {
    clearTimeout(timer)
    if (!pause || lifetime.signal.aborted) return
    timer = setTimeout(() => {
      if (pause && pause.resume_at > now()) schedule()
      else void read()
    }, Math.min(60000, Math.max(1, Math.ceil((pause.resume_at - now()) * 1000))))
  }

  async function setPause(next: Pause | null) {
    pause = next
    schedule()
    if (next) await orca.storage.set(pauseKey, next)
    else await orca.storage.delete(pauseKey)
  }

  function paused(limit: Pause): DashboardReply {
    const polling = { state: 'paused', reason: 'rate_limited', resume_at: limit.resume_at, resume_source: limit.source } as const
    return last ? { ok: true, snapshot: { ...last, cached: true }, polling } : { ok: false, error: 'rate_limited', polling }
  }

  async function load(retry: boolean): Promise<DashboardReply> {
    credentials ??= await openCredentials(orca)
    const creds = parseCredentials(credentials.value)
    if (!creds) return { ok: false, error: 'need_token' }
    if (!initialized) {
      pause = savedPause(await orca.storage.get(pauseKey))
      initialized = true
      schedule()
    }
    if (pause && !retry && pause.resume_at > now()) return paused(pause)
    if (!pause) {
      if (failure && now() < failure.until) return failure.reply
      if (last?.fetchedAt && Date.now() - last.fetchedAt < 20000) return { ok: true, snapshot: { ...last, cached: true } }
    }
    try {
      const snapshot = await fetchSnapshot(creds, lifetime.signal, credentials.save)
      if (pause) await setPause(null)
      failure = null
      last = snapshot
      return { ok: true, snapshot }
    } catch (error) {
      if (error instanceof RequestError && error.pause) {
        await setPause(error.pause)
        return paused(error.pause)
      }
      const code = error instanceof RequestError ? error.code : 'credentials'
      if (pause) {
        if (pause.resume_at <= now()) await setPause({ resume_at: now() + 60, source: 'retry_backoff' })
        else schedule()
        if (code === 'need_token' || code === 'credentials') return { ok: false, error: code, polling: paused(pause).polling }
        return paused(pause)
      }
      failure = { reply: { ok: false, error: code }, until: now() + 60 }
      return failure.reply
    }
  }

  function read(retry = false): Promise<DashboardReply> {
    if (!inFlight) {
      const current = run(() => load(retry)).catch((): DashboardReply => ({ ok: false, error: 'credentials' }))
      inFlight = current
      void current.finally(() => { if (inFlight === current) inFlight = undefined })
    }
    return inFlight
  }

  orca.panels.handle('dashboard.read', () => read())
  orca.panels.handle('dashboard.retry', () => read(true))
  orca.panels.handle('dashboard.saveToken', input => {
    const creds = parseCredentials(input?.token)
    if (!creds) return { ok: false, error: 'invalid_token' } as const
    inFlight = undefined
    return run(async (): Promise<TokenReply> => {
      try {
        credentials ??= await openCredentials(orca)
        await credentials.save(creds)
        last = failure = null
        return { ok: true }
      } catch {
        return { ok: false, error: 'credentials' }
      }
    })
  })
  shutdown = async () => {
    lifetime.abort()
    clearTimeout(timer)
    await pending
  }
}

export async function deactivate(): Promise<void> {
  const stop = shutdown
  shutdown = undefined
  await stop?.()
}
