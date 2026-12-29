import { defineCheck } from 'orca/testing'
import { ADDRESS_KEY } from './address'
import { snapshotFixture } from './test-fixture'

export default defineCheck({
  populated: {
    requests: {
      'dashboard.read': () => ({
        ok: true,
        snapshot: { ...snapshotFixture, fetchedAt: Date.now() - 45_000 }
      })
    }
  },
  suspended: {
    storage: { autoRefresh: false },
    requests: {
      'dashboard.read': () => ({
        ok: true,
        snapshot: { ...snapshotFixture, cached: true, suspended: true, reasons: [], recent: [] }
      })
    }
  },
  unavailable: {
    requests: { 'dashboard.read': () => ({ ok: false, error: 'unavailable' }) }
  },
  needToken: {
    requests: { 'dashboard.read': () => ({ ok: false, error: 'need_token' }) }
  },
  remoteNeedToken: {
    storage: { [ADDRESS_KEY]: 'https://remote.example' },
    requests: { 'dashboard.read': () => ({ ok: false, error: 'need_token' }) }
  }
})
