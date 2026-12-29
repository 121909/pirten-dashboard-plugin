import type { OrcaWorkerApi } from 'orca/worker'

const KEY = 'pirtenCredentials'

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
