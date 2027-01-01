import type { OrcaWorkerApi } from 'orca/worker'
import {
  ADDRESS_KEY, BIND_HOST_KEY, DEFAULT_ADDRESS, DEFAULT_BIND_HOST, parseAddress, parseBindHost
} from './address'
import { MAX_ACCOUNT_BYTES, type ImportReply } from './protocol'
import { openCredentials } from './credentials'
import { object, toSnapshot } from './dashboard'
import { startLocalServer, type LocalServer } from './local-server'
import type { DashboardReply, RetractReply, TokenReply } from './protocol'

// Catch accidental file selections locally. The server validates the original
// bytes, including duplicate keys that JSON.parse would silently collapse.
const accountFields = new Set(['auth_token', 'refresh_token', 'user_agent', 'username'])
function isAccountDocument(content: string): boolean {
  try {
    const account = object(JSON.parse(content))
    return !!account && Object.hasOwn(account, 'auth_token')
      && Object.entries(account).every(([key, value]) =>
        accountFields.has(key) && typeof value === 'string' && value.trim().length > 0)
  } catch {
    return false
  }
}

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

function loopback(origin: string): boolean {
  const url = new URL(origin)
  return process.platform !== 'win32' && url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)
}

async function requestService(
  origin: string, signal: AbortSignal, server?: LocalServer,
  action?: { action: 'save'; token: string } | { action: 'retract'; id: string; confirmed: true }
): Promise<ServiceReply> {
  let response: Response
  try {
    const timeout = action?.action === 'retract' ? 20_000 : action ? 110_000 : server ? 85_000 : 5_000
    response = await fetch(`${origin}/api/data`, {
      method: action ? 'POST' : 'GET',
      headers: action ? { ...server?.headers, 'Content-Type': 'application/json' } : server?.headers,
      body: action ? JSON.stringify(action) : undefined,
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)])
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
  const actions = new Map<string, number>()
  let actionOrigin: string | undefined

  function run<T>(action: () => Promise<T>): Promise<T> {
    const result = pending.then(action)
    pending = result.then(() => undefined, () => undefined)
    return result
  }

  async function getConfig(): Promise<{ address: Address; bindHost: string }> {
    const [savedAddress, savedBindHost] = await Promise.all([
      orca.storage.get(ADDRESS_KEY), orca.storage.get(BIND_HOST_KEY)
    ])
    const address = parseAddress(savedAddress) ?? parseAddress(DEFAULT_ADDRESS)!
    const bindHost = parseBindHost(savedBindHost) ?? DEFAULT_BIND_HOST
    return { address, bindHost }
  }

  async function changeServer(address: Address, bindHost: string): Promise<void> {
    // Compare only the port: owned.origin may hold a non-loopback probe URL.
    if (owned && (owned.bindHost !== bindHost || !owned.running()
      || new URL(owned.origin).port !== new URL(address.origin).port)) {
      await owned.stop()
      owned = undefined
    }
  }

  async function connect(address: Address): Promise<ServiceReply> {
    const bindHost = parseBindHost(await orca.storage.get(BIND_HOST_KEY)) ?? DEFAULT_BIND_HOST
    await changeServer(address, bindHost)
    const reply = await requestService(owned?.origin ?? address.origin, lifetime.signal, owned)
    if (reply.ok || reply.error !== 'unavailable' || owned || !address.localPort || lifetime.signal.aborted) return reply

    credentials ??= await openCredentials(orca)
    owned = await startLocalServer(address.origin, address.localPort, credentials.value, lifetime.signal, bindHost)
    if (!owned) return reply
    return requestService(owned.origin, lifetime.signal, owned)
  }

  async function readDashboard(): Promise<DashboardReply> {
    actions.clear()
    try {
      const { address } = await getConfig()
      const reply = await connect(address)
      if (!reply.ok) return { ok: false, error: reply.error }
      if (owned) await credentials?.save(object(reply.body)?.worker_credentials)
      actionOrigin = owned?.origin ?? address.origin
      const snapshot = toSnapshot(reply.body, actionOrigin === address.origin && loopback(actionOrigin))
      for (const entry of snapshot?.recent ?? []) {
        if (entry.actionId && entry.deadline) actions.set(entry.actionId, entry.deadline)
      }
      if (!snapshot?.accounts && needsToken(reply.body)) return { ok: false, error: 'need_token' }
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
      const config = await getConfig()
      if (!config.address.localPort) return { ok: false, error: 'remote' }
      if (config.address.origin !== input.address) return { ok: false, error: 'address_changed' }
      await changeServer(config.address, config.bindHost)
      if (!owned) {
        const discovered = await connect(config.address)
        if (!discovered.ok) return { ok: false, error: discovered.error }
        if (!needsToken(discovered.body) && !toSnapshot(discovered.body)) return { ok: false, error: 'invalid' }
      }
      actions.clear()
      const reply = await requestService(owned?.origin ?? config.address.origin, lifetime.signal, owned,
        { action: 'save', token: input.token.trim() })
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
  orca.panels.handle('dashboard.importAccount', input => run(async (): Promise<ImportReply> => {
    if (typeof input?.content !== 'string' || !input.content.trim()
      || Buffer.byteLength(input.content, 'utf8') > MAX_ACCOUNT_BYTES) return { ok: false, error: 'invalid' }
    try {
      const { address } = await getConfig()
      if (address.origin !== DEFAULT_ADDRESS || input.address !== address.origin) return { ok: false, error: 'denied' }
      if (!isAccountDocument(input.content)) return { ok: false, error: 'invalid' }
      const response = await fetch(`${DEFAULT_ADDRESS}/api/accounts/import`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: input.content,
        credentials: 'omit', redirect: 'error',
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)])
      })
      if (response.status === 201 && object(await response.json())?.ok === true) return { ok: true }
      const status = response.status
      return { ok: false, error: status === 409 ? 'full' : status === 403 ? 'denied'
        : status === 404 ? 'unsupported' : status === 400 || status === 413 ? 'invalid' : 'failed' }
    } catch {
      return { ok: false, error: 'failed' }
    }
  }))
  orca.panels.handle('dashboard.retract', input => run(async (): Promise<RetractReply> => {
    const { address, bindHost } = await getConfig()
    if (!loopback(address.origin) || input?.confirmed !== true || input.address !== address.origin
      || actionOrigin !== address.origin || (owned && (!owned.running() || owned.bindHost !== bindHost))) {
      return { ok: false, error: 'denied' }
    }
    const deadline = actions.get(input.id)
    if (!deadline || deadline <= Date.now()) return { ok: false, error: 'expired' }
    actions.clear()
    const reply = await requestService(address.origin, lifetime.signal, owned,
      { action: 'retract', id: input.id, confirmed: true })
    if (reply.ok && object(reply.body)?.retracted === true && object(reply.body)?.ok === true) return { ok: true }
    const status = reply.ok ? undefined : reply.status
    return { ok: false, error: status === 429 ? 'limited' : status === 403 ? 'denied'
      : status === 409 || status === 410 ? 'expired' : 'failed' }
  }))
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
