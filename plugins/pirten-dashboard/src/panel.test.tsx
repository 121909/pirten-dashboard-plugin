import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { DashboardReply } from './protocol'
import { snapshotFixture } from './test-fixture'

test('loads a snapshot, retains it during a failed refresh and displays recovery', async () => {
  let next: DashboardReply = { ok: true, snapshot: snapshotFixture }
  const host = mockHost({ requests: { 'dashboard.read': () => next } })
  const view = await mount(panel, { host })
  try {
    assert.ok(view.find({ type: 'Heading', text: '87.5%' }))
    assert.ok(view.find({ text: '目标 90%' }))
    assert.ok(view.find({ text: '采纳 不予采用' }))
    assert.ok(view.find({ text: '轮次 · 用户 2 / 助手 3' }))
    assert.ok(view.find({ text: '免考核' }))

    next = { ok: false, error: 'unavailable' }
    await view.press({ text: '刷新' })
    assert.ok(view.find({ text: '下方仍显示上一次成功读取的快照。' }))
    assert.ok(view.find({ type: 'Heading', text: '87.5%' }))

    next = { ok: true, snapshot: { ...snapshotFixture, cached: true, suspended: true, recent: [] } }
    await view.press({ text: '刷新' })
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
