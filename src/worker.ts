import type { OrcaWorkerApi } from 'orca/worker'
import { toSnapshot } from './dashboard'
import type { DashboardReply } from './protocol'

const SNAPSHOT_URL = 'http://127.0.0.1:8765/api/data'

async function readDashboard(): Promise<DashboardReply> {
  let response: Response
  try {
    response = await fetch(SNAPSHOT_URL, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(5_000)
    })
  } catch {
    return { ok: false, error: 'unavailable' }
  }
  if (!response.ok) return { ok: false, error: 'http' }

  try {
    const snapshot = toSnapshot(await response.json())
    return snapshot ? { ok: true, snapshot } : { ok: false, error: 'invalid' }
  } catch {
    return { ok: false, error: 'invalid' }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  let inFlight: Promise<DashboardReply> | undefined
  orca.panels.handle('dashboard.read', () => {
    inFlight ??= readDashboard().finally(() => { inFlight = undefined })
    return inFlight
  })
}
