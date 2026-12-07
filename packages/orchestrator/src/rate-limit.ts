import { config } from './config.js'

// In-memory sliding-window rate limiter shared across REST POST /tasks and MCP
// create_task: max 20 task creations per client IP per minute. Map is bounded
// so an attacker spraying X-Forwarded-For cannot exhaust memory.
const rateLimitMap = new Map<string, number[]>()
export const RATE_LIMIT_WINDOW_MS = 60_000
export const RATE_LIMIT_MAX = 20
const RATE_LIMIT_MAP_MAX = 10_000

export function checkTaskCreateRateLimit(ip: string): boolean {
  const now = Date.now()
  const timestamps = (rateLimitMap.get(ip) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS)

  // Evict empty buckets opportunistically — keeps the map from accumulating
  // one-shot IPs forever.
  if (timestamps.length === 0) rateLimitMap.delete(ip)

  if (timestamps.length >= RATE_LIMIT_MAX) return false

  // Cap total entries: when full, drop the oldest insertion (Map preserves insertion order).
  if (rateLimitMap.size >= RATE_LIMIT_MAP_MAX && !rateLimitMap.has(ip)) {
    const oldest = rateLimitMap.keys().next().value
    if (oldest !== undefined) rateLimitMap.delete(oldest)
  }

  timestamps.push(now)
  rateLimitMap.set(ip, timestamps)
  return true
}

export function resetTaskCreateRateLimit(): void {
  rateLimitMap.clear()
}

type NodeEnvBindings = {
  incoming?: { socket?: { remoteAddress?: string } }
  server?: { incoming?: { socket?: { remoteAddress?: string } } }
}

type RequestLikeContext = {
  req: { header: (n: string) => string | undefined }
  env?: unknown
}

/**
 * Derive a client IP key for rate limiting.
 * - When KALOS_TRUST_PROXY is enabled, honour the first hop of X-Forwarded-For.
 * - Otherwise, derive from the underlying Node socket remoteAddress (exposed
 *   by @hono/node-server in c.env.incoming.socket.remoteAddress) so distinct
 *   direct clients are not collapsed into a single shared bucket.
 */
export function getClientIp(c: RequestLikeContext): string {
  if (config.trustProxy) {
    const xff = c.req.header('x-forwarded-for')
    if (xff) {
      const first = xff.split(',')[0]?.trim()
      if (first) return first
    }
  }
  const env = c.env as NodeEnvBindings | undefined
  const bindings = env?.server ?? env
  const remoteAddress = bindings?.incoming?.socket?.remoteAddress
  if (typeof remoteAddress === 'string' && remoteAddress.length > 0) {
    return remoteAddress
  }
  return 'unknown'
}
