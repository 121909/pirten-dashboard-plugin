import type { OrcaFrameApi } from 'orca/frame'
import { ADDRESS_KEY, BIND_HOST_KEY, DEFAULT_ADDRESS, DEFAULT_BIND_HOST, parseAddress, parseBindHost } from './address'
import { MAX_ACCOUNT_BYTES, type AccountDetails, type AccountStatus } from './protocol'
import type { DashboardSnapshot, RecentRecord, TokenReply } from './protocol'
const esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!)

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
  pass: ['合格', 'success'], fail: ['未通过', 'danger'], covered: ['不计入判定条数', 'neutral'],
  retracted: ['已撤回', 'neutral'],
  pending: ['判定中', 'neutral'], unknown: ['判定未知', 'neutral']
}

const template = `<style>
  :root {--card:#20232b;--muted:#abb3c3;--border:#414653;--accent:#68a7ff;color-scheme:dark}
  :root.light {--card:#fff;--muted:#586173;--border:#d6dce6;--accent:#1468cd;color-scheme:light}
  * {box-sizing:border-box}
  body {margin:0;padding:10px;font:13px/1.55 system-ui,sans-serif;color:var(--orca-foreground,CanvasText);overflow-wrap:anywhere}
  #records {content-visibility:auto;contain:layout style}
  .account + .account {margin-top:18px;border-top:2px solid var(--border);padding-top:10px}
  .account-name {font-size:14px;line-height:1.35;min-width:0}
  .account > .card:first-child {margin-top:0}
  h1 {margin:0;font-size:26px;line-height:1.25}
  p {margin:4px 0}
  .row {display:flex;align-items:center;justify-content:space-between;gap:4px;flex-wrap:wrap}
  .card,details {padding:8px 10px;border:1px solid var(--border);border-radius:8px;background:var(--card);margin:6px 0}
  summary,button,input[type=checkbox] {cursor:pointer}
  summary {font-weight:600}
  details .card {border-width:1px 0 0;border-radius:0;padding:7px 0}
  .session-details {overflow:hidden}
  .session-scroll {max-height:280px;overflow:auto;overscroll-behavior:contain;padding:2px 4px 2px 0;scrollbar-color:var(--accent) transparent}
  .session-scroll::-webkit-scrollbar {width:8px}
  .session-scroll::-webkit-scrollbar-thumb {background:var(--border);border-radius:8px}
  .session-scroll::-webkit-scrollbar-thumb:hover {background:var(--accent)}
  .session-scroll > .card:first-of-type {margin-top:4px}
  .session-times {font-variant-numeric:tabular-nums;margin-top:4px}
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
<section id="records"></section>
<details id="importAccount"><summary>导入账号</summary>
  <p class="muted">仅向 ${DEFAULT_ADDRESS} 新增附加账号。HTTP 明文传输，请仅在可信内网使用。</p>
  <p id="importHint" class="warning" hidden>请先保存默认 hostdzire 地址。</p>
  <label>粘贴账号 JSON<input id="accountText" type="password" autocomplete="off" spellcheck="false"></label>
  <label>或选择账号文件<input id="accountFile" type="file" accept=".json,application/json"></label>
  <p class="muted">每次一份 credentials.json，UTF-8，最大 16 KiB。最多 7 个附加账号。</p>
  <button id="submitAccount">确认导入</button>
  <div id="importStatus" role="status"></div>
</details>
<div id="actionStatus" role="status"></div>
<details><summary>看板地址</summary>
  <label>看板基础地址<input id="address" maxlength="2048"></label><button id="saveAddress">保存地址</button>
  <label>本地服务监听地址<input id="bind" maxlength="255"></label><button id="saveBind">保存监听地址</button>
  <p id="hint" class="muted"></p>
</details>`

const time = (value: number | null) => value == null ? '—' : dateFormat.format(value)
const percent = (value: number | null) => value === null ? '—' : `${percentFormat.format(value)}%`
const badge = (label: string, tone = 'neutral') => `<span class="badge ${tone}">${esc(label)}</span>`

const resumeLabels = {
  retry_after: '上游 Retry-After', upstream_reset: '上游重置时间',
  beijing_midnight: '北京时间零点', retry_backoff: '恢复探测失败，稍后重试'
}

function accountRow(account: AccountStatus, index: number) {
  const label = `${index === 0 ? '主账号' : `账号 ${index + 1}`} · ${account.prefix ? `${account.prefix}…` : '未提供用户名'}`
  const paused = account.polling === 'paused'
  const status = paused ? `${account.limited ? '429 / 限流 · ' : ''}暂停轮询`
    : account.state === 'login' ? '需重新登录' : account.state === 'loading' ? '读取中'
      : account.state !== 'ready' ? '读取失败' : account.polling === 'active' ? '轮询正常 · 未限流' : '轮询状态未知'
  const recovery = paused ? `<p>下次探测：${time(account.resumeAt)}${account.resumeSource ? ` · ${resumeLabels[account.resumeSource]}` : ''}</p>` : ''
  const metrics = index && !account.details && account.state === 'ready'
    ? `<small>通过率 ${percent(account.passRate)} · 并发 ${account.concurrency ?? '—'} · 今日 ${account.todayCostUsd === null ? '—' : spendFormat.format(account.todayCostUsd)}</small>` : ''
  return `<div class="card"><div class="row"><b class="account-name">${esc(label)}</b>${badge(status, paused || account.state !== 'ready' ? 'warning' : 'neutral')}</div>
    ${recovery}${account.suspended ? badge('账号已暂停', 'danger') : ''}${paused ? badge(account.cached ? '上次缓存' : '暂无快照') : ''}${metrics}</div>`
}

function accountNotices({ tier, quota }: AccountDetails) {
  const lines = (items: (string | null)[]) => items.filter(Boolean).map(item => `<p>${esc(item)}</p>`).join('')
  const allowance = [tier?.allowance, tier?.allowanceUsd == null ? null : spendFormat.format(tier.allowanceUsd)].filter(Boolean).join(' ')
  const benefits = tier?.benefits.length ? [tier.benefitsLabel, tier.benefits.join('、')].filter(Boolean).join(' · ') : null
  const tierCard = tier ? `<section class="card"><div class="row"><b>账号档位 · ${esc(tier.name)}</b>
    ${tier.status ? badge(tier.status) : ''}</div>${lines([allowance, tier.compute, tier.review, benefits])}</section>` : ''
  const quotaCard = quota ? `<section class="card"><b>${esc(quota.title ?? '额度提示')}</b>
    ${quota.historical ? badge('历史记录') : ''}${lines([quota.status, quota.at ? time(quota.at) : null, quota.recovery])}</section>` : ''
  return tierCard + quotaCard
}

function overview(value: AccountDetails) {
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
    <div class="row"><b>并发档位 ${value.concurrency ?? '—'}</b>${value.concurrencyMin !== null && value.concurrencyMax !== null ? `<small>范围 ${value.concurrencyMin}–${value.concurrencyMax}</small>` : ''}</div></section>${accountNotices(value)}`
}

function record(entry: RecentRecord, actionable: boolean) {
  const [label, tone] = verdictLabels[entry.verdict]
  const reason = entry.reason || (entry.verdict === 'fail' || entry.verdict === 'covered' ? '原因未提供' : null)
  return `<article class="card"><div class="row">${badge(label, tone)}<small>采用状态：${esc(entry.adoption ?? '未知')}</small></div>
    <p>用户 ${entry.userTurns ?? '—'} 轮 · 助手 ${entry.assistantTurns ?? '—'} 轮</p>
    ${reason ? `<p>${entry.verdict === 'covered' ? '不计入原因：' : ''}<span>${esc(reason)}</span></p>` : ''}
    ${entry.reasonHint ? `<small>${esc(entry.reasonHint)}</small>` : ''}
    ${actionable && entry.workerRef ? `<small class="worker-link">推定关联 · ${esc(entry.workerRef)}</small>` : ""}
    <div class="muted session-times">本步录制：${time(entry.recordedAt)}<br>结算：${time(entry.judgedAt)}<br>冷静期截止：${time(entry.deadline)}</div>
    ${actionable && entry.actionId ? `<div class="retract"><button>撤回</button><div hidden>
      <p class="warning">确认撤回这条会话？此操作不可恢复，已通过或判定中的会话会计为未通过。</p>
      <button>取消</button> <button>确认撤回</button></div></div>` : ''}
    </article>`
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

  function message(text: string) {
    get('message').hidden = !text
    get('message').innerHTML = `<p>${esc(text)}</p>${text && snapshot ? '<small>下方仍显示上一次成功读取的快照。</small>' : ''}`
  }
  function controls() {
    const local = parseAddress(address)?.localPort != null
    get('credentials').hidden = !needsToken || !local
    get('remote').hidden = !needsToken || local
    get('importHint').hidden = address === DEFAULT_ADDRESS
    for (const id of ['accountText', 'accountFile', 'submitAccount']) {
      input(id).disabled = busy || address !== DEFAULT_ADDRESS
    }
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
  async function readSnapshot(automatic = false) {
    const reply = await plugin.request('dashboard.read', undefined, { signal, timeoutMs: 110_000 })
    if (signal.aborted) return
    if (!reply.ok) {
      needsToken ||= reply.error === 'need_token'
      if (!automatic || !snapshot || reply.error === 'need_token') message(errors[reply.error])
      return
    }
    const current = snapshot = reply.snapshot
    needsToken = false
    input('secret').value = ''
    message('')
    const renderAccount = (account: AccountStatus | undefined, index: number) => {
      const heading = account ? accountRow(account, index) : ''
      const details = index === 0 ? current : account?.details
      if (!details || (account && account.state !== 'ready')) return `<section class="account">${heading}</section>`
      const id = index === 0 ? 'sessions' : `sessions-${account!.id}`
      const open = doc.getElementById(id)?.hasAttribute('open') ?? true
      const actionable = index === 0 && current.localActions === true
      const hint = index > 0 ? '附加账号 · 只读' : actionable
        ? '仅冷静期内的可撤回会话允许操作。' : '当前只读 · 仅服务本机回环可撤回，Windows 不开放。'
      return `<section class="account">${heading}${overview(details)}
        <details id="${esc(id)}" class="session-details" ${open ? 'open' : ''}><summary>会话操作 · ${details.recent.length} 条</summary>
        <div class="session-scroll" role="region" aria-label="会话操作列表"><small>${hint}</small>${details.recent.map(entry => record(entry, actionable)).join('') || '<p>暂无记录</p>'}</div>
        </details></section>`
    }
    get('records').innerHTML = current.accounts?.length
      ? current.accounts.map(renderAccount).join('') : renderAccount(undefined, 0)
    if (!current.localActions || !doc.getElementById('sessions')) return
    const cards = get('sessions').querySelectorAll('article')
    current.recent.forEach((entry, index) => {
      const area = cards[index].querySelector<HTMLElement>('.retract')
      if (!area || !entry.actionId) return
      const id = entry.actionId
      const [start, cancel, confirm] = Array.from(area.querySelectorAll('button'))
      const prompt = area.querySelector('div')!
      start.onclick = () => {
        if (busy) return
        start.hidden = true
        prompt.hidden = false
      }
      cancel.onclick = () => {
        prompt.hidden = true
        start.hidden = false
      }
      confirm.onclick = () => run('撤回结果未知，请刷新核对。', async () => {
        if (prompt.hidden || !area.isConnected) return
        get('sessions').querySelectorAll('.retract').forEach(item => item.remove())
        const status = get('actionStatus')
        if (!entry.deadline || entry.deadline <= Date.now()) {
          status.textContent = '已超过冷静期，请刷新。'
          return
        }
        status.textContent = '正在撤回…'
        const reply = await plugin.request('dashboard.retract', { address, id, confirmed: true }, { signal, timeoutMs: 25_000 })
          .catch(() => ({ ok: false, error: 'failed' } as const))
        if (signal.aborted) return
        status.textContent = reply.ok ? '已撤回。' : {
          denied: '仅服务本机回环可撤回。', expired: '会话已变化或过期，请刷新。', limited: '已限流，请稍后刷新。',
          failed: '撤回未确认，请刷新核对，不会自动重试。'
        }[reply.error]
        if (reply.ok || reply.error === 'limited') await readSnapshot()
      })
    })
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
  function clearImport() {
    input('accountText').value = ''
    input('accountFile').value = ''
  }
  const importStatus = get('importStatus')
  const invalidAccount = '请选择一份有效的账号 JSON 或粘贴其内容，最大 16 KiB。'
  get('submitAccount').onclick = () => run('导入结果未知，请刷新核对。', async () => {
    if (address !== DEFAULT_ADDRESS) return
    const file = input('accountFile').files?.[0]
    let content = input('accountText').value
    clearImport()
    importStatus.textContent = invalidAccount
    if (file) {
      if (content || file.size > MAX_ACCOUNT_BYTES) return
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
      } catch {
        return
      }
    }
    if (signal.aborted || !content.trim() || new TextEncoder().encode(content).length > MAX_ACCOUNT_BYTES) return
    importStatus.textContent = '正在导入…'
    const reply = await plugin.request('dashboard.importAccount', { address, content }, { signal, timeoutMs: 15_000 })
      .catch(() => ({ ok: false, error: 'failed' } as const))
    if (signal.aborted) return
    importStatus.textContent = reply.ok ? '已新增账号。登录状态以刷新结果为准。' : {
      invalid: invalidAccount, denied: '地址已更改或来源不允许，请核对后再导入。',
      full: '附加账号已满。', unsupported: '当前服务不支持导入，请先更新独立服务。',
      failed: '导入结果未知，请刷新核对，不会自动重试。'
    }[reply.error]
    if (reply.ok) {
      try {
        await readSnapshot()
      } catch {
        if (!signal.aborted) message('账号已导入，暂时无法刷新看板。')
      }
    }
  })
  get('saveAddress').onclick = () => run('无法保存看板地址，请重试。', async () => {
    const next = parseAddress(input('address').value)
    if (!next) return message('请输入 HTTP 或 HTTPS 基础地址，例如 http://127.0.0.1:8765。')
    await storage.set(ADDRESS_KEY, next.origin)
    if (signal.aborted) return
    if (next.origin !== address) {
      clearImport()
      importStatus.textContent = ''
      snapshot = null
      needsToken = false
      input('secret').value = ''
      get('actionStatus').replaceChildren()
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
    input('bind').value = next
    bindHint()
    await readSnapshot()
  })
  const refresh = (automatic = false) => run('无法读取 Pirten 看板，请重试。', () => readSnapshot(automatic), automatic)
  get('refresh').onclick = () => refresh()
  get('auto').onchange = () => storage.set('autoRefresh', input('auto').checked).catch(() => message('无法保存刷新设置。'))
  void run('无法读取 Pirten 看板，请重试。', async () => {
    const [saved, bind, auto] = await Promise.all([
      storage.get(ADDRESS_KEY), storage.get(BIND_HOST_KEY), storage.get('autoRefresh')
    ])
    if (signal.aborted) return
    address = input('address').value = parseAddress(saved)?.origin ?? DEFAULT_ADDRESS
    input('bind').value = parseBindHost(bind) ?? DEFAULT_BIND_HOST
    input('auto').checked = auto !== false
    bindHint()
    await readSnapshot()
  })
  const timer = setInterval(() => {
    if (!doc.hidden && input('auto').checked) void refresh(true)
  }, 30_000)
  return () => {
    controller.abort()
    clearImport()
    clearInterval(timer)
    input('secret').value = ''
  }
}

if (typeof document !== 'undefined') {
  const dispose = mountPanel(document, window.orca)
  window.addEventListener('pagehide', dispose, { once: true })
}
