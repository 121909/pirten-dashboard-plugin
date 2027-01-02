import { test } from 'node:test'
import { assert, mockHost } from 'orca/testing'
import { ADDRESS_KEY, BIND_HOST_KEY, DEFAULT_ADDRESS } from './address'
import { mountFrame } from './test-panel'
import type { DashboardReply, DashboardSnapshot } from './protocol'
import { fixtureOnly, snapshotFixture } from './test-fixture'

const autoRefreshSwitch = { type: 'Switch', label: '自动刷新 (30s)' }
const sessions = { type: 'Collapsible', label: '会话操作' }
const refreshIntervalMs = 30_000

test('requires two explicit clicks for the selected session, cancellation never posts, and failures never retry', async () => {
  const address = 'http://127.0.0.1:8765'
  const id = 'a'.repeat(32)
  const recent = [{ ...snapshotFixture.recent[0], deadline: Date.now() + 60_000, actionId: id }]
  const snapshot = { ...snapshotFixture, localActions: true, recent }
  const calls: unknown[] = []
  const view = await mountFrame(mockHost({ storage: { [ADDRESS_KEY]: address }, requests: {
    'dashboard.read': () => ({ ok: true, snapshot }),
    'dashboard.retract': input => { calls.push(input); return { ok: false, error: 'failed' } }
  } }))
  try {
    await view.press({ text: '撤回' })
    assert.ok(view.find({ type: 'Text', text: /计为未通过/ }))
    await view.press({ text: '取消' })
    await view.press({ text: '撤回' })
    assert.deepEqual(calls, [])
    await view.press({ text: '确认撤回' })
    assert.ok(view.find({ text: /不会自动重试/ }))
    await view.press({ text: '刷新' })
    assert.deepEqual(calls, [{ address, id, confirmed: true }])
  } finally {
    await view.unmount()
  }
})

test('shows today’s spending and session actions, preserving collapse on refresh', async () => {
  let next = snapshotFixture
  const host = mockHost({ requests: { 'dashboard.read': () => ({ ok: true, snapshot: next }) } })
  const view = await mountFrame(host)
  try {
    assert.ok(view.find({ text: '今日消费' }))
    assert.ok(view.find({ text: '$1.2345' }))
    assert.equal(view.find(sessions)?.textContent, '会话操作 · 1 条')
    assert.ok(view.find({ text: '采用状态：不予采用' }))
    await view.toggle(sessions)
    assert.equal(view.find({ text: '采用状态：不予采用' }), null)

    next = { ...next, todayCostUsd: null }
    await view.press({ text: '刷新' })
    assert.ok(view.find({ text: '今日消费' }))
    assert.ok(view.find({ text: '—' }))
    const tree = JSON.stringify(view.tree())
    assert.ok(tree.lastIndexOf('看板地址') > tree.lastIndexOf('会话操作'))
    assert.equal(view.find({ text: '采用状态：不予采用' }), null)
    await view.toggle(sessions)
    assert.ok(view.find({ text: '采用状态：不予采用' }))
  } finally {
    await view.unmount()
  }
})

test('keeps import after session actions and bounds the session list', async () => {
  const actionId = 'b'.repeat(32)
  const primary = { workerRef: 'a1b2c3d4e5f6', ...snapshotFixture.recent[0], actionId, deadline: Date.now() + 60_000 }
  const snapshot: DashboardSnapshot = {
    ...snapshotFixture,
    localActions: true,
    recent: [primary]
  }
  const view = await mountFrame(mockHost({ storage: { [ADDRESS_KEY]: DEFAULT_ADDRESS }, requests: {
    'dashboard.read': () => ({ ok: true, snapshot })
  } }))
  try {
    const importAccount = view.document.getElementById('importAccount')!
    const records = view.document.getElementById('records')!
    assert.ok(records.compareDocumentPosition(importAccount) & 4)
    assert.equal(view.document.querySelectorAll('.session-scroll').length, 1)
    assert.match(view.tree(), /\.session-scroll \{max-height:280px;overflow:auto/)
    assert.match(view.tree(), /推定关联 · a1b2c3d4e5f6/)
    assert.equal(view.find({ text: '原因统计' }), null)
    assert.ok(view.find({ text: '撤回' }))
  } finally {
    await view.unmount()
  }
})

test('keeps the snapshot and manual error during a failed automatic retry, then displays recovery', async ({ mock }) => {
  mock.timers.enable({ apis: ['setInterval'] })
  let next: DashboardReply = { ok: true, snapshot: snapshotFixture }
  const host = mockHost({ requests: { 'dashboard.read': () => next } })
  const view = await mountFrame(host)
  try {
    assert.ok(view.find({ type: 'Heading', text: '87.5%' }))
    assert.ok(view.find({ text: '目标 90%' }))
    assert.ok(view.find({ text: '采用状态：不予采用' }))
    assert.ok(view.find({ text: '用户 2 轮 · 助手 3 轮' }))
    assert.ok(view.find({ text: '免考核' }))

    next = { ok: false, error: 'unavailable' }
    await view.press({ text: '刷新' })
    const manualError = view.find({ type: 'Callout' })?.textContent
    assert.match(manualError ?? '', /无法连接 Pirten 看板/)
    assert.ok(view.find({ text: '下方仍显示上一次成功读取的快照。' }))
    assert.ok(view.find({ type: 'Heading', text: '87.5%' }))

    next = { ok: false, error: 'http' }
    mock.timers.tick(refreshIntervalMs)
    await view.settled()
    assert.equal(view.find({ type: 'Callout' })?.textContent, manualError)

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
  const view = await mountFrame(host)
  try {
    assert.equal(view.findAll({ type: 'Badge', text: '合格' }).length, 3)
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
        adoption: '冷静期内', judgedAt: null, recordedAt: Date.parse('2026-12-31T08:35:48Z'),
        deadline: Date.parse('2027-01-01T08:35:48Z')
      },
      { ...base, verdict: 'pass', reason: null, reasonHint: null, judgedAt: Date.parse('2026-12-31T08:29:01Z'), recordedAt: Date.parse('2026-12-31T08:29:00Z') }
    ]
  }
  const host = mockHost({ requests: { 'dashboard.read': () => ({ ok: true, snapshot: next }) } })
  const view = await mountFrame(host)
  try {
    const badge = view.find({ type: 'Badge', text: '判定中' })
    assert.ok(badge)
    assert.ok(badge.classList.contains('neutral'))
    assert.equal(view.find({ type: 'Badge', text: '待判定' }), null)
    assert.equal(view.find({ type: 'Badge', text: '未通过' }), null)
    assert.ok(view.find({ text: '助手回复轮数不足' }))
    assert.ok(view.find({ text: '用户 2 轮 · 助手 13 轮' }))
    assert.ok(view.find({ text: '采用状态：冷静期内' }))
    const times = badge.closest('article')?.querySelector('.session-times')?.textContent ?? ''
    assert.match(times, /本步录制：\d.+结算：—冷静期截止：\d/)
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
      adoption: '冷静期内', judgedAt: Date.parse('2026-12-31T05:35:50Z'), recordedAt: Date.parse('2026-12-31T05:35:49Z'), deadline: null
    }]
  }
  const host = mockHost({ requests: { 'dashboard.read': () => ({ ok: true, snapshot: next }) } })
  const view = await mountFrame(host)
  try {
    const badge = view.find({ type: 'Badge', text: '不计入判定条数' })
    assert.ok(badge)
    assert.ok(badge.classList.contains('neutral'))
    assert.equal(view.find({ type: 'Badge', text: '判定未知' }), null)
    assert.ok(view.find({ text: '开源许可限制，不予采用' }))
    assert.ok(view.find({ text: '用户 5 轮 · 助手 62 轮' }))
    assert.ok(view.find({ text: '采用状态：冷静期内' }))
    assert.match(view.tree(), /不计入原因：/)
    assert.ok(view.find({ text: '检测到受许可约束的代码，本次不计入通过率。' }))

    next = { ...next, recent: [{ ...next.recent[0], verdict: 'unknown', reason: null }] }
    await view.press({ text: '刷新' })
    assert.ok(view.find({ type: 'Badge', text: '判定未知' }))
    assert.equal(view.find({ type: 'Badge', text: '不计入判定条数' }), null)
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
  const view = await mountFrame(host)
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

  const reopened = await mountFrame(host)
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
  const view = await mountFrame(host)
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
    storage: { [ADDRESS_KEY]: 'http://127.0.0.1:8765' },
    requests: {
      'dashboard.read': () => next,
      'dashboard.saveToken': input => {
        assert.deepEqual(input, { address: 'http://127.0.0.1:8765', token: fixtureOnly })
        next = { ok: true, snapshot: snapshotFixture }
        return { ok: true, tokenConfigured: true }
      }
    }
  })
  const view = await mountFrame(host)
  try {
    assert.ok(view.find({ text: '未配置 Token 或 Token 已失效。' }))
    assert.equal(view.find({ label: 'Pirten Token' })?.querySelector('input')?.type, 'password')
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
  const view = await mountFrame(host)
  try {
    await view.toggle({ type: 'Collapsible', label: '看板地址' })
    await view.type({ label: '看板基础地址' }, 'https://remote.example:8765/')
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
  const view = await mountFrame(host)
  try {
    await view.toggle({ type: 'Collapsible', label: '看板地址' })
    await view.type({ label: '本地服务监听地址' }, '0.0.0.0')
    assert.ok(view.find({ text: /非回环监听会允许局域网其他设备读取看板/ }))
    await view.press({ text: '保存监听地址' })
    assert.equal(host.data().storage[BIND_HOST_KEY], '0.0.0.0')

    await view.type({ label: '本地服务监听地址' }, 'localhost')
    await view.press({ text: '保存监听地址' })
    assert.equal(host.data().storage[BIND_HOST_KEY], '127.0.0.1')

    await view.type({ label: '本地服务监听地址' }, 'not-an-ip')
    await view.press({ text: '保存监听地址' })
    assert.equal(host.data().storage[BIND_HOST_KEY], '127.0.0.1')
    assert.ok(view.find({ text: /请输入合法的 IPv4 地址或 localhost/ }))
  } finally {
    await view.unmount()
  }
})
