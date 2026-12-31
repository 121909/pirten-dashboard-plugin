import type { OrcaFrameApi } from 'orca/frame'
import type { DashboardError, DashboardSnapshot, RecentRecord } from './protocol'

const errors: Record<DashboardError | 'invalid_token', string> = {
  unavailable: '无法连接 Pirten 官网，请稍后重试。',
  http: 'Pirten 官网暂时无法提供数据。',
  invalid: 'Pirten 官网未返回可用数据。',
  credentials: '无法读取或保存 Pirten 配置。',
  need_token: '未配置 Token 或 Token 已失效。',
  invalid_token: '无法识别这段 Token，请检查粘贴内容。',
  timeout: 'Pirten 请求超时，稍后重试。',
  rate_limited: 'Pirten 请求受限（429）。'
}
const esc = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hour12: false })
const spendFormat = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 4, maximumFractionDigits: 4
})
const percentFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const standingLabels = new Map([
  ['exempt', '免考核'], ['good', '正常'], ['active', '正常'],
  ['warning', '警告'], ['hold', '维持档位'], ['suspended', '已暂停']
])
const verdictLabels = {
  pass: ['通过', 'success'], fail: ['未通过', 'danger'], covered: ['不计入', 'neutral'],
  pending: ['判定中', 'neutral'], unknown: ['判定未知', 'neutral']
}

const template = `<style>
  :root {--card:#20232b;--muted:#abb3c3;--border:#414653;--accent:#68a7ff;color-scheme:dark}
  :root.light {--card:#fff;--muted:#586173;--border:#d6dce6;--accent:#1468cd;color-scheme:light}
  * {box-sizing:border-box}
  body {margin:0;padding:10px;font:13px/1.55 system-ui,sans-serif;color:var(--orca-foreground,CanvasText);overflow-wrap:anywhere}
  h1 {margin:0;font-size:26px;line-height:1.25}
  p {margin:4px 0}
  .row {display:flex;align-items:center;justify-content:space-between;gap:4px;flex-wrap:wrap}
  .card,details {padding:8px 10px;border:1px solid var(--border);border-radius:8px;background:var(--card);margin:6px 0}
  summary,button,input[type=checkbox] {cursor:pointer}
  summary {font-weight:600}
  details .card {border-width:1px 0 0;border-radius:0;padding:7px 0}
  .muted,small,.card,summary {font-size:12px}
  .muted,small {color:var(--muted)}
  .warning {color:#dc9318}.success {color:#18aa79}.danger {color:#ed596a}
  .badge {background:color-mix(in srgb,currentColor 11%,transparent);padding:1px 6px;border-radius:6px;font-size:12px}
  progress {width:100%;height:9px;accent-color:var(--accent)}
  .metrics {display:grid;grid-template-columns:repeat(4,1fr);gap:3px;margin:4px 0}
  .metrics strong {display:block;font-size:14px}
  button,input {font:inherit;color:inherit;border-radius:6px;background:var(--card);border:1px solid var(--border);padding:4px 8px}
  button:hover {border-color:var(--accent)} button:disabled {opacity:.55;cursor:default}
  label {display:block;margin:4px 0}
  input:not([type=checkbox]) {width:100%;margin-top:4px}
</style>
<header class="row"><b>快照</b><label><input id="auto" type="checkbox" checked> 自动刷新 (30s)</label><button id="refresh">刷新</button></header>
<div id="message" class="warning" role="status" hidden></div>
<div id="pause" class="card warning" role="status" hidden><p id="deadline"></p><button id="retry">重试</button></div>
<div id="overview"></div>
<section id="records"></section>
<details id="settings"><summary>登录设置</summary>
  <p class="muted">直连 free.pirten.com。可粘贴 Token 或包含 auth_token、user_agent 和可选 refresh_token 的 JSON。登录失败时，请核对登录时使用的 User-Agent。</p>
  <label>Pirten Token<input id="secret" type="password" autocomplete="off" maxlength="65536" placeholder="粘贴 Token 或 JSON"></label>
  <button id="saveSecret">保存 Token</button>
</details>`

const time = (value: number | null) => value == null ? '—' : dateFormat.format(value)
const percent = (value: number | null) => value === null ? '—' : `${percentFormat.format(value)}%`
const badge = (label: string, tone = 'neutral') => `<span class="badge ${tone}">${esc(label)}</span>`

function overview(value: DashboardSnapshot) {
  const suspended = value.suspended || value.standing === 'suspended'
  const standing = suspended ? '已暂停' : standingLabels.get(value.standing ?? '') ?? (value.suspended === false ? '未暂停' : '状态未知')
  const metrics = [['通过', value.passed], ['未通过', value.failed], ['已判定', value.judged], ['待判定', value.pending]]
  return `<div class="row"><small>获取于 ${time(value.fetchedAt)}</small>${badge(value.cached === null ? '缓存未知' : value.cached ? '缓存' : '非缓存')}</div>
    <section class="card"><div class="row"><b>质量通过率</b>${badge(standing, suspended ? 'danger' : ['warning', 'hold'].includes(value.standing ?? '') ? 'warning' : 'neutral')}</div>
    <div class="row"><h1>${percent(value.passRate)}</h1><span>目标 ${percent(value.passTarget)}</span>
    ${value.holdTarget === null ? '' : `<small>维持线 ${percent(value.holdTarget)}</small>`}</div>
    ${value.passRate === null ? '' : `<progress aria-label="质量通过率" max="100" value="${value.passRate}"></progress>`}
    <div class="metrics">${metrics.map(([label, count]) => `<div><small>${label}</small><strong>${count ?? '—'}</strong></div>`).join('')}</div>
    <div class="row"><b>今日消费</b><span>${value.todayCostUsd == null ? '—' : spendFormat.format(value.todayCostUsd)}</span></div>
    <div class="row"><b>并发档位 ${value.concurrency ?? '—'}</b>${value.concurrencyMin !== null && value.concurrencyMax !== null ? `<small>范围 ${value.concurrencyMin}–${value.concurrencyMax}</small>` : ''}</div></section>`
}

function record(entry: RecentRecord) {
  const [label, tone] = verdictLabels[entry.verdict]
  const reason = entry.reason || (entry.verdict === 'pass' ? null : '原因未提供')
  const at = entry.judgedAt ?? entry.recordedAt
  return `<div class="card"><div class="row">${badge(label, tone)}<small>采纳 ${esc(entry.adoption ?? '未知')}</small></div>
    ${reason ? `<p>${esc(reason)}</p>` : ''}<p>用户 ${entry.userTurns ?? '—'} 轮 · 助手 ${entry.assistantTurns ?? '—'} 轮</p>
    ${entry.reasonHint ? `<small>${esc(entry.reasonHint)}</small>` : ''}
    ${at !== null ? `<div class="muted">${entry.judgedAt !== null ? '判定' : '记录'}于 ${time(at)}</div>` : ''}</div>`
}

export function mountPanel(doc: Document, { plugin, storage }: Pick<OrcaFrameApi, 'plugin' | 'storage'>) {
  doc.body.innerHTML = template
  const get = (id: string) => doc.getElementById(id)!
  const input = (id: string) => get(id) as HTMLInputElement
  const controller = new AbortController()
  const { signal } = controller
  let busy = false
  let snapshot: DashboardSnapshot | null = null

  function message(text: string) {
    get('message').hidden = !text
    get('message').innerHTML = `<p>${esc(text)}</p>${text && snapshot ? '<small>下方仍显示上一次成功读取的快照。</small>' : ''}`
  }
  function controls() {
    get('refresh').textContent = busy ? '读取中…' : '刷新'
    for (const id of ['retry', 'refresh']) input(id).disabled = busy
    input('saveSecret').disabled = busy || !input('secret').value.trim()
  }
  async function run(failure: string, action: () => Promise<void>, automatic = false) {
    if (signal.aborted || busy) return
    busy = true
    controls()
    if (!automatic) message('')
    try {
      await action()
    } catch {
      if (!signal.aborted && (!automatic || !snapshot)) message(failure)
    } finally {
      busy = false
      if (!signal.aborted) controls()
    }
  }
  async function readSnapshot(automatic = false, retry = false) {
    const reply = await plugin.request(retry ? 'dashboard.retry' : 'dashboard.read', undefined, { signal, timeoutMs: 110_000 })
    if (signal.aborted) return
    get('pause').hidden = !reply.polling
    get('deadline').textContent = reply.polling
      ? `Pirten 限流（429），已暂停轮询。预计 ${time(reply.polling.resume_at * 1000)} 自动重试。${reply.ok ? ' 当前显示上次成功快照。' : ''}` : ''
    if (!reply.ok) {
      if (reply.error === 'need_token') get('settings').setAttribute('open', '')
      if (reply.error === 'rate_limited') message('')
      else if (!automatic || !snapshot || reply.error === 'need_token' || reply.error === 'timeout') message(errors[reply.error])
      return
    }
    snapshot = reply.snapshot
    message('')
    get('overview').innerHTML = overview(snapshot)
    const expanded = (id: string) => doc.getElementById(id)?.hasAttribute('open') ? 'open' : ''
    get('records').innerHTML = `${snapshot.reasons.length ? `<details id="reasons" ${expanded('reasons')}><summary>原因统计</summary>${snapshot.reasons.map(item => `<p>${esc(item.label)} · ${item.count}</p>`).join('')}</details>` : ''}
      <details id="recent" ${expanded('recent')}><summary>最近记录 · ${snapshot.recent.length} 条</summary>${snapshot.recent.map(record).join('') || '<p>暂无记录</p>'}</details>`
  }
  get('secret').oninput = controls
  get('saveSecret').onclick = () => run('无法保存 Token，请重试。', async () => {
    const token = input('secret').value
    input('secret').value = ''
    const reply = await plugin.request('dashboard.saveToken', { token }, { signal, timeoutMs: 110_000 })
    if (signal.aborted) return
    if (!reply.ok) return message(errors[reply.error])
    get('settings').removeAttribute('open')
    snapshot = null
    get('overview').replaceChildren()
    get('records').replaceChildren()
    await readSnapshot()
  })
  const refresh = (automatic = false, retry = false) => run('无法读取 Pirten 看板，请重试。', () => readSnapshot(automatic, retry), automatic)
  get('refresh').onclick = () => refresh()
  get('retry').onclick = () => refresh(false, true)
  get('auto').onchange = () => storage.set('autoRefresh', input('auto').checked).catch(() => message('无法保存刷新设置。'))
  void run('无法读取 Pirten 看板，请重试。', async () => {
    const auto = await storage.get('autoRefresh')
    if (signal.aborted) return
    input('auto').checked = auto !== false
    await readSnapshot()
  })
  const timer = setInterval(() => {
    if (!doc.hidden && input('auto').checked) void refresh(true)
  }, 30_000)
  return () => {
    controller.abort()
    clearInterval(timer)
    input('secret').value = ''
  }
}

if (typeof document !== 'undefined') {
  const dispose = mountPanel(document, window.orca)
  window.addEventListener('pagehide', dispose, { once: true })
}
