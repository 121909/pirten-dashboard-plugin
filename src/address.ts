export const ADDRESS_KEY = 'dashboardAddress'
export const DEFAULT_ADDRESS = 'http://172.19.0.2:8765'
export const BIND_HOST_KEY = 'dashboardBindHost'
export const DEFAULT_BIND_HOST = '127.0.0.1'

export function parseBindHost(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 255) return null
  const input = value.trim()
  if (input.toLowerCase() === 'localhost') return DEFAULT_BIND_HOST
  const parts = input.split('.')
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part))) return null
  const octets = parts.map(Number)
  if (octets.some(octet => octet > 255)) return null
  return octets.join('.')
}

export function parseAddress(value: unknown): { origin: string; localPort: string | null } | null {
  if (typeof value !== 'string' || value.length > 2_048) return null
  const input = value.trim()
  if (!/^https?:\/\//i.test(input)) return null

  let url: URL
  try {
    url = new URL(input)
  } catch {
    return null
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.port === '0') return null

  const local = url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
  if (!local) return { origin: url.origin, localPort: null }
  // Use the same IPv4 loopback for discovery, launch and credential submission.
  url.hostname = '127.0.0.1'
  return { origin: url.origin, localPort: url.port || '80' }
}
