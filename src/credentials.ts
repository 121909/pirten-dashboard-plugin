import type { OrcaWorkerApi } from 'orca/worker'
import { object } from './dashboard'

const KEY = 'pirtenCredentials'
const defaultAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.159 Electron/45.8.2 Safari/537.36'

export function parseCredentials(input: unknown) {
  if (typeof input !== 'string' || !input.trim() || input.length > 65536) return null
  let fields: Record<string, unknown> = { token: input }
  if (input.trim().startsWith('{')) {
    try { fields = object(JSON.parse(input)) ?? {} } catch { return null }
  }
  const raw = fields.auth_token ?? fields.token
  const agent = fields.user_agent ?? fields.userAgent ?? fields.ua ?? defaultAgent
  const refresh = fields.refresh_token ?? fields.rt ?? ''
  if (typeof raw !== 'string' || typeof agent !== 'string' || typeof refresh !== 'string') return null
  const access = raw.trim().replace(/^Bearer\s+/i, '')
  if (!/^[!-~]{1,16384}$/.test(access) || !/^[ -~]{1,2048}$/.test(agent.trim()) || !/^[!-~]{0,16384}$/.test(refresh.trim())) return null
  return { auth_token: access, user_agent: agent.trim(), refresh_token: refresh.trim() }
}

export type Credentials = NonNullable<ReturnType<typeof parseCredentials>>

export async function openCredentials(orca: OrcaWorkerApi) {
  const protectedStorage = orca.host.has('secrets.get') && orca.host.has('secrets.set')
    && (!orca.host.has('secrets.protection') || (await orca.host.call('secrets.protection')).status === 'os-keyring')
  const fallback = await orca.storage.get(KEY)
  let value = typeof fallback === 'string' ? fallback : null
  if (protectedStorage) {
    const secret = await orca.secrets.get(KEY)
    if (!secret && value) await orca.secrets.set(KEY, value)
    value = secret ?? value
    if (fallback !== null) await orca.storage.delete(KEY)
  }
  return {
    get value() { return value },
    async save(credentials: unknown): Promise<void> {
      if (credentials === undefined) return
      const next = JSON.stringify(credentials)
      if (next === value) return
      if (protectedStorage) await orca.secrets.set(KEY, next)
      else await orca.storage.set(KEY, next)
      value = next
    }
  }
}
