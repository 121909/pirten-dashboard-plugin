export const orderKey = 'gatewayRouteOrder'

export function maskAccount(value, masked = false) {
  if (typeof value !== 'string' || !value) return '—'
  const chars = Array.from(value)
  if (chars.length < 5 || (masked && chars.length === 9 && value.endsWith('***'))) return value
  return chars.slice(0, chars.length > 11 ? 6 : 3).join('') + '***'
}

export function providerLabels(data) {
  const source = data && typeof data.providerNames === 'object' && !Array.isArray(data.providerNames) ? data.providerNames : {}
  const labels = new Map()
  for (const [id, name] of Object.entries(source)) {
    if (typeof id === 'string' && id && typeof name === 'string' && name.trim()) labels.set(id, name.trim())
  }
  return labels
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char])
}

const list = value => Array.isArray(value) ? value : []
const rows = value => list(value).filter(row => row && typeof row === 'object' && !Array.isArray(row))
const states = { candidate: '可用', low: '低余额', limited: '429 冷却', unavailable: '不可用', unknown: '未知' }
const best = values => ['candidate', 'low', 'limited', 'unknown', 'unavailable'].find(item => values.includes(item)) ?? 'unknown'

function nodeId(column, ref) {
  let hash = 2166136261
  for (const char of ref) hash = Math.imul(hash ^ char.codePointAt(0), 16777619)
  return `${column}-${(hash >>> 0).toString(36)}`
}

const scopeTypes = ['Model', 'Provider', 'Account', 'RoutingGroup']
const scopeLabels = { Model: '模型', Provider: 'Provider', Account: '账号', RoutingGroup: '路由组' }

function scopedKey(key) {
  return scopeTypes.some(type => list(key[`allowed${type}s`]).length)
}

function scopeText(key) {
  const limited = scopeTypes.filter(type => list(key[`allowed${type}s`]).length)
  return limited.length ? `限定${limited.map(type => scopeLabels[type]).join('、')}` : '不限范围'
}

function permits(key, type, values) {
  const allowed = list(key[`allowed${type}s`])
  if (!allowed.length) return true
  const mode = key[`${type[0].toLowerCase()}${type.slice(1)}ListMode`]
  const matches = values.some(value => allowed.includes(value))
  return mode === 'deny' ? !matches : matches
}

export function buildGraph(data, text = value => typeof value === 'string' && value || null) {
  const labels = providerLabels(data)
  const display = provider => labels.get(provider) ?? provider
  const accounts = rows(data.accounts)
  const models = rows(data.gptModels)
  const inFlight = rows(data.keys).filter(key => Number.isSafeInteger(key.inFlight) && key.inFlight > 0)
  // 只有设置了名单的 Key 才能把在途请求定位到具体路径；不限范围的 Key 仅显示汇总提示。
  const keys = inFlight.filter(scopedKey)
  const labelOf = key => /^Key #\d+$/.test(key.label) ? key.label : 'Key'
  const located = new Set()
  const mapping = new Map()
  const addProvider = name => {
    if (!mapping.has(name)) mapping.set(name, new Set())
    return mapping.get(name)
  }
  for (const [provider, names] of Object.entries(data.modelsByProvider ?? {})) {
    if (!text(provider)) continue
    const mapped = addProvider(text(provider))
    for (const name of list(names).map(text).filter(Boolean)) mapped.add(name)
  }
  for (const model of models) {
    const name = text(model.model)
    if (!name) continue
    const providers = [...list(model.providers), ...rows(model.accounts).map(item => item.provider)]
    for (const provider of providers.map(text).filter(Boolean)) addProvider(provider).add(name)
  }
  for (const account of accounts) addProvider(text(account.provider) ?? '—')
  const focus = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-sol']
  const others = new Set([...mapping.values()].flatMap(set => [...set]).filter(name => !focus.includes(name)))
  const left = focus.map(label => ({ id: nodeId('m', label), label, state: 'unknown' }))
  if (others.size) left.push({ id: 'm-other', label: `其他模型 · ${others.size}`, state: 'unknown' })
  const center = [], right = [], edges = []
  const addEdge = (from, to, state, matches) => {
    edges.push({ from, to, state, active: matches.size > 0, noteIndices: [...matches] })
  }
  const unknownGroups = new Set()
  const now = data.fetched_at ?? Date.now() / 1000
  for (const [provider, names] of mapping) {
    const id = nodeId('p', provider)
    const group = accounts.flatMap((account, index) => {
      if ((text(account.provider) ?? '—') !== provider) return []
      const ref = text(account.id)
      const disabled = account.enabled === false || account.available === false || (account.expiresAt > 0 && account.expiresAt <= now)
      const low = account.lowBalance === true || account.lowBalance?.active === true
      const cooling = rows(account.rateLimits).filter(event => event.state === 'active' || event.resetAt > now)
      const state = disabled ? 'unavailable' : cooling.length ? 'limited' : low ? 'low'
        : account.available === true ? 'candidate' : 'unknown'
      const node = { id: nodeId('a', `${provider}:${ref ?? index}`), parent: id, index, low,
        cooling: !!cooling.length, available: !disabled && account.available === true,
        label: maskAccount(text(account.name), data.accountNamesMasked === true), state }
      right.push(node)
      return [{ account, node, disabled, cooling, low, ref, matches: new Set() }]
    })
    const incoming = new Map()
    for (const name of names) {
      const model = models.find(item => item.model === name)
      const source = left[focus.includes(name) ? focus.indexOf(name) : focus.length].id
      if (!incoming.has(source)) incoming.set(source, { matches: new Set(), states: [] })
      const edge = incoming.get(source)
      for (const { account, matches, disabled, cooling, low, ref } of group) {
        const candidate = rows(model?.accounts).find(item => ref && item.id === ref)
        const limited = cooling.some(event => event.model === name || event.scope === 'account' || !event.model)
        const state = disabled || candidate?.state === 'unavailable' ? 'unavailable'
          : limited || candidate?.state === 'limited' ? 'limited' : low ? 'low'
          : (candidate?.state ?? (account.available === true ? 'candidate' : 'unknown'))
        edge.states.push(state)
        if (state === 'unavailable' || state === 'limited') continue
        for (const [index, key] of keys.entries()) {
          if (!permits(key, 'Model', [name]) || !permits(key, 'Provider', [provider]) || !permits(key, 'Account', [ref])) continue
          if (list(key.allowedRoutingGroups).length) {
            if (!Array.isArray(account.routingGroups)) {
              unknownGroups.add(key)
              continue
            }
            if (!permits(key, 'RoutingGroup', account.routingGroups)) continue
          }
          edge.matches.add(index)
          matches.add(index)
          located.add(index)
        }
      }
    }
    for (const [source, edge] of incoming) addEdge(source, id, best(edge.states), edge.matches)
    if (names.size) {
      for (const { node, matches } of group) addEdge(id, node.id, node.state, matches)
    }
    center.push({ id, label: display(provider), state: best([...incoming.values()].flatMap(edge => edge.states)) })
  }
  for (const model of left) {
    const matching = edges.filter(edge => edge.from === model.id)
    model.state = matching.length ? best(matching.map(edge => edge.state)) : 'unavailable'
  }
  const notes = keys.map(key => {
    return `${labelOf(key)} 在途 ${key.inFlight}，${scopeText(key)}${unknownGroups.has(key) ? '（路由组归属未知的路径未高亮）' : ''}`
  })
  const summary = [
    ...inFlight.filter(key => !scopedKey(key)).map(key =>
      `${labelOf(key)} 在途 ${key.inFlight}（未限定模型，无法定位到具体路由）`),
    ...keys.flatMap((key, index) => unknownGroups.has(key) && !located.has(index)
      ? [`${labelOf(key)} 在途 ${key.inFlight}（路由组归属未知，无法定位到具体路由）`] : [])
  ]
  return { columns: [left, center, right], edges, notes, summary }
}

export function accountGroups(graph, accounts) {
  return graph.columns[1].flatMap((provider, index) => {
    const nodes = graph.columns[2].filter(node => node.parent === provider.id)
    if (!nodes.length) return []
    const count = field => nodes.filter(node => node[field]).length
    const title = `P${index + 1} ${provider.label} · ${nodes.length} 个账号 · 可用 ${count('available')} · 低余额 ${count('low')} · 冷却 ${count('cooling')}`
    return [{ id: provider.id, name: provider.label, title, accounts: nodes.map(node => accounts[node.index]) }]
  })
}

const graphStyle = `
  .route-map {font-size:12px;line-height:1.6;min-width:0;margin:8px 0;background:var(--card);--line:#8c93a2;--flow:var(--accent,#3989f7)}
  .route-map .candidate {--state:#18aa79}
  .route-map .limited {--state:#ec5766}
  .route-map .low {--state:#e2a022}
  .route-map .unavailable {--state:var(--line)}
  .route-map .unknown {--state:#9981df}
  .route-map .legend,.route-map .edge-legend {display:flex;flex-wrap:wrap;align-items:center;gap:2px 10px}
  .route-map .legend span:before {content:'';display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--state);margin-right:4px}
  .route-map .legend button {margin-left:auto;padding:3px 7px}
  .route-map .edge-legend span:before {content:'';display:inline-block;width:22px;vertical-align:middle;border-top:1px solid var(--line);margin-right:4px}
  .route-map .edge-legend span:last-child:before {border-top:3px dashed var(--flow)}
  .route-map .viewport {overflow-x:auto}
  .route-map svg {display:block;width:100%;min-width:314px;max-width:590px;margin:2px auto;user-select:none}
  .route-map text {font-size:12px;fill:currentColor;pointer-events:none;text-anchor:middle}
  .route-map .route-node {touch-action:none;cursor:grab;outline:none}
  .route-map .route-node rect {fill:var(--card);stroke:var(--state);stroke-width:1.4;touch-action:none}
  .route-map .unavailable rect {fill:color-mix(in srgb,var(--state) 26%,var(--card))}
  .route-map .route-node:is(:focus-visible,:hover,.moving) rect {stroke-width:2.5}
  .route-map .moving {cursor:grabbing}
  .route-map .route-edge {fill:none;stroke:var(--line);stroke-width:1.2;pointer-events:stroke}
  .route-map .flow {stroke:var(--flow);stroke-width:3;stroke-dasharray:7 5}
  .route-map #route-arrow {fill:var(--line)}
  .route-map #flow-arrow {fill:var(--flow)}
  @media (prefers-reduced-motion:no-preference) {
    .route-map .flow {animation:route-flow .8s linear infinite}
  }
  @keyframes route-flow {to {stroke-dashoffset:-24}}
  .route-map .scope {color:var(--flow);font-weight:600}
  .route-map .inflight-summary {color:var(--flow);font-weight:600;margin:2px 0}
`

export function renderGraph(root, graph, order, save) {
  const rank = new Map(list(order).map((id, index) => [id, index]))
  const columns = graph.columns.map(items => [...items].sort((first, second) =>
    (rank.get(first.id) ?? Infinity) - (rank.get(second.id) ?? Infinity)))
  const groupAccounts = () => {
    const parents = columns[1].map(node => node.id)
    columns[2].sort((first, second) => parents.indexOf(first.parent) - parents.indexOf(second.parent))
  }
  groupAccounts()
  const height = 28 + Math.max(...columns.map(items => items.length)) * 41
  const centers = [58, 211, 352], widths = [110, 106, 86]
  const nodes = columns.flat()
  const labels = new Map(nodes.map(node => [node.id, node.label]))
  const position = new Map()
  const path = edge => {
    const start = position.get(edge.from), end = position.get(edge.to)
    const left = start.center + start.width / 2, right = end.center - end.width / 2 - 8
    const mid = (left + right) / 2
    const top = end.top + start.offset
    return `M${left} ${start.top} C${mid} ${start.top} ${mid} ${top} ${right} ${top}`
  }
  const step = items => (height - 28) / items.length
  const row = (items, index) => 25 + step(items) * (index + .5)
  function layout() {
    columns.forEach((items, column) => items.forEach((node, index) => {
      const offset = column === 0 ? (index - (items.length - 1) / 2) * 7 : 0
      position.set(node.id, { center: centers[column], width: widths[column], top: row(items, index), column, offset })
    }))
  }
  layout()
  const edgeSvg = edge => {
    const status = edge.active ? `有请求在途（按 Key 允许范围推断）：${edge.noteIndices.map(index => graph.notes[index]).join('；')}` : '参与本路由，未推断到在途请求'
    const title = escapeHtml(`${labels.get(edge.from)} → ${labels.get(edge.to)} · ${status}`)
    return `<path class="route-edge${edge.active ? ' flow' : ''}" marker-end="url(#${edge.active ? 'flow' : 'route'}-arrow)" data-from="${edge.from}" data-to="${edge.to}" d="${path(edge)}"><title>${title}</title></path>`
  }
  const transform = ({ center, top }) => `translate(${center} ${top})`
  const fitLabel = value => {
    const chars = Array.from(value)
    const width = char => char.codePointAt(0) > 0x2e7f ? 2 : 1
    if (chars.reduce((sum, char) => sum + width(char), 0) <= 16) return value
    let used = 0
    const kept = []
    for (const char of chars) {
      const next = width(char)
      if (used + next > 14) break
      kept.push(char)
      used += next
    }
    return kept.join('').trimEnd() + '…'
  }
  const nodeSvg = node => {
    const point = position.get(node.id)
    const label = escapeHtml(node.label)
    const title = `${label} · ${states[node.state]} · 拖动或按上下键排序`
    return `<g class="route-node ${node.state}" data-node="${node.id}" transform="${transform(point)}" tabindex="0" role="button" aria-label="${title}">
      <title>${title}</title><rect x="${-point.width / 2}" y="-17" width="${point.width}" height="34" rx="7"/>
      <text y="4">${escapeHtml(fitLabel(node.label))}</text></g>`
  }
  const summary = list(graph.summary)
  root.innerHTML = `<div class="route-map"><style>${graphStyle}</style>
    <div class="legend">${Object.entries(states).map(([state, label]) => `<span class="${state}">${label}</span>`).join('')}
      <button type="button">恢复默认顺序</button></div>
    <div class="edge-legend"><span>实线 = 参与本路由</span><span>蓝色流动 = 有请求在途（仅限定范围推断）</span></div>
    ${summary.length ? `<div class="inflight-summary" role="status">在途汇总：${summary.map(escapeHtml).join('；')}</div>` : ''}
    <div class="viewport"><svg viewBox="0 0 398 ${height}" aria-label="模型、Provider 与上游账号路由连线图">
      <defs>${['route', 'flow'].map(type => `<marker id="${type}-arrow" markerUnits="userSpaceOnUse" markerWidth="7" markerHeight="7" refX="0" refY="3.5"><polygon points="0,0 7,3.5 0,7"/></marker>`).join('')}</defs>
      ${['模型', 'Provider', '上游账号'].map((label, index) => `<text x="${centers[index]}" y="17" font-weight="600">${label}</text>`).join('')}
      ${graph.edges.map(edgeSvg).join('')}
      ${nodes.map(nodeSvg).join('')}</svg></div>
    <div>在途仅按限定范围 Key 的允许名单推断，并非实际命中；范围不限的 Key 只显示上方汇总提示，不点亮连线。</div>
    <div class="scope">${graph.notes.map(escapeHtml).join('；') || (summary.length ? '当前无可按范围定位的在途请求' : '当前无在途请求')}</div>
    <div class="muted">拖动或按 ↑ ↓ 调整列内顺序，账号限同一 Provider 内。</div></div>`
  const svg = root.querySelector('svg')
  const groups = svg.querySelectorAll('.route-node')
  const paths = svg.querySelectorAll('.route-edge')
  const persist = () => save(columns.flat().map(node => node.id))
  root.querySelector('button').onclick = () => {
    save([])
    renderGraph(root, graph, [], save)
  }
  const targetNode = event => nodes.find(node => node.id === event.target.closest('[data-node]')?.dataset.node)
  function move(node, destination, top) {
    const items = columns[position.get(node.id).column]
    const index = items.indexOf(node)
    if (items[destination] && items[destination].parent === node.parent) {
      items.splice(index, 1)
      items.splice(destination, 0, node)
      groupAccounts()
    }
    layout()
    if (top != null) position.get(node.id).top = top
    groups.forEach(group => group.setAttribute('transform', transform(position.get(group.dataset.node))))
    paths.forEach((item, edgeIndex) => item.setAttribute('d', path(graph.edges[edgeIndex])))
  }
  svg.onkeydown = event => {
    const node = targetNode(event)
    if (!node || !['ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    const items = columns[position.get(node.id).column]
    move(node, items.indexOf(node) + (event.key === 'ArrowUp' ? -1 : 1))
    persist()
  }
  let drag
  svg.onpointerdown = event => {
    const node = targetNode(event)
    if (!node || drag || event.button !== 0) return
    const point = position.get(node.id)
    const items = columns[point.column]
    const peers = items.filter(item => item.parent === node.parent)
    if (peers.length < 2) return
    const group = event.target.closest('[data-node]')
    group.classList.add('moving')
    svg.append(group)
    svg.setPointerCapture(event.pointerId)
    drag = { node, group, pointer: event.pointerId, start: event.clientY, top: point.top, items,
      index: items.indexOf(node), min: position.get(peers[0].id).top, max: position.get(peers.at(-1).id).top }
  }
  svg.onpointermove = event => {
    if (!drag || event.pointerId !== drag.pointer) return
    const delta = (event.clientY - drag.start) * height / svg.getBoundingClientRect().height
    const top = Math.min(drag.max, Math.max(drag.min, drag.top + delta))
    move(drag.node, Math.floor((top - 25) / step(drag.items)), top)
  }
  svg.onpointerup = svg.onpointercancel = svg.onlostpointercapture = event => {
    if (!drag || event.pointerId !== drag.pointer) return
    const { node, index, group, items } = drag
    drag = null
    group.classList.remove('moving')
    move(node, event.type === 'pointerup' ? items.indexOf(node) : index)
    if (items.indexOf(node) !== index) persist()
  }
}
