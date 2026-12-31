import { test } from 'node:test'
import { assert, mockHost } from 'orca/testing'
import { ADDRESS_KEY, BIND_HOST_KEY, DEFAULT_ADDRESS } from './address'
import { toGatewayReply } from './dashboard'
import { mountFrame } from './test-panel'
import { orderKey } from './routes.js'
import type { DashboardReply, DashboardSnapshot } from './protocol'
import { fixtureOnly, gatewayFixture, snapshotFixture } from './test-fixture'

const autoRefreshSwitch = { type: 'Switch', label: '自动刷新 (30s)' }
const recentRecords = { type: 'Collapsible', label: '最近记录' }
const refreshIntervalMs = 30_000

test('gateway SVG, grouping, masking, scoped flow and saved order survive reopening the HTML panel', async () => {
  const names = ['四个字符', 'abcxy', '157****4321', 'abcdef123456']
  const accounts = names.map((name, index) => ({
    ...gatewayFixture.accounts[0], id: `account-${index}`, name, provider: index === 3 ? 'other' : 'example',
    rateLimits: index === 2 ? [{ model: 'gpt-6.3-astra', state: 'active', status: 429 }] : [],
    lowBalance: index === 1, enabled: index !== 3
  }))
  const data = {
    ...gatewayFixture, accounts, modelsByProvider: { example: ['gpt-6.3-astra'], other: ['gpt-6.1-sol'] },
    providerNames: { example: '示例线路', other: '备用线路' },
    gptModels: [{ model: 'gpt-6.3-astra', accounts: accounts.slice(0, 3), providers: ['example'] }],
    keys: [{ ...gatewayFixture.keys[0], inFlight: 2, allowedRoutingGroups: [], allowedAccounts: ['account-1'] }]
  }
  const host = mockHost({ requests: {
    'dashboard.read': () => ({ ok: true, snapshot: snapshotFixture }),
    'dashboard.gateway': () => toGatewayReply(data)
  } })
  const view = await mountFrame(host)
  let first = ''
  try {
    const serialized = JSON.stringify(toGatewayReply(data)) + view.tree()
    for (const name of names.slice(1)) assert.equal(serialized.includes(name), false)
    for (const name of ['四个字符', 'abc***', '157***', 'abcdef***']) assert.ok(view.tree().includes(name))
    const doc = view.document
    assert.equal(doc.querySelectorAll('#routes details').length, 2)
    assert.match(doc.querySelector('#routes summary')!.textContent!, /示例线路 · 3 个账号 · 可用 3 · 低余额 1 · 冷却 1/)
    assert.ok(!doc.querySelector('#routes summary')!.textContent!.includes('exa***'))
    assert.ok(!doc.querySelector('#graph')!.outerHTML.includes('exa***'))
    assert.equal(doc.querySelectorAll('path.route-edge').length, 6)
    assert.equal(doc.querySelectorAll('path.flow').length, 2)
    const graph = doc.querySelector('#graph')!
    const style = graph.querySelector('style')!.textContent!
    assert.match(style, /\.route-edge \{[^}]*stroke:var\(--line\);stroke-width:1\.2/)
    assert.equal(/(?:\.route-edge|\.unavailable rect) \{[^}]*(dash|animation)/.test(style), false)
    assert.match(style, /\.unavailable rect \{fill:color-mix/)
    assert.match(style, /\.flow \{[^}]*stroke:var\(--flow\);stroke-width:3;stroke-dasharray:/)
    assert.match(style, /prefers-reduced-motion:no-preference\) \{\s*\.route-map \.flow \{animation:route-flow/)
    assert.match(style, /@keyframes route-flow .*stroke-dashoffset:-/)
    for (const label of ['实线 = 参与本路由', '蓝色流动 = 有请求在途（仅限定范围推断）', '可用', '低余额', '429 冷却', '不可用', '未知', '在途仅按限定范围 Key 的允许名单推断，并非实际命中']) assert.ok(graph.textContent!.includes(label))
    graph.querySelectorAll('path.route-edge').forEach(edge => {
      const active = edge.classList.contains('flow')
      const marker = active ? 'flow-arrow' : 'route-arrow'
      assert.ok(graph.querySelector(`marker#${marker} polygon`))
      assert.equal(edge.getAttribute('marker-end'), `url(#${marker})`)
      assert.match(edge.querySelector('title')!.textContent!, active ? / → .*有请求在途.*Key #2 在途 2，限定模型、Provider、账号$/ : / → .*未推断到在途请求$/)
      if (!active) assert.equal(/dash|animation|flow/.test(edge.outerHTML), false)
    })
    assert.match(graph.querySelector('path.flow[data-to^="a-"] title')!.textContent!, /示例线路 → abc\*\*\*/)
    const providerLabels = Array.from(graph.querySelectorAll('[data-node^="p-"]')).map(node => node.textContent!)
    assert.ok(providerLabels.some(text => text.includes('示例线路')))
    assert.ok(providerLabels.some(text => text.includes('备用线路')))
    for (const name of names.slice(1)) assert.equal(graph.outerHTML.includes(name), false)
    const nodes = doc.querySelectorAll<SVGGElement>('[data-node^="a-"]')
    const statuses = ['candidate', 'low', 'limited', 'unavailable']
    nodes.forEach((node, index) => assert.ok(node.classList.contains(statuses[index])))
    assert.equal(doc.querySelector('path.flow[data-to^="a-"]')?.getAttribute('data-to'), nodes[1].dataset.node)
    first = nodes[0].dataset.node!
    const svg = doc.querySelector('svg')!
    svg.onkeydown!.call(svg, { target: nodes[0], key: 'ArrowDown', preventDefault() {} } as unknown as KeyboardEvent)
    await view.settled()
    const saved = host.data().storage[orderKey] as string[]
    assert.ok(saved.every(id => /^[map]-[a-z0-9]+$/.test(id)))
    assert.equal(saved.at(-3), first)
  } finally {
    await view.unmount()
  }
  data.keys[0].inFlight = 0
  const reopened = await mountFrame(host)
  try {
    assert.equal(reopened.document.querySelectorAll('path.flow').length, 0)
    assert.equal(reopened.document.querySelectorAll('[data-node^="a-"]')[1].getAttribute('data-node'), first)
    await reopened.press({ text: '恢复默认顺序' })
    assert.equal(host.data().storage[orderKey], undefined)
    assert.equal(reopened.document.querySelector('[data-node^="a-"]')?.getAttribute('data-node'), first)
  } finally {
    await reopened.unmount()
  }
})

test('panel shows only a summary for unscoped in-flight keys and highlights only scoped paths', async () => {
  const unscoped = {
    ...gatewayFixture,
    keys: [{ ...gatewayFixture.keys[0], inFlight: 2, allowedModels: [], allowedProviders: [],
      allowedAccounts: [], allowedRoutingGroups: [] }]
  }
  const host = mockHost({ requests: {
    'dashboard.read': () => ({ ok: true, snapshot: snapshotFixture }),
    'dashboard.gateway': () => toGatewayReply(unscoped)
  } })
  const view = await mountFrame(host)
  try {
    const graph = view.document.querySelector('#graph')!
    assert.equal(graph.querySelectorAll('path.flow').length, 0)
    assert.equal(graph.querySelectorAll('path.route-edge').length, 4)
    const summary = graph.querySelector('.inflight-summary')!
    assert.match(summary.textContent!, /Key #2 在途 2（未限定模型，无法定位到具体路由）/)
    assert.ok(graph.innerHTML.indexOf('inflight-summary') < graph.innerHTML.indexOf('<svg'))
    assert.ok(graph.textContent!.includes('当前无可按范围定位的在途请求'))
  } finally {
    await view.unmount()
  }

  const scoped = {
    ...unscoped, keys: [{ ...unscoped.keys[0], allowedRoutingGroups: [], allowedAccounts: ['first'] }]
  }
  const scopedHost = mockHost({ requests: {
    'dashboard.read': () => ({ ok: true, snapshot: snapshotFixture }),
    'dashboard.gateway': () => toGatewayReply(scoped)
  } })
  const scopedView = await mountFrame(scopedHost)
  try {
    const graph = scopedView.document.querySelector('#graph')!
    assert.equal(graph.querySelector('.inflight-summary'), null)
    const flows = Array.from(graph.querySelectorAll('path.flow'))
    assert.equal(flows.length, 2)
    assert.match(flows[0].querySelector('title')!.textContent!, /gpt-6\.3-astra → 示例线路.*限定账号/)
    assert.match(flows[1].querySelector('title')!.textContent!, /示例线路 → 东区一号.*限定账号/)
  } finally {
    await scopedView.unmount()
  }

  const idle = { ...scoped, keys: [{ ...scoped.keys[0], inFlight: 0 }] }
  const idleHost = mockHost({ requests: {
    'dashboard.read': () => ({ ok: true, snapshot: snapshotFixture }),
    'dashboard.gateway': () => toGatewayReply(idle)
  } })
  const idleView = await mountFrame(idleHost)
  try {
    const graph = idleView.document.querySelector('#graph')!
    assert.equal(graph.querySelectorAll('path.flow').length, 0)
    assert.equal(graph.querySelector('.inflight-summary'), null)
    assert.ok(graph.textContent!.includes('当前无在途请求'))
  } finally {
    await idleView.unmount()
  }
})

test('shows gateway limits, model candidates and anonymous routes without expanding any section', async () => {
  const host = mockHost({ requests: {
    'dashboard.read': () => ({ ok: true, snapshot: snapshotFixture }),
    'dashboard.gateway': () => toGatewayReply(gatewayFixture)
  } })
  const view = await mountFrame(host)
  try {
    for (const text of [
      'agent2api 网关 · 路由与限流', '上游账号与限流', '模型路由与可用 Key',
      'gpt-6.3-astra', '有候选账号', '东区一号（候选）、西区二号（不可用）', 'gpt-6.2-sol', '东区一号（限流中）',
      'gpt-6.1-sol', '未配置路由', /可用 Key 3/, /通道 direct · 优先级 0/, /可用 否/,
      'RPM 30 · 并发 2 · 排队 4 秒', 'RPM — · 并发 — · 排队 — 秒', /低余额 warn · 2.5/,
      /rpm · wait · 30 · 1m/, /account · skip · 停用 · requests · >= · 80 · 1h/,
      /429 · quota_exceeded · model · 限流中/, /（估计）/, '示例线路：gpt-6.3-astra、gpt-6.2-sol',
      'Key #2 · 在途 / 并发 0 / 4', '模型 (allow)：gpt-6.3-astra', 'Provider (allow)：示例线路',
      '账号 (allow)：东区一号', '路由组 (deny)：daily', /daily：7 请求 \/ 42 tokens/, /daily.maxRequests 80/
    ]) assert.ok(view.find({ text }), String(text))
    const tree = JSON.stringify(view.tree())
    assert.equal(/额度状态|账号挡位|sk-/i.test(tree) || tree.includes(fixtureOnly), false)
    assert.ok(tree.indexOf('今日消费') < tree.indexOf('agent2api') && tree.indexOf('agent2api') < tree.indexOf('最近记录'))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('honors gateway pauses while dashboard refreshes and recovers without losing cached routes', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_768_917_600_000 })
  let reads = 0
  let gatewayReads = 0
  const resume = Date.now() / 1000 + 90
  const host = mockHost({ requests: {
    'dashboard.read': () => ({ ok: true, snapshot: { ...snapshotFixture, passRate: ++reads } }),
    'dashboard.gateway': () => {
      gatewayReads++
      if (gatewayReads === 1) return toGatewayReply({
        ...gatewayFixture, cached: true, polling: { state: 'paused', reason: 'rate_limited', resume_at: resume }
      })
      if (gatewayReads === 2) throw new Error(fixtureOnly)
      return toGatewayReply(gatewayFixture)
    }
  } })
  const view = await mountFrame(host)
  try {
    assert.ok(view.find({ text: /429.*退避至.*上次成功快照/ }))
    assert.ok(view.find({ text: /缓存 是/ }))
    await view.press({ text: '刷新' })
    mock.timers.tick(60_000)
    await view.settled()
    assert.equal(gatewayReads, 1)
    assert.ok(reads >= 3)
    mock.timers.tick(30_000)
    await view.settled()
    assert.ok(view.find({ text: /暂不可用.*退避至/ }))
    assert.ok(view.find({ text: '东区一号（限流中）' }))
    assert.equal(JSON.stringify(view.tree()).includes(fixtureOnly), false)
    await view.press({ text: '刷新' })
    assert.equal(gatewayReads, 2)
    mock.timers.tick(60_000)
    await view.settled()
    assert.equal(gatewayReads, 3)
    assert.equal(view.find({ text: /退避至/ }), null)
    assert.ok(view.find({ text: /缓存 否/ }))
  } finally {
    await view.unmount()
  }
})

test('gateway authentication failure does not block records or persist across address changes', async () => {
  let reads = 0
  const host = mockHost({ requests: {
    'dashboard.read': () => ({ ok: true, snapshot: snapshotFixture }),
    'dashboard.gateway': () => ++reads === 1 ? toGatewayReply(null, 401) : toGatewayReply(gatewayFixture)
  } })
  const view = await mountFrame(host)
  try {
    assert.ok(view.find({ text: /401\/403.*退避至/ }))
    await view.toggle(recentRecords)
    assert.ok(view.find({ text: '采纳 不予采用' }))
    await view.press({ text: '刷新' })
    assert.equal(reads, 1)
    await view.toggle({ type: 'Collapsible', label: '看板地址' })
    await view.type({ label: '看板基础地址' }, 'https://new.example')
    await view.press({ text: '保存地址' })
    assert.ok(view.find({ text: 'gpt-6.3-astra' }))
    assert.equal(view.find({ text: /退避至/ }), null)
  } finally {
    await view.unmount()
  }
})

test('shows today’s spending and opens recent records only when requested', async () => {
  let next = snapshotFixture
  const host = mockHost({ requests: { 'dashboard.read': () => ({ ok: true, snapshot: next }) } })
  const view = await mountFrame(host)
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

test('keeps the snapshot and manual error during a failed automatic retry, then displays recovery', async ({ mock }) => {
  mock.timers.enable({ apis: ['setInterval'] })
  let next: DashboardReply = { ok: true, snapshot: snapshotFixture }
  const host = mockHost({ requests: { 'dashboard.read': () => next } })
  const view = await mountFrame(host)
  try {
    assert.ok(view.find({ type: 'Heading', text: '87.5%' }))
    assert.ok(view.find({ text: '目标 90%' }))
    await view.toggle(recentRecords)
    assert.ok(view.find({ text: '采纳 不予采用' }))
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
  const view = await mountFrame(host)
  try {
    await view.toggle(recentRecords)
    const badge = view.find({ type: 'Badge', text: '判定中' })
    assert.ok(badge)
    assert.ok(badge.classList.contains('neutral'))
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
  const view = await mountFrame(host)
  try {
    await view.toggle(recentRecords)
    const badge = view.find({ type: 'Badge', text: '不计入' })
    assert.ok(badge)
    assert.ok(badge.classList.contains('neutral'))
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
    requests: {
      'dashboard.read': () => next,
      'dashboard.saveToken': input => {
        assert.deepEqual(input, { address: DEFAULT_ADDRESS, token: fixtureOnly })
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
