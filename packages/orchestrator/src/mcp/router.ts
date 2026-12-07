import { Hono, type Context } from 'hono'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { createMcpServer } from './server.js'
import { apiKeyMiddleware } from '../auth.js'
import { config } from '../config.js'
import { getClientIp } from '../rate-limit.js'

export const MCP_MAX_BODY_BYTES = 64 * 1024

export const mcpRouter = new Hono()

function isAllowedOrigin(c: Context): boolean {
  const origin = c.req.header('origin')
  // Non-browser MCP clients (Claude Desktop, CLI tools) do not send Origin.
  if (origin === undefined) return true

  let parsedOrigin: URL
  try {
    parsedOrigin = new URL(origin)
  } catch {
    return false
  }
  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
    return false
  }

  let reqUrl: URL
  try {
    reqUrl = new URL(c.req.url)
  } catch {
    return false
  }

  const forwardedProto = config.trustProxy
    ? c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
    : undefined
  const protocol =
    forwardedProto === 'http' || forwardedProto === 'https' ? `${forwardedProto}:` : reqUrl.protocol

  const forwardedHost = config.trustProxy
    ? c.req.header('x-forwarded-host')?.split(',')[0]?.trim()
    : undefined
  const host = forwardedHost || c.req.header('host')?.trim() || reqUrl.host

  let expectedOrigin: string
  try {
    expectedOrigin = new URL(`${protocol}//${host}`).origin
  } catch {
    return false
  }

  return parsedOrigin.origin === expectedOrigin
}

async function readBoundedBody(
  req: Request,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!req.body) return new Uint8Array(new ArrayBuffer(0))
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const combined = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

mcpRouter.use('*', async (c, next) => {
  if (!isAllowedOrigin(c)) {
    return c.json({ error: 'Forbidden origin' }, 403)
  }
  await next()
})

mcpRouter.use('*', apiKeyMiddleware)

async function handleMcp(c: Context): Promise<Response> {
  const contentLengthHeader = c.req.header('content-length')
  if (contentLengthHeader !== undefined) {
    const contentLength = Number(contentLengthHeader)
    if (!Number.isFinite(contentLength) || contentLength < 0) {
      return c.json({ error: 'Invalid Content-Length' }, 400)
    }
    if (contentLength > MCP_MAX_BODY_BYTES) {
      return c.json({ error: 'Payload too large' }, 413)
    }
  }

  let reqToHandle = c.req.raw
  if (c.req.method === 'POST') {
    const bodyBytes = await readBoundedBody(c.req.raw, MCP_MAX_BODY_BYTES)
    if (bodyBytes === null) {
      return c.json({ error: 'Payload too large' }, 413)
    }
    const headers = new Headers(c.req.raw.headers)
    headers.set('content-length', String(bodyBytes.byteLength))
    reqToHandle = new Request(c.req.raw.url, {
      method: c.req.raw.method,
      headers,
      body: bodyBytes,
    })
  }

  const clientIp = getClientIp(c)
  const server = createMcpServer({ clientIp })
  // No sessionIdGenerator -> stateless mode (2025-03-26 spec).
  const transport = new WebStandardStreamableHTTPServerTransport({})
  await server.connect(transport)
  return transport.handleRequest(reqToHandle)
}

mcpRouter.post('/', (c) => handleMcp(c))
mcpRouter.get('/', (c) => handleMcp(c))
mcpRouter.delete('/', (c) => handleMcp(c))

mcpRouter.all('/', (c) => c.text('Method Not Allowed', 405))
