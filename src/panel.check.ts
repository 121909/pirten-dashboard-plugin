import { defineCheck } from 'orca/testing'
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
    requests: {
      'dashboard.read': () => ({
        ok: true,
        snapshot: { ...snapshotFixture, cached: true, suspended: true, reasons: [], recent: [] }
      })
    }
  },
  unavailable: {
    requests: { 'dashboard.read': () => ({ ok: false, error: 'unavailable' }) }
  }
})
