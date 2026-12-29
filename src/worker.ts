import type { OrcaWorkerApi } from 'orca/worker'
import { ADDRESS_KEY, DEFAULT_ADDRESS, parseAddress } from './address'
import { openCredentials } from './credentials'
import { object, toSnapshot } from './dashboard'
import { startLocalServer, type LocalServer } from './local-server'
import type { DashboardReply, TokenReply } from './protocol'

type Address = NonNullable<ReturnType<typeof parseAddress>>
type ServiceReply =
  | { ok: true; body: unknown }
  | { ok: false; error: 'unavailable' | 'http' | 'invalid'; status?: number }

const TOKEN_ERROR = /(?:invalid|expired|missing)\s+(?:access\s+)?token\b|\btoken\b.{0,24}\b(?:invalid|expired|required|missing)\b|(?:未配置|已失效|无效).{0,24}token|token.{0,24}(?:未配置|已失效|无效)/iu

function needsToken(body: unknown): boolean {
  const data = object(body)
  return data?.need_token === true
    || (data?.ok === false && typeof data.error === 'string' && TOKEN_ERROR.test(data.error))
}

async function requestService(
  origin: string, signal: AbortSignal, server?: LocalServer, token?: string
): Promise<ServiceReply> {
  let response: Response
  try {
    response = await fetch(`${origin}/api/${token === undefined ? 'data' : 'token'}`, {
      method: token === undefined ? 'GET' : 'POST',
      headers: token === undefined ? server?.headers : { ...server?.headers, 'Content-Type': 'application/json' },
      body: token === undefined ? undefined : JSON.stringify({ token }),
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(token !== undefined ? 110_000 : server ? 85_000 : 5_000)])
    })
  } catch {
    return { ok: false, error: 'unavailable' }
  }
  if (!response.ok && response.status !== 401) {
    return { ok: false, error: 'http', status: response.status }
  }

  try {
    const body: unknown = await response.json()
    if (response.ok || needsToken(body)) return { ok: true, body }
  } catch {
    if (response.ok) return { ok: false, error: 'invalid' }
  }
  return { ok: false, error: 'http', status: response.status }
}

let shutdown: (() => Promise<void>) | undefined

export default function activate(orca: OrcaWorkerApi): void {
  const lifetime = new AbortController()
  let owned: LocalServer | undefined
  let credentials: Awaited<ReturnType<typeof openCredentials>> | undefined
  let pending = Promise.resolve()
  let inFlight: Promise<DashboardReply> | undefined

  function run<T>(action: () => Promise<T>): Promise<T> {
    const result = pending.then(action)
    pending = result.then(() => undefined, () => undefined)
    return result
  }

  async function getAddress(): Promise<Address> {
    const saved = await orca.storage.get(ADDRESS_KEY)
    return parseAddress(saved) ?? parseAddress(DEFAULT_ADDRESS)!
  }

  async function changeServer(address: Address): Promise<void> {
    if (owned && (owned.origin !== address.origin || !owned.running())) {
      await owned.stop()
      owned = undefined
    }
  }

  async function connect(address: Address): Promise<ServiceReply> {
    await changeServer(address)
    const reply = await requestService(address.origin, lifetime.signal, owned)
    if (reply.ok || reply.error !== 'unavailable' || owned || !address.localPort || lifetime.signal.aborted) return reply

    credentials ??= await openCredentials(orca)
    owned = await startLocalServer(address.origin, address.localPort, credentials.value, lifetime.signal)
    if (!owned) return reply
    return requestService(address.origin, lifetime.signal, owned)
  }

  async function readDashboard(): Promise<DashboardReply> {
    try {
      const reply = await connect(await getAddress())
      if (!reply.ok) return { ok: false, error: reply.error }
      if (owned) await credentials?.save(object(reply.body)?.worker_credentials)
      if (needsToken(reply.body)) return { ok: false, error: 'need_token' }
      const snapshot = toSnapshot(reply.body)
      return snapshot ? { ok: true, snapshot } : { ok: false, error: 'invalid' }
    } catch {
      return { ok: false, error: 'credentials' }
    }
  }

  async function saveToken(input: { address: string; token: string }): Promise<TokenReply> {
    if (typeof input?.token !== 'string' || !input.token.trim() || input.token.length > 16_384) {
      return { ok: false, error: 'invalid_token' }
    }
    try {
      const address = await getAddress()
      if (!address.localPort) return { ok: false, error: 'remote' }
      if (address.origin !== input.address) return { ok: false, error: 'address_changed' }
      await changeServer(address)
      if (!owned) {
        const discovered = await connect(address)
        if (!discovered.ok) return { ok: false, error: discovered.error }
        if (!needsToken(discovered.body) && !toSnapshot(discovered.body)) return { ok: false, error: 'invalid' }
      }
      const reply = await requestService(address.origin, lifetime.signal, owned, input.token.trim())
      if (!reply.ok) return { ok: false, error: reply.status === 400 ? 'invalid_token' : reply.error }
      if (owned) await credentials?.save(object(reply.body)?.worker_credentials)
      if (needsToken(reply.body)) return { ok: false, error: 'need_token' }
      return object(reply.body)?.ok === true
        ? { ok: true, tokenConfigured: true }
        : { ok: false, error: 'invalid' }
    } catch {
      return { ok: false, error: 'credentials' }
    }
  }

  orca.panels.handle('dashboard.read', () => {
    inFlight ??= run(readDashboard).finally(() => { inFlight = undefined })
    return inFlight
  })
  orca.panels.handle('dashboard.saveToken', input => run(() => saveToken(input)))
  shutdown = async () => {
    lifetime.abort()
    await owned?.stop()
    await pending
    await owned?.stop()
  }
}

export async function deactivate(): Promise<void> {
  const stop = shutdown
  shutdown = undefined
  await stop?.()
}
