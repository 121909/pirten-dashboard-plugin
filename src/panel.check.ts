import { defineCheck } from 'orca/testing'
import { ADDRESS_KEY } from './address'
import { toGatewayReply } from './dashboard'
import { gatewayFixture, snapshotFixture } from './test-fixture'

const gateway = () => toGatewayReply(gatewayFixture)

export default defineCheck({
  populated: {
    requests: {
      'dashboard.gateway': gateway,
      'dashboard.read': () => ({
        ok: true,
        snapshot: { ...snapshotFixture, fetchedAt: Date.now() - 45_000 }
      })
    }
  },
  covered: {
    storage: { autoRefresh: false },
    requests: {
      'dashboard.gateway': gateway,
      'dashboard.read': () => ({
        ok: true,
        snapshot: {
          ...snapshotFixture,
          recent: [{
            verdict: 'covered', userTurns: 5, assistantTurns: 62,
            reason: '开源许可限制，不予采用', reasonHint: '检测到受许可约束的代码，本次不计入通过率。',
            adoption: '冷静期内', judgedAt: Date.now(), recordedAt: Date.now() - 60_000
          }]
        }
      })
    }
  },
  pending: {
    storage: { autoRefresh: false },
    requests: {
      'dashboard.gateway': gateway,
      'dashboard.read': () => ({
        ok: true,
        snapshot: {
          ...snapshotFixture,
          recent: [{
            verdict: 'pending', userTurns: 2, assistantTurns: 13,
            reason: '助手回复轮数不足', reasonHint: '当前有效历史助手消息为 13 轮，至少需要 15 轮。',
            adoption: '冷静期内', judgedAt: null, recordedAt: Date.now() - 60_000
          }]
        }
      })
    }
  },
  suspended: {
    storage: { autoRefresh: false },
    requests: {
      'dashboard.gateway': () => toGatewayReply(null, 429),
      'dashboard.read': () => ({
        ok: true,
        snapshot: { ...snapshotFixture, cached: true, suspended: true, reasons: [], recent: [] }
      })
    }
  },
  unavailable: {
    requests: { 'dashboard.read': () => ({ ok: false, error: 'unavailable' }), 'dashboard.gateway': () => toGatewayReply(null) }
  },
  needToken: {
    requests: { 'dashboard.read': () => ({ ok: false, error: 'need_token' }), 'dashboard.gateway': gateway }
  },
  remoteNeedToken: {
    storage: { [ADDRESS_KEY]: 'https://remote.example' },
    requests: { 'dashboard.read': () => ({ ok: false, error: 'need_token' }), 'dashboard.gateway': gateway }
  }
})
