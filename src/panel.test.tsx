import { test } from 'node:test'
import { assert, mockHost, mount } from 'orca/testing'
import { ADDRESS_KEY, BIND_HOST_KEY, DEFAULT_ADDRESS } from './address'
import * as panel from './panel'
import type { DashboardReply, DashboardSnapshot } from './protocol'
import { fixtureOnly, snapshotFixture } from './test-fixture'

const autoRefreshSwitch = { type: 'Switch', label: '自动刷新 (30s)' }
const recentRecords = { type: 'Collapsible', label: '最近记录' }
const refreshIntervalMs = 30_000

test('shows today’s spending and opens recent records only when requested', async () => {
  let next = snapshotFixture
  const host = mockHost({ requests: { 'dashboard.read': () => ({ ok: true, snapshot: next }) } })
  const view = await mount(panel, { host })
  try {
    assert.ok(view.find({ text: '今日消费' }))
    assert.ok(view.find({ text: '$1.2345' }))
    assert.ok(view.find(recentRecords))
    assert.match(JSON.stringify(view.tree()), /1 条/)
    assert.equal(view.find({ text: '采纳 不予采用' }), null)
    await view.toggle(recentRecords)
    assert.ok(view.find({ text: '采纳 不予采用' }))
    await view.toggle(recentRecords)
    assert.equal(view.find({ text: '采纳 不予采用' }), null)

    next = { ...next, todayCostUsd: null }
    await view.press({ text: '刷新' })
    assert.ok(view.find({ text: '今日消费' }))
    assert.ok(view.find({ text: '—' }))
    const tree = JSON.stringify(view.tree())
    assert.ok(tree.lastIndexOf('看板地址') > tree.lastIndexOf('最近记录'))
  } finally {
    await view.unmount()
  }
})

test('shows the account tier and distinguishes current 429 events from a clear status', async () => {
  let next = snapshotFixture
  const host = mockHost({ requests: { 'dashboard.read': () => ({ ok: true, snapshot: next }) } })
  const view = await mount(panel, { host })
  try {
    assert.ok(view.find({ type: 'Badge', text: '近期无 429' }))
    assert.ok(view.find({ text: '账号档位 · 新号待首检' }))
    assert.ok(view.find({ text: '近 50 条通过率 70% (7/10)' }))
    assert.ok(view.find({ text: '并发上限 1' }))
    assert.ok(view.find({ text: '首检前继承原额度和并发 · $8.00' }))
    assert.ok(view.find({ text: '已解锁 · 常规模型' }))

    next = { ...next, quotaNotice: {
      state: 'triggered', status: '额度状态 · 近期触发 429', title: '额度已耗尽',
      recovery: '次日恢复', at: null
    }, accountTier: null }
    await view.press({ text: '刷新' })
    assert.ok(view.find({ type: 'Badge', text: '触发 429' }))
    assert.ok(view.find({ text: '恢复 · 次日恢复' }))
    assert.equal(view.find({ text: '账号档位 · 新号待首检' }), null)
  } finally {
    await view.unmount()
  }
})

test('keeps the snapshot and manual error during a failed automatic retry, then displays recovery', async ({ mock }) => {
  mock.timers.enable({ apis: ['setInterval'] })
  let next: DashboardReply = { ok: true, snapshot: snapshotFixture }
  const host = mockHost({ requests: { 'dashboard.read': () => next } })
  const view = await mount(panel, { host })
  try {
    assert.ok(view.find({ type: 'Heading', text: '87.5%' }))
    assert.ok(view.find({ text: '目标 90%' }))
    await view.toggle(recentRecords)
    assert.ok(view.find({ text: '采纳 不予采用' }))
    assert.ok(view.find({ text: '用户 2 轮 · 助手 3 轮' }))
    assert.ok(view.find({ text: '免考核' }))

    next = { ok: false, error: 'unavailable' }
    await view.press({ text: '刷新' })
    const manualError = view.find({ type: 'Callout' })?.text
    assert.match(manualError ?? '', /无法连接 Pirten 看板/)
    assert.ok(view.find({ text: '下方仍显示上一次成功读取的快照。' }))
    assert.ok(view.find({ type: 'Heading', text: '87.5%' }))

    next = { ok: false, error: 'http' }
    mock.timers.tick(refreshIntervalMs)
    await view.settled()
    assert.equal(view.find({ type: 'Callout' })?.text, manualError)

    next = { ok: true, snapshot: { ...snapshotFixture, cached: true, suspended: true, recent: [] } }
    mock.timers.tick(refreshIntervalMs)
    await view.settled()
    assert.ok(view.find({ text: '已暂停' }))
    assert.ok(view.find({ text: '缓存' }))
    assert.ok(view.find({ label: '暂无记录' }))
    assert.equal(view.find({ type: 'Callout' }), null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    await view.unmount()
  }
})

test('shows a missing reason only for records that have not passed', async () => {
  const record = snapshotFixture.recent[0]
  let next: DashboardSnapshot = {
    ...snapshotFixture,
    recent: [
      { ...record, verdict: 'pass', reason: null },
      { ...record, verdict: 'pass', reason: '' },
      { ...record, verdict: 'pass', reason: '符合质量要求' }
    ]
  }
  const host = mockHost({ requests: { 'dashboard.read': () => ({ ok: true, snapshot: next }) } })
  const view = await mount(panel, { host })
  try {
    await view.toggle(recentRecords)
    assert.equal(view.findAll({ type: 'Badge', text: '通过' }).length, 3)
    assert.ok(view.find({ text: '符合质量要求' }))
    assert.equal(view.find({ text: '原因未提供' }), null)

    next = { ...next, recent: [...next.recent, { ...record, verdict: 'fail', reason: null }] }
    await view.press({ text: '刷新' })
    assert.ok(view.find({ type: 'Badge', text: '未通过' }))
    assert.equal(view.findAll({ type: 'Text', text: '原因未提供' }).length, 1)
  } finally {
    await view.unmount()
  }
})

test('shows pending records with a neutral 判定中 badge, turns, reason and hint without retract actions', async () => {
  const base = snapshotFixture.recent[0]
  let next: DashboardSnapshot = {
    ...snapshotFixture,
    recent: [
      { ...base, verdict: 'pass', reason: null, reasonHint: null, judgedAt: Date.parse('2026-12-31T08:49:42Z'), recordedAt: Date.parse('2026-12-31T08:49:42Z') },
      {
        verdict: 'pending', userTurns: 2, assistantTurns: 13,
        reason: '助手回复轮数不足', reasonHint: '当前有效历史助手消息为 13 轮，至少需要 15 轮。',
        adoption: '冷静期内', judgedAt: null, recordedAt: Date.parse('2026-12-31T08:35:48Z')
      },
      { ...base, verdict: 'pass', reason: null, reasonHint: null, judgedAt: Date.parse('2026-12-31T08:29:01Z'), recordedAt: Date.parse('2026-12-31T08:29:00Z') }
    ]
  }
  const host = mockHost({ requests: { 'dashboard.read': () => ({ ok: true, snapshot: next }) } })
  const view = await mount(panel, { host })
  try {
    await view.toggle(recentRecords)
    const badge = view.find({ type: 'Badge', text: '判定中' })
    assert.ok(badge)
    assert.equal(badge.props.tone, 'neutral')
    assert.equal(view.find({ type: 'Badge', text: '待判定' }), null)
    assert.equal(view.find({ type: 'Badge', text: '未通过' }), null)
    assert.ok(view.find({ text: '助手回复轮数不足' }))
    assert.ok(view.find({ text: '用户 2 轮 · 助手 13 轮' }))
    assert.ok(view.find({ text: '采纳 冷静期内' }))
    assert.ok(view.find({ text: '当前有效历史助手消息为 13 轮，至少需要 15 轮。' }))
    assert.equal(view.find({ text: '撤回' }), null)
    assert.equal(JSON.stringify(view.tree()).includes('retract_token'), false)

    next = { ...next, recent: [] }
    await view.press({ text: '刷新' })
    assert.ok(view.find({ label: '暂无记录' }))
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('shows covered records as 不计入 with neutral badge, reason and adoption instead of 判定未知', async () => {
  let next: DashboardSnapshot = {
    ...snapshotFixture,
    recent: [{
      verdict: 'covered', userTurns: 5, assistantTurns: 62,
      reason: '开源许可限制，不予采用', reasonHint: '检测到受许可约束的代码，本次不计入通过率。',
      adoption: '冷静期内', judgedAt: Date.parse('2026-12-31T05:35:50Z'), recordedAt: Date.parse('2026-12-31T05:35:49Z')
    }]
  }
  const host = mockHost({ requests: { 'dashboard.read': () => ({ ok: true, snapshot: next }) } })
  const view = await mount(panel, { host })
  try {
    await view.toggle(recentRecords)
    const badge = view.find({ type: 'Badge', text: '不计入' })
    assert.ok(badge)
    assert.equal(badge.props.tone, 'neutral')
    assert.equal(view.find({ type: 'Badge', text: '判定未知' }), null)
    assert.ok(view.find({ text: '开源许可限制，不予采用' }))
    assert.ok(view.find({ text: '用户 5 轮 · 助手 62 轮' }))
    assert.ok(view.find({ text: '采纳 冷静期内' }))
    assert.ok(view.find({ text: '检测到受许可约束的代码，本次不计入通过率。' }))

    next = { ...next, recent: [{ ...next.recent[0], verdict: 'unknown', reason: null }] }
    await view.press({ text: '刷新' })
    assert.ok(view.find({ type: 'Badge', text: '判定未知' }))
    assert.equal(view.find({ type: 'Badge', text: '不计入' }), null)
  } finally {
    await view.unmount()
  }
})

test('refreshes every 30 seconds while visible, persists the switch and cancels the timer on close', async ({ mock }) => {
  mock.timers.enable({ apis: ['setInterval'] })
  const schedule = mock.method(globalThis, 'setInterval')
  const cancel = mock.method(globalThis, 'clearInterval')
  let reads = 0
  const host = mockHost({ requests: { 'dashboard.read': () => {
    reads++
    return { ok: true, snapshot: snapshotFixture }
  } } })
  const view = await mount(panel, { host })
  try {
    assert.equal(view.valueOf(autoRefreshSwitch), true)
    assert.equal(reads, 1)
    mock.timers.tick(refreshIntervalMs - 1)
    await view.settled()
    assert.equal(reads, 1)
    mock.timers.tick(1)
    await view.settled()
    assert.equal(reads, 2)

    await view.setVisible(false)
    mock.timers.tick(refreshIntervalMs)
    await view.settled()
    assert.equal(reads, 2)
    await view.setVisible(true)
    mock.timers.tick(refreshIntervalMs)
    await view.settled()
    assert.equal(reads, 3)

    await view.toggle(autoRefreshSwitch)
    assert.equal(view.valueOf(autoRefreshSwitch), false)
    assert.equal(host.data().storage.autoRefresh, false)
    mock.timers.tick(refreshIntervalMs)
    await view.settled()
    assert.equal(reads, 3)
    await view.press({ text: '刷新' })
    assert.equal(reads, 4)
  } finally {
    await view.unmount()
  }
  const timers = schedule.mock.calls.filter(call => call.arguments[1] === refreshIntervalMs)
  assert.equal(timers.length, 1)
  assert.ok(cancel.mock.calls.some(call => call.arguments[0] === timers[0].result))

  const reopened = await mount(panel, { host })
  try {
    assert.equal(reopened.valueOf(autoRefreshSwitch), false)
    assert.equal(reads, 5)
    mock.timers.tick(refreshIntervalMs)
    await reopened.settled()
    assert.equal(reads, 5)
    await reopened.toggle(autoRefreshSwitch)
    assert.equal(host.data().storage.autoRefresh, true)
    mock.timers.tick(refreshIntervalMs)
    await reopened.settled()
    assert.equal(reads, 6)
  } finally {
    await reopened.unmount()
  }
})

test('skips automatic reads while busy and keeps the last snapshot when a retry fails', async ({ mock }) => {
  mock.timers.enable({ apis: ['setInterval'] })
  let startRead!: () => void
  let finishRead!: (reply: DashboardReply) => void
  const readStarted = new Promise<void>(resolve => { startRead = resolve })
  const pendingRead = new Promise<DashboardReply>(resolve => { finishRead = resolve })
  let reads = 0
  const host = mockHost({ requests: { 'dashboard.read': () => {
    reads++
    if (reads === 2) {
      startRead()
      return pendingRead
    }
    return { ok: true, snapshot: { ...snapshotFixture, passRate: reads === 1 ? 87.5 : 90 } }
  } } })
  const view = await mount(panel, { host })
  try {
    mock.timers.tick(refreshIntervalMs)
    await readStarted
    mock.timers.tick(refreshIntervalMs * 2)
    finishRead({ ok: false, error: 'unavailable' })
    await view.settled()
    assert.equal(reads, 2)
    assert.ok(view.find({ type: 'Heading', text: '87.5%' }))
    assert.equal(view.find({ type: 'Callout' }), null)

    mock.timers.tick(refreshIntervalMs)
    await view.settled()
    assert.equal(reads, 3)
    assert.ok(view.find({ type: 'Heading', text: '90%' }))
  } finally {
    finishRead({ ok: false, error: 'unavailable' })
    await view.unmount()
  }
})

test('masks input, saves a local token and refreshes without showing the submitted value', async () => {
  let next: DashboardReply = { ok: false, error: 'need_token' }
  const host = mockHost({
    requests: {
      'dashboard.read': () => next,
      'dashboard.saveToken': input => {
        assert.deepEqual(input, { address: DEFAULT_ADDRESS, token: fixtureOnly })
        next = { ok: true, snapshot: snapshotFixture }
        return { ok: true, tokenConfigured: true }
      }
    }
  })
  const view = await mount(panel, { host })
  try {
    assert.ok(view.find({ text: '未配置 Token 或 Token 已失效。' }))
    assert.equal(view.find({ label: 'Pirten Token' })?.props.type, 'password')
    await view.type({ label: 'Pirten Token' }, fixtureOnly)
    assert.equal(JSON.stringify(view.tree()).includes(fixtureOnly), false)
    await view.press({ text: '保存 Token' })
    assert.ok(view.find({ type: 'Heading', text: '87.5%' }))
    assert.equal(view.find({ label: 'Pirten Token' }), null)
  } finally {
    await view.unmount()
  }
})

test('saves a remote address and offers remote configuration guidance without a token input', async () => {
  const host = mockHost({ requests: { 'dashboard.read': () => ({ ok: false, error: 'need_token' }) } })
  const view = await mount(panel, { host })
  try {
    await view.toggle({ type: 'Collapsible', label: '看板地址' })
    await view.type({ label: '看板基础地址' }, 'https://remote.example:8765/', { replace: true })
    await view.press({ text: '保存地址' })
    assert.equal(host.data().storage[ADDRESS_KEY], 'https://remote.example:8765')
    assert.ok(view.find({ text: '请在远程看板所在机器上配置 Token。' }))
    assert.equal(view.find({ label: 'Pirten Token' }), null)
  } finally {
    await view.unmount()
  }
})

test('validates and persists the local service bind host with a LAN safety hint', async () => {
  const host = mockHost({ requests: { 'dashboard.read': () => ({ ok: true, snapshot: snapshotFixture }) } })
  const view = await mount(panel, { host })
  try {
    await view.toggle({ type: 'Collapsible', label: '看板地址' })
    await view.type({ label: '本地服务监听地址' }, '0.0.0.0', { replace: true })
    assert.ok(view.find({ text: /非回环监听会允许局域网其他设备读取看板/ }))
    await view.press({ text: '保存监听地址' })
    assert.equal(host.data().storage[BIND_HOST_KEY], '0.0.0.0')

    await view.type({ label: '本地服务监听地址' }, 'localhost', { replace: true })
    await view.press({ text: '保存监听地址' })
    assert.equal(host.data().storage[BIND_HOST_KEY], '127.0.0.1')

    await view.type({ label: '本地服务监听地址' }, 'not-an-ip', { replace: true })
    await view.press({ text: '保存监听地址' })
    assert.equal(host.data().storage[BIND_HOST_KEY], '127.0.0.1')
    assert.ok(view.find({ text: /请输入合法的 IPv4 地址或 localhost/ }))
  } finally {
    await view.unmount()
  }
})
