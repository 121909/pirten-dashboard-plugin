import type { OrcaFrameApi } from 'orca/frame'
import { ADDRESS_KEY, BIND_HOST_KEY, DEFAULT_ADDRESS, DEFAULT_BIND_HOST, parseAddress, parseBindHost } from './address'
import type { DashboardSnapshot, GatewayReply, GatewaySnapshot, RecentRecord, TokenReply } from './protocol'
import { accountGroups, escapeHtml as esc, orderKey, renderGraph } from './routes.js'

const errors: Record<Extract<TokenReply, { ok: false }>['error'], string> = {
  unavailable: '无法连接 Pirten 看板。请检查地址和端口。本机自动启动需要 Python 3.10 或更新版本。',
  http: 'Pirten 看板返回了 HTTP 错误。',
  invalid: 'Pirten 看板未返回可用数据。',
  credentials: '无法读取或保存 Pirten 配置。',
  need_token: '未配置 Token 或 Token 已失效。',
  invalid_token: '无法识别这段 Token，请检查粘贴内容。',
  remote: '请在远程看板所在机器上配置 Token。',
  address_changed: '看板地址已更改，请重新打开面板后再保存 Token。'
}
const gatewayWarnings = new Map([
  ['unauthorized', '网关认证失败（401/403）'], ['rate_limited', '网关请求限流（429）'],
  ['not_configured', '网关未配置'], ['upstream_error', '网关上游错误'],
  ['invalid_response', '网关响应异常'], ['unreachable', '网关暂不可用']
])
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
  h2 {font-size:14px;margin:12px 0 5px}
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
<div id="credentials" hidden><label>Pirten Token<input id="secret" type="password" autocomplete="off" maxlength="16384" placeholder="粘贴 Token 或 JSON"></label><button id="saveSecret">保存 Token</button></div>
<div id="remote" class="muted" hidden>${errors.remote}</div>
<div id="overview"></div>
<h2>agent2api 网关 · 路由与限流</h2>
<div id="notice" class="warning" role="status">正在读取网关…</div>
<div id="updated" class="muted"></div><div id="graph"></div><section id="routes"></section>
<section id="records"></section>
<details><summary>看板地址</summary>
  <label>看板基础地址<input id="address" maxlength="2048"></label><button id="saveAddress">保存地址</button>
  <label>本地服务监听地址<input id="bind" maxlength="255"></label><button id="saveBind">保存监听地址</button>
  <p id="hint" class="muted"></p>
</details>`

const time = (value: number | null) => value == null ? '—' : dateFormat.format(value)
const flag = (value: boolean | null) => value === null ? '—' : value ? '是' : '否'
const limit = (value: number | null) => value === 0 ? '未设' : value ?? '—'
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

function accountCard(account: GatewaySnapshot['accounts'][number]) {
  return `<article class="card"><div class="row"><b>${esc(account.name)}</b>${badge(`可用 ${flag(account.available)}`, account.available === false ? 'danger' : account.available ? 'success' : 'neutral')}</div>
    <p>${esc(account.provider)} · 通道 ${esc(account.channel ?? '—')} · 优先级 ${account.priority ?? '—'}</p>
    <b>RPM ${limit(account.maxRpm)} · 并发 ${limit(account.maxConcurrent)} · 排队 ${account.rpmWaitSeconds ?? '—'} 秒</b>
    <p class="muted">启用 ${flag(account.enabled)} · 可跳过 ${flag(account.allowRouteSkip)} · 低余额 ${esc(account.lowBalance)}</p>
    <small>到期 ${time(account.expiresAt)}</small><p>限流规则：${esc(account.rules.join('；') || '—')}</p>
    <b>近期 429${account.events.length ? '' : '：—'}</b>
    ${account.events.map(event => `<p>${esc(event.detail)}</p><small>${time(event.at)} → ${time(event.resetAt)}${event.guessed ? '（估计）' : ''}</small>`).join('')}</article>`
}

function routes(value: GatewaySnapshot, closed: Set<string>) {
  const lines = (values: string[]) => values.map(text => `<p>${esc(text)}</p>`).join('')
  return `<div class="card"><b>模型路由 · 候选账号</b>
    ${value.models.map(model => `<p><b>${esc(model.model)}</b> ${badge(model.state === '候选' ? '有候选账号' : model.state, model.state === '候选' ? 'success' : model.state === '限流中' ? 'warning' : 'neutral')}</p><p>${esc(model.candidates)}</p>`).join('') || '—'}</div>
    <h2>上游账号与限流</h2>
    ${accountGroups(value.graph, value.accounts).map(group => `<details data-group="${group.id}" ${closed.has(group.id) ? '' : 'open'}><summary title="${esc(group.title)}">${esc(group.title)}</summary>${group.accounts.map(accountCard).join('')}</details>`).join('') || '—'}
    <h2>模型路由与可用 Key</h2>${lines(value.providers)}
    ${value.keys.map(entry => `<div class="card"><b>${esc(entry.label)} · 在途 / 并发 ${entry.inFlight ?? '—'} / ${limit(entry.maxConcurrent)}</b>
    ${lines(entry.routes)}<p class="muted">用量：${esc(entry.usage.join('；') || '—')}</p><small>上限：${esc(entry.limit)}</small></div>`).join('') || '—'}`
}

export function mountPanel(doc: Document, { plugin, storage }: Pick<OrcaFrameApi, 'plugin' | 'storage'>) {
  doc.body.innerHTML = template
  const get = (id: string) => doc.getElementById(id)!
  const input = (id: string) => get(id) as HTMLInputElement
  const controller = new AbortController()
  const { signal } = controller
  let address = DEFAULT_ADDRESS
  let busy = false, needsToken = false
  let snapshot: DashboardSnapshot | null = null
  let gateway: GatewayReply | null = null
  let requestId = 0, pending = false
  let order: unknown = []

  function message(text: string) {
    get('message').hidden = !text
    get('message').innerHTML = `<p>${esc(text)}</p>${text && snapshot ? '<small>下方仍显示上一次成功读取的快照。</small>' : ''}`
  }
  function controls() {
    const local = parseAddress(address)?.localPort != null
    get('credentials').hidden = !needsToken || !local
    get('remote').hidden = !needsToken || local
    get('refresh').textContent = busy ? '读取中…' : '刷新'
    for (const id of ['address', 'bind', 'secret', 'saveAddress', 'saveBind', 'refresh']) input(id).disabled = busy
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
  function resetGateway() {
    requestId++
    pending = false
    gateway = null
    for (const id of ['updated', 'graph', 'routes']) get(id).replaceChildren()
    get('notice').textContent = '正在读取网关…'
  }
  function saveOrder(next: string[]) {
    order = next
    const saved = next.length ? storage.set(orderKey, next) : storage.delete(orderKey)
    void saved.catch(() => { get('notice').textContent = '无法保存排序，仅本次有效。' })
  }
  async function readGateway() {
    if (pending || Date.now() < (gateway?.pause?.resumeAt ?? 0)) return
    const id = ++requestId
    pending = true
    let reply: GatewayReply
    try {
      reply = await plugin.request('dashboard.gateway', undefined, { signal, timeoutMs: 15_000 })
    } catch {
      reply = { snapshot: null, pause: { reason: 'unreachable', resumeAt: null } }
    }
    if (signal.aborted || id !== requestId) return
    pending = false
    const previous = gateway?.snapshot
    if (reply.pause) {
      const delay = reply.pause.reason === 'unauthorized' ? 300_000 : 60_000
      const resumeAt = (reply.pause.resumeAt ?? 0) > Date.now() ? reply.pause.resumeAt : Date.now() + delay
      reply = { snapshot: reply.snapshot ?? previous ?? null, pause: { ...reply.pause, resumeAt } }
    }
    gateway = reply
    const { snapshot: value, pause } = reply
    get('notice').textContent = pause ? `${gatewayWarnings.get(pause.reason) ?? '网关暂不可用'} · 退避至 ${time(pause.resumeAt)}${value ? ' · 显示上次成功快照' : ''}` : ''
    if (!value) return
    get('updated').textContent = `更新于 ${time(value.fetchedAt)} · 缓存 ${flag(value.cached)} · 可用 Key ${value.usableKeyCount ?? '—'}`
    if (value.fetchedAt != null && previous?.fetchedAt === value.fetchedAt) return
    try {
      const closed = new Set(Array.from(get('routes').querySelectorAll('details:not([open])'), item => item.getAttribute('data-group')!))
      get('routes').innerHTML = routes(value, closed)
      renderGraph(get('graph'), value.graph, order, saveOrder)
    } catch {
      get('notice').textContent = '网关响应异常'
    }
  }
  async function readSnapshot(automatic = false) {
    const local = parseAddress(address)?.localPort != null
    if (!local) void readGateway()
    const reply = await plugin.request('dashboard.read', undefined, { signal, timeoutMs: 110_000 }).finally(() => {
      if (local && !signal.aborted) void readGateway()
    })
    if (signal.aborted) return
    if (!reply.ok) {
      needsToken ||= reply.error === 'need_token'
      if (!automatic || !snapshot || reply.error === 'need_token') message(errors[reply.error])
      return
    }
    snapshot = reply.snapshot
    needsToken = false
    input('secret').value = ''
    message('')
    get('overview').innerHTML = overview(snapshot)
    const expanded = (id: string) => doc.getElementById(id)?.hasAttribute('open') ? 'open' : ''
    get('records').innerHTML = `${snapshot.reasons.length ? `<details id="reasons" ${expanded('reasons')}><summary>原因统计</summary>${snapshot.reasons.map(item => `<p>${esc(item.label)} · ${item.count}</p>`).join('')}</details>` : ''}
      <details id="recent" ${expanded('recent')}><summary>最近记录 · ${snapshot.recent.length} 条</summary>${snapshot.recent.map(record).join('') || '<p>暂无记录</p>'}</details>`
  }
  function bindHint() {
    const host = parseBindHost(input('bind').value)
    get('hint').textContent = !host || host === DEFAULT_BIND_HOST ? '' :
      `非回环监听会允许局域网其他设备读取看板（修改 Token 仍需插件密钥）。${host === '0.0.0.0' ? '可通过本机局域网 IP 加端口访问。' : ''}`
  }
  get('bind').oninput = bindHint
  get('secret').oninput = controls
  get('saveSecret').onclick = () => run('无法保存 Token，请重试。', async () => {
    const token = input('secret').value
    input('secret').value = ''
    if (!token.trim()) return
    const reply = await plugin.request('dashboard.saveToken', { address, token }, { signal, timeoutMs: 115_000 })
    if (signal.aborted) return
    if (reply.ok) await readSnapshot()
    else message(errors[reply.error])
  })
  get('saveAddress').onclick = () => run('无法保存看板地址，请重试。', async () => {
    const next = parseAddress(input('address').value)
    if (!next) return message('请输入 HTTP 或 HTTPS 基础地址，例如 http://127.0.0.1:8765。')
    await storage.set(ADDRESS_KEY, next.origin)
    if (signal.aborted) return
    if (next.origin !== address) {
      resetGateway()
      snapshot = null
      needsToken = false
      input('secret').value = ''
      get('overview').replaceChildren()
      get('records').replaceChildren()
    }
    address = input('address').value = next.origin
    await readSnapshot()
  })
  get('saveBind').onclick = () => run('无法保存监听地址，请重试。', async () => {
    const next = parseBindHost(input('bind').value)
    if (!next) return message('请输入合法的 IPv4 地址或 localhost，例如 127.0.0.1。')
    await storage.set(BIND_HOST_KEY, next)
    if (signal.aborted) return
    resetGateway()
    input('bind').value = next
    bindHint()
    await readSnapshot()
  })
  const refresh = (automatic = false) => run('无法读取 Pirten 看板，请重试。', () => readSnapshot(automatic), automatic)
  get('refresh').onclick = () => refresh()
  get('auto').onchange = () => storage.set('autoRefresh', input('auto').checked).catch(() => message('无法保存刷新设置。'))
  void run('无法读取 Pirten 看板，请重试。', async () => {
    const [saved, bind, auto, savedOrder] = await Promise.all([
      storage.get(ADDRESS_KEY), storage.get(BIND_HOST_KEY), storage.get('autoRefresh'), storage.get(orderKey)
    ])
    if (signal.aborted) return
    address = input('address').value = parseAddress(saved)?.origin ?? DEFAULT_ADDRESS
    input('bind').value = parseBindHost(bind) ?? DEFAULT_BIND_HOST
    input('auto').checked = auto !== false
    order = savedOrder
    bindHint()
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
