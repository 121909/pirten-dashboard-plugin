import { assert, mockHost, mount, test } from 'orca/testing'
import { ADDRESS_KEY, DEFAULT_ADDRESS } from './address'
import * as panel from './panel'
import type { DashboardReply } from './protocol'
import { fixtureOnly, snapshotFixture } from './test-fixture'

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
