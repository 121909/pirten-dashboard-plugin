import {
  atom, Badge, Box, Button, Callout, Collapsible, EmptyState, Grid, Heading, Input, KeyValue,
  plugin, Progress, read, RelativeTime, Row, Separator, set, Spinner, Stack, Switch, Text,
  storage, type PanelContext, type Tone
} from 'orca'
import {
  ADDRESS_KEY, BIND_HOST_KEY, DEFAULT_ADDRESS, DEFAULT_BIND_HOST, parseAddress, parseBindHost
} from './address'
import type { DashboardSnapshot, GatewayReply, GatewaySnapshot, RecentRecord, TokenReply } from './protocol'

const snapshot = atom<DashboardSnapshot | null>(null)
const gateway = atom<GatewayReply | null>(null)
let gatewayRequest: object | null = null
const loading = atom(false)
const error = atom<string | null>(null)
const autoRefresh = atom('autoRefresh', true, { persist: 'storage' })
const refreshIntervalSeconds = 30
const needsToken = atom(false)
const address = atom(DEFAULT_ADDRESS)
const addressDraft = atom(DEFAULT_ADDRESS)
const bindHostDraft = atom(DEFAULT_BIND_HOST)
const hasTokenDraft = atom(false)
const tokenInputKey = atom(0)
let tokenDraft = ''
let panelSignal: AbortSignal | undefined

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

const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'short',
  timeStyle: 'medium',
  hour12: false
})

const percentFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const spendFormat = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 4, maximumFractionDigits: 4
})

const standingLabels = new Map([
  ['exempt', '免考核'], ['good', '正常'], ['active', '正常'],
  ['warning', '警告'], ['hold', '维持档位'], ['suspended', '已暂停']
])

const verdictLabels: Record<RecentRecord['verdict'], { label: string; tone: Tone }> = {
  pass: { label: '通过', tone: 'success' },
  fail: { label: '未通过', tone: 'danger' },
  covered: { label: '不计入', tone: 'neutral' },
  pending: { label: '判定中', tone: 'neutral' },
  unknown: { label: '判定未知', tone: 'neutral' }
}

async function run(
  message: string, action: (signal: AbortSignal) => Promise<void>, automatic = false
): Promise<void> {
  const signal = panelSignal
  if (!signal || signal.aborted || read(loading)) return

  set(loading, true)
  if (!automatic) set(error, null)
  try {
    await action(signal)
  } catch {
    if (!signal.aborted && (!automatic || !read(snapshot))) set(error, message)
  } finally {
    if (!signal.aborted) set(loading, false)
  }
}

function resetGateway(): void {
  gatewayRequest = null
  set(gateway, null)
}

async function readGateway(signal: AbortSignal): Promise<void> {
  const previous = read(gateway)
  if (gatewayRequest || Date.now() < (previous?.pause?.resumeAt ?? 0)) return
  const request = {}
  gatewayRequest = request
  let reply: GatewayReply
  try {
    reply = await plugin.request('dashboard.gateway', undefined, { signal, timeoutMs: 15_000 })
  } catch {
    reply = { snapshot: null, pause: { reason: 'unreachable', resumeAt: null } }
  }
  if (signal.aborted || gatewayRequest !== request) return
  gatewayRequest = null
  if (reply.pause) {
    const delay = reply.pause.reason === 'unauthorized' ? 300_000 : 60_000
    const resumeAt = (reply.pause.resumeAt ?? 0) > Date.now() ? reply.pause.resumeAt : Date.now() + delay
    set(gateway, { snapshot: reply.snapshot ?? previous?.snapshot ?? null, pause: { ...reply.pause, resumeAt } })
  } else {
    set(gateway, reply)
  }
}

async function readSnapshot(signal: AbortSignal, automatic = false): Promise<void> {
  const local = parseAddress(read(address))?.localPort != null
  if (!local) void readGateway(signal)
  const reply = await plugin.request('dashboard.read', undefined, { signal, timeoutMs: 110_000 }).finally(() => {
    if (local && !signal.aborted) void readGateway(signal)
  })
  if (signal.aborted) return
  if (reply.ok) {
    set(snapshot, reply.snapshot)
    set(needsToken, false)
    set(error, null)
  } else {
    set(needsToken, reply.error === 'need_token' || read(needsToken))
    if (!automatic || !read(snapshot) || reply.error === 'need_token') set(error, errors[reply.error])
  }
}

function refresh(automatic = false): Promise<void> {
  return run('无法读取 Pirten 看板，请重试。', signal => readSnapshot(signal, automatic), automatic)
}

function clearTokenDraft(): void {
  tokenDraft = ''
  set(hasTokenDraft, false)
  set(tokenInputKey, read(tokenInputKey) + 1)
}

function saveAddress(): Promise<void> {
  return run('无法保存看板地址，请重试。', async signal => {
    const next = parseAddress(read(addressDraft))
    if (!next) {
      set(error, '请输入 HTTP 或 HTTPS 基础地址，例如 http://127.0.0.1:8765。')
      return
    }
    await storage.set(ADDRESS_KEY, next.origin)
    if (signal.aborted) return
    if (next.origin !== read(address)) {
      resetGateway()
      set(snapshot, null)
      set(needsToken, false)
      clearTokenDraft()
    }
    set(address, next.origin)
    set(addressDraft, next.origin)
    await readSnapshot(signal)
  })
}

function saveBindHost(): Promise<void> {
  return run('无法保存监听地址，请重试。', async signal => {
    const next = parseBindHost(read(bindHostDraft))
    if (!next) {
      set(error, '请输入合法的 IPv4 地址或 localhost，例如 127.0.0.1。')
      return
    }
    await storage.set(BIND_HOST_KEY, next)
    if (signal.aborted) return
    resetGateway()
    set(bindHostDraft, next)
    await readSnapshot(signal)
  })
}

function saveToken(): Promise<void> {
  return run('无法保存 Token，请重试。', async signal => {
    const token = tokenDraft
    if (!token.trim()) return
    clearTokenDraft()
    const reply = await plugin.request('dashboard.saveToken', { address: read(address), token }, {
      signal, timeoutMs: 115_000
    })
    if (signal.aborted) return
    if (reply.ok) await readSnapshot(signal)
    else set(error, errors[reply.error])
  })
}

export function setup({ signal, visible }: PanelContext): () => void {
  panelSignal = signal
  resetGateway()
  void run('无法读取 Pirten 看板，请重试。', async () => {
    const [savedAddress, savedBindHost] = await Promise.all([
      storage.get(ADDRESS_KEY), storage.get(BIND_HOST_KEY)
    ])
    const saved = parseAddress(savedAddress)?.origin ?? DEFAULT_ADDRESS
    const savedHost = parseBindHost(savedBindHost) ?? DEFAULT_BIND_HOST
    if (signal.aborted) return
    set(address, saved)
    set(addressDraft, saved)
    set(bindHostDraft, savedHost)
    await readSnapshot(signal)
  })
  const timer = setInterval(() => {
    if (!signal.aborted && read(visible) && read(autoRefresh)) void refresh(true)
  }, refreshIntervalSeconds * 1000)

  return () => {
    clearInterval(timer)
    if (panelSignal === signal) {
      panelSignal = undefined
      tokenDraft = ''
    }
  }
}

function displayPercent(value: number | null): string {
  return value === null ? '—' : `${percentFormat.format(value)}%`
}

function standingBadge(value: DashboardSnapshot) {
  if (value.suspended === true || value.standing === 'suspended') {
    return <Badge tone="danger">已暂停</Badge>
  }
  const label = standingLabels.get(value.standing ?? '')
  const tone = value.standing === 'warning' || value.standing === 'hold' ? 'warning' : 'neutral'
  return <Badge tone={tone}>{label ?? (value.suspended === false ? '未暂停' : '状态未知')}</Badge>
}

function Metric({ label, value }: { label: string; value: number | null }) {
  return (
    <Box background="muted" padding="sm" radius="md" gap="xs">
      <Text muted size="xs">{label}</Text>
      <Text weight="semibold">{value ?? '—'}</Text>
    </Box>
  )
}

function Overview({ value }: { value: DashboardSnapshot }) {
  const hasRange = value.concurrencyMin !== null && value.concurrencyMax !== null
  return (
    <Box background="card" border padding="md" radius="md" gap="sm">
      <Row justify="between" align="center" wrap>
        <Text weight="semibold">质量通过率</Text>
        {standingBadge(value)}
      </Row>
      <Row justify="between" align="end" wrap>
        <Heading level={1}>{displayPercent(value.passRate)}</Heading>
        <Text size="sm">目标 {displayPercent(value.passTarget)}</Text>
      </Row>
      {value.passRate !== null && <Progress label="质量通过率" labelHidden value={value.passRate} />}
      {value.holdTarget !== null && <Text muted size="xs">维持线 {displayPercent(value.holdTarget)}</Text>}
      <Grid columns={2} gap="xs">
        <Metric label="通过" value={value.passed} />
        <Metric label="未通过" value={value.failed} />
        <Metric label="已判定" value={value.judged} />
        <Metric label="待判定" value={value.pending} />
      </Grid>
      <Separator />
      <Row justify="between" align="center" wrap>
        <Text size="sm" weight="semibold">今日消费</Text>
        <Text size="sm">{value.todayCostUsd == null ? '—' : spendFormat.format(value.todayCostUsd)}</Text>
      </Row>
      <Row justify="between" align="center" wrap>
        <Text size="sm" weight="semibold">并发档位 {value.concurrency ?? '—'}</Text>
        {hasRange && <Text muted size="xs">范围 {value.concurrencyMin}–{value.concurrencyMax}</Text>}
      </Row>
    </Box>
  )
}

const gatewayWarnings = new Map([
  ['unauthorized', '网关认证失败（401/403）'], ['rate_limited', '网关请求限流（429）'],
  ['not_configured', '网关未配置'], ['upstream_error', '网关上游错误'],
  ['invalid_response', '网关响应异常'], ['unreachable', '网关暂不可用']
])

function gatewayTime(value: number | null): string {
  return value === null ? '—' : dateFormat.format(value)
}

function flag(value: boolean | null): string {
  return value === null ? '—' : value ? '是' : '否'
}

function limit(value: number | null): string | number {
  return value === 0 ? '未设' : value ?? '—'
}

function GatewayAccount({ account }: { account: GatewaySnapshot['accounts'][number] }) {
  return (
    <Box border background="card" padding="sm" radius="md" gap="xs">
      <Row align="center" justify="between" gap="xs" wrap>
        <Text size="sm" weight="semibold">{account.name}</Text>
        <Badge tone={account.available === false ? 'danger' : account.available ? 'success' : 'neutral'}>
          可用 {flag(account.available)}
        </Badge>
      </Row>
      <Text size="xs">{account.provider} · 通道 {account.channel ?? '—'} · 优先级 {account.priority ?? '—'}</Text>
      <Text size="sm" weight="medium">RPM {limit(account.maxRpm)} · 并发 {limit(account.maxConcurrent)} · 排队 {account.rpmWaitSeconds ?? '—'} 秒</Text>
      <Text muted size="xs">启用 {flag(account.enabled)} · 可跳过 {flag(account.allowRouteSkip)} · 低余额 {account.lowBalance}</Text>
      <Text muted size="xs">到期 {gatewayTime(account.expiresAt)}</Text>
      <Text size="xs">限流规则：{account.rules.join('；') || '—'}</Text>
      <Text size="xs" weight="medium">近期 429{account.events.length ? '' : '：—'}</Text>
      {account.events.map((event, index) => (
        <Stack key={index} gap="xs">
          <Text size="xs">{event.detail}</Text>
          <Text size="xs" muted>{gatewayTime(event.at)} → {gatewayTime(event.resetAt)}{event.guessed ? '（估计）' : ''}</Text>
        </Stack>
      ))}
    </Box>
  )
}

function Gateway() {
  const reply = read(gateway)
  const value = reply?.snapshot
  const pause = reply?.pause
  return (
    <Stack gap="sm">
      <Text weight="semibold">agent2api 网关 · 路由与限流</Text>
      {!reply && <Text size="xs" muted>正在读取网关…</Text>}
      {pause && (
        <Text size="xs" tone="warning">
          {gatewayWarnings.get(pause.reason) ?? '网关暂不可用'} · 退避至 {gatewayTime(pause.resumeAt)}
          {value ? ' · 显示上次成功快照' : ''}
        </Text>
      )}
      {value && (
        <Stack gap="sm">
          <Text muted size="xs">更新于 {gatewayTime(value.fetchedAt)} · 缓存 {flag(value.cached)} · 可用 Key {value.usableKeyCount ?? '—'}</Text>
          <Box background="muted" padding="sm" radius="md" gap="sm">
            <Text weight="semibold" size="sm">模型路由 · 候选账号</Text>
            {value.models.length === 0 && <Text size="xs">—</Text>}
            {value.models.map((model, index) => (
              <Stack key={index} gap="xs">
                <Row align="center" gap="xs" wrap>
                  <Text size="sm" weight="medium">{model.model}</Text>
                  <Badge tone={model.state === '候选' ? 'success' : model.state === '限流中' ? 'warning' : 'neutral'}>
                    {model.state === '候选' ? '有候选账号' : model.state}
                  </Badge>
                </Row>
                <Text size="xs">{model.candidates}</Text>
              </Stack>
            ))}
            <Text muted size="xs">仅按 Provider 和账号状态判断，不代表特定 Key 的最终路由。</Text>
          </Box>
          <Text weight="semibold" size="sm">上游账号与限流</Text>
          {value.accounts.length === 0 && <Text size="xs">—</Text>}
          {value.accounts.map((account, index) => <GatewayAccount key={index} account={account} />)}
          <Text weight="semibold" size="sm">模型路由与可用 Key</Text>
          {value.providers.map((route, index) => <Text key={index} size="xs">{route}</Text>)}
          {value.keys.length === 0 && <Text size="xs">—</Text>}
          {value.keys.map((entry, index) => (
            <Box key={index} border background="card" padding="sm" radius="md" gap="xs">
              <Text weight="semibold" size="sm">{entry.label} · 在途 / 并发 {entry.inFlight ?? '—'} / {limit(entry.maxConcurrent)}</Text>
              {entry.routes.map((route, position) => <Text key={position} size="xs">{route}</Text>)}
              <Text muted size="xs">用量：{entry.usage.join('；') || '—'}</Text>
              <Text muted size="xs">上限：{entry.limit}</Text>
            </Box>
          ))}
        </Stack>
      )}
    </Stack>
  )
}

function RecordRow({ entry }: { entry: RecentRecord }) {
  const verdict = verdictLabels[entry.verdict]
  const reason = entry.reason || (entry.verdict === 'pass' ? null : '原因未提供')
  const time = entry.judgedAt ?? entry.recordedAt
  return (
    <Box border background="card" padding="sm" radius="md" gap="xs">
      <Row gap="xs" align="center" wrap>
        <Badge tone={verdict.tone}>{verdict.label}</Badge>
        <Text muted size="xs">采纳 {entry.adoption ?? '未知'}</Text>
      </Row>
      {reason && <Text size="sm">{reason}</Text>}
      <Text size="xs">用户 {entry.userTurns ?? '—'} 轮 · 助手 {entry.assistantTurns ?? '—'} 轮</Text>
      {entry.reasonHint && <Text muted size="xs">{entry.reasonHint}</Text>}
      {time !== null && (
        <Text muted size="xs">{entry.judgedAt !== null ? '判定' : '记录'}于 {dateFormat.format(time)}</Text>
      )}
    </Box>
  )
}

function bindHostHint(value: string): string | null {
  const host = parseBindHost(value)
  if (!host || host === DEFAULT_BIND_HOST) return null
  const suffix = host === '0.0.0.0' ? '可通过本机局域网 IP 加端口访问。' : ''
  return `非回环监听会允许局域网其他设备读取看板（修改 Token 仍需插件密钥）。${suffix}`
}

export default function Panel() {
  const value = read(snapshot)
  const busy = read(loading)
  const message = read(error)
  const needsConfig = read(needsToken)
  const local = parseAddress(read(address))?.localPort != null

  return (
    <Box padding="md" gap="md">
      <Row justify="between" align="center" gap="sm" wrap>
        <Row gap="xs" align="center" wrap>
          <Text weight="semibold" size="sm">快照</Text>
          {value?.fetchedAt != null && <RelativeTime at={value.fetchedAt} muted />}
          {value && (
            <Badge tone={value.cached ? 'warning' : 'neutral'}>
              {value.cached === null ? '缓存未知' : value.cached ? '缓存' : '非缓存'}
            </Badge>
          )}
        </Row>
        <Row gap="sm" align="center" wrap>
          <Switch
            label={`自动刷新 (${refreshIntervalSeconds}s)`}
            checked={read(autoRefresh)}
            onChange={checked => set(autoRefresh, checked)}
          />
          <Button size="sm" variant="outline" icon="refresh" disabled={busy} onPress={() => refresh()}>
            {busy ? '读取中…' : '刷新'}
          </Button>
        </Row>
      </Row>
      {message && (
        <Callout tone="warning">
          <Text>{message}</Text>
          {value && <Text muted size="xs">下方仍显示上一次成功读取的快照。</Text>}
        </Callout>
      )}
      {needsConfig && (local ? (
        <Stack gap="sm">
          <Input
            key={read(tokenInputKey)}
            label="Pirten Token"
            type="password"
            placeholder="粘贴 Token 或 JSON"
            maxLength={16384}
            disabled={busy}
            onChange={value => {
              tokenDraft = value
              set(hasTokenDraft, !!value.trim())
            }}
          />
          <Button size="sm" disabled={busy || !read(hasTokenDraft)} onPress={saveToken}>保存 Token</Button>
        </Stack>
      ) : <Text muted size="sm">{errors.remote}</Text>)}
      {!value && busy && <Spinner label="正在读取 Pirten 看板" />}
      {value && (
        <Stack gap="md">
          {value.fetchedAt !== null && <Text muted size="xs">获取于 {dateFormat.format(value.fetchedAt)}</Text>}
          <Overview value={value} />
        </Stack>
      )}
      <Gateway />
      {value && (
        <Stack gap="md">
          {value.reasons.length > 0 && (
            <Collapsible title="原因统计">
              <KeyValue label="原因统计" items={value.reasons.map(({ label, count }) => ({ label, value: count }))} />
            </Collapsible>
          )}
          <Collapsible title="最近记录" description={`${value.recent.length} 条`} defaultOpen={false}>
            {value.recent.length === 0
              ? <EmptyState title="暂无记录" icon="calendar" />
              : value.recent.map((entry, index) => <RecordRow key={index} entry={entry} />)}
          </Collapsible>
        </Stack>
      )}
      <Collapsible title="看板地址">
        <Stack gap="sm">
          <Input label="看板基础地址" value={read(addressDraft)} disabled={busy} maxLength={2048} onChange={value => set(addressDraft, value)} />
          <Button size="sm" variant="outline" disabled={busy} onPress={saveAddress}>保存地址</Button>
          <Input label="本地服务监听地址" value={read(bindHostDraft)} disabled={busy} maxLength={255} onChange={value => set(bindHostDraft, value)} />
          <Button size="sm" variant="outline" disabled={busy} onPress={saveBindHost}>保存监听地址</Button>
          {bindHostHint(read(bindHostDraft)) && <Text muted size="xs">{bindHostHint(read(bindHostDraft))}</Text>}
        </Stack>
      </Collapsible>
    </Box>
  )
}
