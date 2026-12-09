import { describe, test, expect } from 'vitest'
import { buildContainerLogsPath, parseDockerLogs } from './client.js'

describe('buildContainerLogsPath', () => {
  test('does not cap logs with tail=1000 when bounded by since/until', () => {
    const path = buildContainerLogsPath('container-123', 1_700_000_000, 1_700_000_100)
    expect(path).toBe(
      '/containers/container-123/logs?stdout=1&stderr=1&follow=0&timestamps=0&tail=all&since=1700000000&until=1700000100',
    )
    expect(path).not.toContain('tail=1000')
  })
})

describe('parseDockerLogs', () => {
  function makeFrame(streamType: number, message: string): Buffer {
    const msgBuf = Buffer.from(message)
    const header = Buffer.alloc(8)
    header[0] = streamType
    header.writeUInt32BE(msgBuf.length, 4)
    return Buffer.concat([header, msgBuf])
  }

  test('parses a single stdout frame', () => {
    const frame = makeFrame(1, 'hello world\n')
    expect(parseDockerLogs(frame)).toBe('hello world\n')
  })

  test('parses multiple frames', () => {
    const buf = Buffer.concat([makeFrame(1, 'line one\n'), makeFrame(2, 'line two\n')])
    expect(parseDockerLogs(buf)).toBe('line one\nline two\n')
  })

  test('returns empty string for empty buffer', () => {
    expect(parseDockerLogs(Buffer.alloc(0))).toBe('')
  })
})
