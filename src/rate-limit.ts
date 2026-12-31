import { object } from './dashboard'
import type { Pause } from './protocol'

const codes = new Set([
  '429', 'rate_limit', 'rate_limited', 'rate_limit_exceeded', 'too_many_requests',
  'quota_exhausted', 'quota_exceeded', 'insufficient_quota', 'daily_quota_exhausted',
  'daily_quota_exceeded', 'daily_limit_exceeded', 'daily_quota_used_up'
])
const limited = /^(?:too many requests|rate[ _-]?limit(?:ed| exceeded| reached)|insufficient quota|(?:daily )?(?:quota|quota limit|daily limit) (?:has been |is )?(?:exceeded|exhausted|used up|reached)|(?:今日|每日|当日|当天)?(?:请求|使用|调用)?(?:额度|配额)(?:已|已经)?(?:用尽|耗尽|用完|不足)|请求(?:过于)?频繁|请求次数过多|(?:达到|超过)(?:今日|每日|当日|当天)?(?:额度|配额)(?:上限)?|已?触发(?:请求)?限流)(?:\b|[，。；：、！ ]|$)/i
const resetFields = ['reset_at', 'resetAt', 'reset_time', 'resetTime', 'quota_reset_at', 'quotaResetAt', 'rate_limit_reset', 'resume_at']
const maxTimestamp = 253402300799

export function savedPause(value: unknown): Pause | null {
  const pause = object(value)
  if (typeof pause?.resume_at !== 'number' || !(pause.resume_at > 0 && pause.resume_at <= maxTimestamp)) return null
  const source = pause.source
  if (source !== 'retry_after' && source !== 'upstream_reset' && source !== 'beijing_midnight' && source !== 'retry_backoff') return null
  return { resume_at: pause.resume_at, source }
}

function deadline(value: unknown, now: number, relative: boolean) {
  if (typeof value !== 'number' && typeof value !== 'string') return NaN
  const text = String(value).trim()
  if (!text) return NaN
  const seconds = Number(text)
  if (!Number.isNaN(seconds)) {
    if (seconds < 0) return NaN
    if (relative) return now + Math.max(1, seconds)
    return seconds >= 1e12 ? seconds / 1000 : seconds
  }
  const local = /^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?)?$/.test(text)
  const iso = text.length === 10 ? `${text}T00:00:00` : text.replace(' ', 'T')
  return Date.parse(local ? `${iso}+08:00` : text) / 1000
}

export function rateLimit(status: number, body: unknown, headers: Headers, now: number): Pause | null {
  const payload = object(body) ?? {}
  const failed = status >= 400 || payload.ok === false || payload.success === false
  const rows = [payload, object(payload.error), object(payload.detail), failed && object(payload.data)]
    .filter((row): row is Record<string, unknown> => !!row)
  const matches = rows.some(row =>
    ['code', 'error_code', 'type', 'status', 'status_code', 'error'].some(field => {
      const value = row[field]
      return (typeof value === 'number' || typeof value === 'string') && codes.has(String(value).trim().toLowerCase().replace(/[- ]/g, '_'))
    }) || ['message', 'msg', 'error', 'detail', 'raw'].some(field => {
      const value = row[field]
      return (field !== 'raw' || status >= 400) && typeof value === 'string' && limited.test(value.trim())
    }))
  if (status !== 429 && !matches) return null

  const valid = (time: number) => time > now && time <= maxTimestamp
  const retry = [headers.get('Retry-After'), ...rows.flatMap(row => [row.retry_after, row.retryAfter])]
    .map(value => deadline(value, now, true)).find(valid)
  if (retry) return { resume_at: retry, source: 'retry_after' }
  const reset = [
    deadline(headers.get('X-RateLimit-Reset'), now, false), deadline(headers.get('RateLimit-Reset'), now, true),
    ...rows.flatMap(row => resetFields.map(field => deadline(row[field], now, false)))
  ].find(valid)
  if (reset) return { resume_at: reset, source: 'upstream_reset' }
  return { resume_at: (Math.floor((now + 28800) / 86400) + 1) * 86400 - 28800, source: 'beijing_midnight' }
}
