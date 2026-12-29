import {
  atom, Badge, Box, Button, Callout, Collapsible, EmptyState, Grid, Heading, KeyValue,
  plugin, Progress, read, RelativeTime, Row, Separator, set, Spinner, Stack, Text,
  type PanelContext, type Tone
} from 'orca'
import type { DashboardReply, DashboardSnapshot, RecentRecord } from './protocol'

const snapshot = atom<DashboardSnapshot | null>(null)
const loading = atom(false)
const error = atom<string | null>(null)
let panelSignal: AbortSignal | undefined

const errors: Record<Extract<DashboardReply, { ok: false }>['error'], string> = {
  unavailable: '无法连接本机 Pirten 看板，请检查 8765 端口上的服务。',
  http: '本机 Pirten 看板返回了 HTTP 错误。',
  invalid: '本机 Pirten 看板未返回可用快照。'
}

const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'short',
  timeStyle: 'medium',
  hour12: false
})

const percentFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })

const standingLabels = new Map([
  ['exempt', '免考核'], ['good', '正常'], ['active', '正常'],
  ['warning', '警告'], ['hold', '维持档位'], ['suspended', '已暂停']
])

const verdictLabels: Record<RecentRecord['verdict'], { label: string; tone: Tone }> = {
  pass: { label: '通过', tone: 'success' },
  fail: { label: '未通过', tone: 'danger' },
  pending: { label: '待判定', tone: 'warning' },
  unknown: { label: '判定未知', tone: 'neutral' }
}

async function refresh(): Promise<void> {
  const signal = panelSignal
  if (read(loading) || signal?.aborted) return

  set(loading, true)
  set(error, null)
  try {
    const reply = await plugin.request('dashboard.read', undefined, { signal, timeoutMs: 8_000 })
    if (signal?.aborted) return
    if (reply.ok) set(snapshot, reply.snapshot)
    else set(error, errors[reply.error])
  } catch {
    if (!signal?.aborted) set(error, '无法读取 Pirten 看板，请重试。')
  } finally {
    if (!signal?.aborted) set(loading, false)
  }
}

export function setup({ signal }: PanelContext): void {
  panelSignal = signal
  void refresh()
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
        <Text size="sm" weight="semibold">并发档位 {value.concurrency ?? '—'}</Text>
        {hasRange && <Text muted size="xs">范围 {value.concurrencyMin}–{value.concurrencyMax}</Text>}
      </Row>
    </Box>
  )
}

function RecordRow({ entry }: { entry: RecentRecord }) {
  const verdict = verdictLabels[entry.verdict]
  const time = entry.judgedAt ?? entry.recordedAt
  return (
    <Box border background="card" padding="sm" radius="md" gap="xs">
      <Row gap="xs" align="center" wrap>
        <Badge tone={verdict.tone}>{verdict.label}</Badge>
        <Text muted size="xs">采纳 {entry.adoption ?? '未知'}</Text>
      </Row>
      <Text size="sm">{entry.reason ?? '原因未提供'}</Text>
      <Text muted size="xs">轮次 · 用户 {entry.userTurns ?? '—'} / 助手 {entry.assistantTurns ?? '—'}</Text>
      {time !== null && (
        <Text muted size="xs">{entry.judgedAt !== null ? '判定' : '记录'}于 {dateFormat.format(time)}</Text>
      )}
    </Box>
  )
}

export default function Panel() {
  const value = read(snapshot)
  const busy = read(loading)
  const message = read(error)

  return (
    <Box padding="md" gap="md">
      <Row justify="between" align="center" wrap>
        <Row gap="xs" align="center" wrap>
          <Text weight="semibold" size="sm">快照</Text>
          {value?.fetchedAt != null && <RelativeTime at={value.fetchedAt} muted />}
          {value && (
            <Badge tone={value.cached ? 'warning' : 'neutral'}>
              {value.cached === null ? '缓存未知' : value.cached ? '缓存' : '非缓存'}
            </Badge>
          )}
        </Row>
        <Button size="sm" variant="outline" icon="refresh" disabled={busy} onPress={refresh}>
          {busy ? '读取中…' : '刷新'}
        </Button>
      </Row>
      {message && (
        <Callout tone="warning" title="读取失败">
          <Text>{message}</Text>
          {value && <Text muted size="xs">下方仍显示上一次成功读取的快照。</Text>}
        </Callout>
      )}
      {!value && busy && <Spinner label="正在读取 Pirten 看板" />}
      {value && (
        <Stack gap="md">
          {value.fetchedAt !== null && <Text muted size="xs">获取于 {dateFormat.format(value.fetchedAt)}</Text>}
          <Overview value={value} />
          {value.reasons.length > 0 && (
            <Collapsible title="原因统计">
              <KeyValue label="原因统计" items={value.reasons.map(({ label, count }) => ({ label, value: count }))} />
            </Collapsible>
          )}
          <Stack gap="sm">
            <Heading level={2}>最近记录</Heading>
            {value.recent.length === 0
              ? <EmptyState title="暂无记录" icon="calendar" />
              : value.recent.map((entry, index) => <RecordRow key={index} entry={entry} />)}
          </Stack>
        </Stack>
      )}
    </Box>
  )
}
