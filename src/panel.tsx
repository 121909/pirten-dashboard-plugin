import {
  atom, Badge, Box, Button, Callout, Collapsible, EmptyState, Grid, Heading, Input, KeyValue,
  plugin, Progress, read, RelativeTime, Row, Separator, set, Spinner, Stack, Switch, Text,
  storage, type PanelContext, type Tone
} from 'orca'
import {
  ADDRESS_KEY, BIND_HOST_KEY, DEFAULT_ADDRESS, DEFAULT_BIND_HOST, parseAddress, parseBindHost
} from './address'
import type { AccountTier, DashboardSnapshot, QuotaNotice, RecentRecord, TokenReply } from './protocol'

const snapshot = atom<DashboardSnapshot | null>(null)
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
const usdFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
const spendFormat = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 4, maximumFractionDigits: 4
})

const quotaLabels: Record<QuotaNotice['state'], { label: string; tone: Tone }> = {
  clear: { label: '近期无 429', tone: 'success' },
  triggered: { label: '触发 429', tone: 'warning' },
  historical: { label: '历史 429', tone: 'neutral' },
  restricted: { label: '额度受限', tone: 'danger' },
  unknown: { label: '状态待确认', tone: 'neutral' }
}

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

async function readSnapshot(signal: AbortSignal, automatic = false): Promise<void> {
  const reply = await plugin.request('dashboard.read', undefined, { signal, timeoutMs: 110_000 })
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

function QuotaStatus({ value }: { value: QuotaNotice }) {
  const { label, tone } = quotaLabels[value.state]
  return (
    <Box background="card" border padding="md" radius="md" gap="xs">
      <Row justify="between" align="center" wrap>
        <Text weight="semibold">额度状态</Text>
        <Badge tone={tone}>{label}</Badge>
      </Row>
      {value.status && <Text size="sm">{value.status}</Text>}
      {value.title && <Text size="sm">{value.title}</Text>}
      {value.at !== null && <Text muted size="xs">记录于 {dateFormat.format(value.at)}</Text>}
      {value.recovery && <Text size="sm">恢复 · {value.recovery}</Text>}
    </Box>
  )
}

function TierStatus({ value }: { value: AccountTier }) {
  const hasCounts = value.passed !== null && value.judged !== null
  const rate = [value.passRate !== null ? displayPercent(value.passRate) : null,
    hasCounts ? `(${value.passed}/${value.judged})` : null].filter(Boolean).join(' ')
  const allowance = [value.allowance, value.allowanceUsd !== null ? usdFormat.format(value.allowanceUsd) : null]
    .filter(Boolean).join(' · ')
  return (
    <Box background="card" border padding="md" radius="md" gap="xs">
      <Row justify="between" align="center" wrap>
        <Text weight="semibold">账号档位 · {value.name}</Text>
        {value.status && <Badge tone="neutral">{value.status}</Badge>}
      </Row>
      {rate && <Text size="sm">近 50 条通过率 {rate}</Text>}
      {value.concurrency !== null && <Text size="sm">并发上限 {value.concurrency}</Text>}
      {allowance && <Text size="sm">{allowance}</Text>}
      {value.compute && <Text muted size="xs">{value.compute}</Text>}
      {value.review && <Text muted size="xs">{value.review}</Text>}
      {value.benefits.length > 0 && (
        <Text muted size="xs">{[value.benefitsLabel, ...value.benefits].filter(Boolean).join(' · ')}</Text>
      )}
    </Box>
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
          {value.quotaNotice && <QuotaStatus value={value.quotaNotice} />}
          {value.accountTier && <TierStatus value={value.accountTier} />}
          <Overview value={value} />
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
