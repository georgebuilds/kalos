import { request as httpRequest, type IncomingMessage } from 'node:http'
import { config } from '../config.js'

export type ContainerCreateOptions = {
  image: string
  env: Record<string, string>
  // host-path:container-path[:options] bind mounts
  binds?: string[]
  memoryBytes?: number
  capDrop?: string[]
}

export type DockerClient = {
  createContainer(opts: ContainerCreateOptions): Promise<{ id: string }>
  putContainerArchive(id: string, targetDir: string, tarArchive: Buffer): Promise<void>
  startContainer(id: string): Promise<void>
  stopContainer(id: string): Promise<void>
  removeContainer(id: string): Promise<void>
  getContainerLogs(id: string, since?: number, until?: number): Promise<string>
  inspectContainer(id: string): Promise<{ State: { Status: string; ExitCode: number } }>
}

export class DockerError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'DockerError'
    this.status = status
  }
}

type HttpResult = { status: number; headers: IncomingMessage['headers']; buf: Buffer }

function dockerFetch(opts: {
  method: string
  path: string
  body?: unknown
  rawBody?: Buffer
  contentType?: string
  socketPath: string
}): Promise<HttpResult> {
  const payload =
    opts.rawBody !== undefined
      ? opts.rawBody
      : opts.body !== undefined
        ? Buffer.from(JSON.stringify(opts.body), 'utf8')
        : null
  const headers: Record<string, string> = {}
  if (payload !== null) {
    headers['Content-Type'] = opts.contentType ?? 'application/json'
    headers['Content-Length'] = payload.length.toString()
  }

  return new Promise<HttpResult>((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath: opts.socketPath,
        path: opts.path,
        method: opts.method,
        headers,
        timeout: config.dockerFetchTimeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, buf: Buffer.concat(chunks) })
        })
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.on('timeout', () => {
      req.destroy(new Error(`Docker request timed out after ${config.dockerFetchTimeoutMs}ms`))
    })
    if (payload !== null) req.write(payload)
    req.end()
  })
}

async function rawRequest(opts: {
  method: string
  path: string
  body?: unknown
  rawBody?: Buffer
  contentType?: string
  socketPath: string
}): Promise<{ status: number; buf: Buffer }> {
  const res = await dockerFetch(opts)
  return { status: res.status, buf: res.buf }
}

async function dockerRequest(opts: {
  method: string
  path: string
  body?: unknown
  rawBody?: Buffer
  contentType?: string
  socketPath: string
}): Promise<{ status: number; body: unknown; rawBody: string }> {
  const res = await dockerFetch(opts)
  const rawBody = res.buf.toString('utf8')
  const contentType = (res.headers['content-type'] as string | undefined) ?? ''
  let body: unknown = rawBody
  if (contentType.includes('application/json')) {
    try {
      body = rawBody.trim() ? JSON.parse(rawBody) : null
    } catch {
      body = rawBody
    }
  }
  return { status: res.status, body, rawBody }
}

/**
 * Build an in-memory POSIX ustar tar archive containing a single regular file.
 * Used to inject `/run/secrets/agent.json` directly into a stopped container
 * over the Docker Unix socket so secrets never touch container Env or host disk.
 */
export function createSingleFileTar(
  filename: string,
  content: Buffer,
  opts: {
    mode?: number
    uid?: number
    gid?: number
    uname?: string
    gname?: string
    mtime?: number
  } = {},
): Buffer {
  const nameBuf = Buffer.from(filename, 'utf8')
  if (nameBuf.length === 0 || nameBuf.length > 100) {
    throw new Error(`Invalid tar entry filename length: ${filename}`)
  }

  const mode = opts.mode ?? 0o600
  const uid = opts.uid ?? 1000
  const gid = opts.gid ?? 1000
  const uname = opts.uname ?? 'node'
  const gname = opts.gname ?? 'node'
  const mtime = opts.mtime ?? Math.floor(Date.now() / 1000)

  const header = Buffer.alloc(512, 0)
  nameBuf.copy(header, 0)
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii')
  header.write(`${uid.toString(8).padStart(7, '0')}\0`, 108, 8, 'ascii')
  header.write(`${gid.toString(8).padStart(7, '0')}\0`, 116, 8, 'ascii')
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write(`${mtime.toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii')
  // Checksum field is filled with spaces while computing the checksum.
  header.fill(0x20, 148, 156)
  header.write('0', 156, 1, 'ascii') // regular file
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  header.write(uname.slice(0, 31), 265, 32, 'ascii')
  header.write(gname.slice(0, 31), 297, 32, 'ascii')

  let checksum = 0
  for (let i = 0; i < 512; i++) checksum += header[i]!
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')

  const remainder = content.length % 512
  const padding = remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - remainder, 0)
  const trailer = Buffer.alloc(1024, 0)

  return Buffer.concat([header, content, padding, trailer])
}

export function parseDockerLogs(buffer: Buffer): string {
  const frames: string[] = []
  let offset = 0
  while (offset + 8 <= buffer.length) {
    const frameLen = buffer.readUInt32BE(offset + 4)
    offset += 8
    if (offset + frameLen > buffer.length) break
    frames.push(buffer.subarray(offset, offset + frameLen).toString('utf8'))
    offset += frameLen
  }
  return frames.join('')
}

export function buildContainerLogsPath(id: string, since?: number, until?: number): string {
  const sinceParam = since !== undefined ? `&since=${since}` : ''
  const untilParam = until !== undefined ? `&until=${until}` : ''
  return `/containers/${id}/logs?stdout=1&stderr=1&follow=0&timestamps=0&tail=all${sinceParam}${untilParam}`
}

export function createDockerClient(socketPath?: string): DockerClient {
  const sock = socketPath ?? config.dockerSocket

  async function req(
    method: string,
    path: string,
    opts?: { body?: unknown; rawBody?: Buffer; contentType?: string },
  ) {
    const result = await dockerRequest({
      method,
      path,
      ...(opts?.body !== undefined ? { body: opts.body } : {}),
      ...(opts?.rawBody !== undefined ? { rawBody: opts.rawBody } : {}),
      ...(opts?.contentType !== undefined ? { contentType: opts.contentType } : {}),
      socketPath: sock,
    })
    if (result.status < 200 || result.status >= 300) {
      throw new DockerError(result.status, `Docker API error ${result.status}: ${result.rawBody}`)
    }
    return result
  }

  return {
    async createContainer(opts) {
      const result = await req('POST', '/containers/create', {
        body: {
          Image: opts.image,
          Env: Object.entries(opts.env).map(([k, v]) => `${k}=${v}`),
          HostConfig: {
            Memory: opts.memoryBytes,
            CapDrop: opts.capDrop,
            Binds: opts.binds,
            // bridge gives full internet access (needed for git clone + LLM calls);
            // known risk: prompt injection could exfiltrate data or call arbitrary APIs
            NetworkMode: 'bridge',
            SecurityOpt: ['no-new-privileges'],
            PidsLimit: 256,
            AutoRemove: false,
          },
        },
      })
      return { id: (result.body as { Id: string }).Id }
    },

    async putContainerArchive(id, targetDir, tarArchive) {
      await req('PUT', `/containers/${id}/archive?path=${encodeURIComponent(targetDir)}`, {
        rawBody: tarArchive,
        contentType: 'application/x-tar',
      })
    },

    async startContainer(id) {
      await req('POST', `/containers/${id}/start`)
    },

    async stopContainer(id) {
      const result = await dockerRequest({
        method: 'POST',
        path: `/containers/${id}/stop?t=10`,
        socketPath: sock,
      })
      if (result.status !== 204 && result.status !== 304) {
        throw new DockerError(result.status, `Docker API error ${result.status}: ${result.rawBody}`)
      }
    },

    async removeContainer(id) {
      await req('DELETE', `/containers/${id}?force=true`)
    },

    async getContainerLogs(id, since, until) {
      const { status, buf } = await rawRequest({
        method: 'GET',
        path: buildContainerLogsPath(id, since, until),
        socketPath: sock,
      })
      if (status < 200 || status >= 300) {
        throw new DockerError(status, `Docker API error ${status}`)
      }
      return parseDockerLogs(buf)
    },

    async inspectContainer(id) {
      const result = await req('GET', `/containers/${id}/json`)
      const body = result.body as { State: { Status: string; ExitCode: number } }
      return { State: body.State }
    },
  }
}
