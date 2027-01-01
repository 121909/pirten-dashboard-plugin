import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const script = fileURLToPath(new URL('../server/server.py', import.meta.url))
const exec = promisify(execFile)
const probe = 'import sys; sys.exit(1) if sys.version_info < (3, 10) else print(sys.executable)'

async function findPython(signal: AbortSignal): Promise<string | undefined> {
  const candidates = process.platform === 'win32'
    ? [['python'], ['py', '-3'], ['python3']]
    : [['python3'], ['python']]
  for (const [command, ...args] of candidates) {
    if (signal.aborted) return
    try {
      const result = await exec(command, [...args, '-I', '-X', 'utf8', '-c', probe], {
        windowsHide: true, signal, timeout: 2_000, maxBuffer: 8_192
      })
      const path = result.stdout.trim()
      // Run the interpreter directly so killing it also works with the Windows py launcher.
      if (isAbsolute(path)) return path
    } catch {
      // Python might be missing, outdated or a Windows Store alias.
    }
  }
}

export type LocalServer = {
  origin: string
  bindHost: string
  headers: Record<string, string>
  running: () => boolean
  stop: () => Promise<void>
}

export async function startLocalServer(
  origin: string, port: string, credentials: string | null, lifetime: AbortSignal,
  bindHost = '127.0.0.1'
): Promise<LocalServer | undefined> {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(10_000)])
  const python = await findPython(signal)
  if (!python || signal.aborted) return

  const key = randomUUID()
  const headers = { 'X-Pirten-Worker-Key': key }
  const child = spawn(python, ['-I', '-X', 'utf8', script], {
    env: {
      ...process.env,
      DASH_HOST: bindHost,
      DASH_PORT: port,
      DASH_WORKER_KEY: key,
      DASH_CREDENTIALS: credentials ?? 'null',
      PYTHONIOENCODING: 'utf-8'
    },
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true
  })
  let running = true
  const closed = new Promise<void>(resolve => {
    child.on('error', () => { running = false })
    child.once('exit', () => { running = false })
    child.once('close', () => { resolve() })
  })
  async function stop(): Promise<void> {
    child.stdin.destroy()
    if (running) child.kill()
    await closed
  }

  // 0.0.0.0 accepts loopback probes; a specific non-loopback bind must be probed at itself.
  const probeOrigin = bindHost === '0.0.0.0' || bindHost === '127.0.0.1'
    ? origin
    : (() => { const url = new URL(origin); url.hostname = bindHost; return url.origin })()

  let ready = false
  try {
    while (running && !signal.aborted) {
      try {
        const response = await fetch(`${probeOrigin}/api/data`, {
          headers: { ...headers, 'X-Dashboard-Probe': '1' },
          credentials: 'omit',
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(400)])
        })
        const health = await response.json()
        if (running && child.pid !== undefined && response.ok && health?.pid === child.pid) {
          ready = true
          return { origin: probeOrigin, bindHost, headers, running: () => running, stop }
        }
      } catch {
        // The port is usually closed until Python has finished importing.
      }
      await delay(150, undefined, { signal })
    }
  } catch {
    // Activation ended or the startup wait expired.
  } finally {
    if (!ready) await stop()
  }
}
