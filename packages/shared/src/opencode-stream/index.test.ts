import { describe, expect, test } from 'vitest'
import { createOpenCodeJsonStreamParser, parseOpenCodeJsonStream } from './index.js'
import { createOpenCodeJsonStreamParser as rootReExport } from '../index.js'

describe('createOpenCodeJsonStreamParser', () => {
  test('is exported from the @kalos/shared root entrypoint', () => {
    expect(rootReExport).toBe(createOpenCodeJsonStreamParser)
  })

  test('concatenates text chunks within the same messageID and picks the final non-empty assistant message', () => {
    const lines = [
      JSON.stringify({
        type: 'step_start',
        timestamp: 1000,
        sessionID: 'ses_123',
        part: { id: 'prt_1', sessionID: 'ses_123', messageID: 'msg_1', type: 'step-start' },
      }),
      JSON.stringify({
        type: 'text',
        timestamp: 1001,
        sessionID: 'ses_123',
        part: {
          id: 'prt_2',
          sessionID: 'ses_123',
          messageID: 'msg_1',
          type: 'text',
          text: 'Inspecting files...',
        },
      }),
      JSON.stringify({
        type: 'tool_use',
        timestamp: 1002,
        sessionID: 'ses_123',
        part: {
          partID: 'prt_3',
          sessionID: 'ses_123',
          messageID: 'msg_1',
          type: 'tool',
          id: 'call_1',
          tool: 'bash',
          state: { status: 'completed' },
        },
      }),
      JSON.stringify({
        type: 'step_finish',
        timestamp: 1003,
        sessionID: 'ses_123',
        part: {
          id: 'prt_4',
          sessionID: 'ses_123',
          messageID: 'msg_1',
          type: 'step-finish',
          reason: 'tool-calls',
          cost: 0.01,
          tokens: { input: 100, output: 20 },
        },
      }),
      JSON.stringify({
        type: 'step_start',
        timestamp: 1004,
        sessionID: 'ses_123',
        part: { id: 'prt_5', sessionID: 'ses_123', messageID: 'msg_2', type: 'step-start' },
      }),
      JSON.stringify({
        type: 'text',
        timestamp: 1005,
        sessionID: 'ses_123',
        part: {
          id: 'prt_6',
          sessionID: 'ses_123',
          messageID: 'msg_2',
          type: 'text',
          text: '  Implemented the fix ',
        },
      }),
      JSON.stringify({
        type: 'text',
        timestamp: 1006,
        sessionID: 'ses_123',
        part: {
          id: 'prt_7',
          sessionID: 'ses_123',
          messageID: 'msg_2',
          type: 'text',
          text: 'and updated tests.\n',
        },
      }),
      JSON.stringify({
        type: 'step_finish',
        timestamp: 1007,
        sessionID: 'ses_123',
        part: {
          id: 'prt_8',
          sessionID: 'ses_123',
          messageID: 'msg_2',
          type: 'step-finish',
          reason: 'stop',
          cost: 0.02,
          tokens: { input: 200, output: 40 },
        },
      }),
    ]

    const result = parseOpenCodeJsonStream(lines)
    expect(result.finalText).toBe('Implemented the fix and updated tests.')
    expect(result.error).toBeNull()
    expect(result.errors).toEqual([])
    expect(result.sessionId).toBe('ses_123')
    expect(result.eventCounts).toEqual({
      step_start: 2,
      text: 3,
      tool_use: 1,
      step_finish: 2,
    })
  })

  test('skips trailing whitespace-only or tool-only messages when finding final non-empty text', () => {
    const parser = createOpenCodeJsonStreamParser()
    parser.feed(
      JSON.stringify({
        type: 'text',
        timestamp: 1,
        sessionID: 'ses_1',
        part: { messageID: 'msg_1', type: 'text', text: 'Done with changes.' },
      }),
    )
    parser.feed(
      JSON.stringify({
        type: 'text',
        timestamp: 2,
        sessionID: 'ses_1',
        part: { messageID: 'msg_2', type: 'text', text: '   \n\t  ' },
      }),
    )
    parser.feed(
      JSON.stringify({
        type: 'tool_use',
        timestamp: 3,
        sessionID: 'ses_1',
        part: { messageID: 'msg_3', type: 'tool', tool: 'bash' },
      }),
    )

    expect(parser.getFinalText()).toBe('Done with changes.')
    expect(parser.getSummary()).toBe('Done with changes.')
  })

  test('returns null finalText when stream has no non-empty assistant text', () => {
    const result = parseOpenCodeJsonStream([
      JSON.stringify({
        type: 'step_start',
        timestamp: 1,
        sessionID: 'ses_empty',
        part: { messageID: 'msg_1', type: 'step-start' },
      }),
      JSON.stringify({
        type: 'tool_use',
        timestamp: 2,
        sessionID: 'ses_empty',
        part: { messageID: 'msg_1', type: 'tool', tool: 'edit' },
      }),
      JSON.stringify({
        type: 'step_finish',
        timestamp: 3,
        sessionID: 'ses_empty',
        part: { messageID: 'msg_1', type: 'step-finish', reason: 'stop' },
      }),
    ])
    expect(result.finalText).toBeNull()
    expect(result.error).toBeNull()
  })

  test('falls back to current step messageID when a text part omits messageID', () => {
    const result = parseOpenCodeJsonStream([
      JSON.stringify({
        type: 'step_start',
        timestamp: 1,
        sessionID: 'ses_2',
        part: { messageID: 'msg_step', type: 'step-start' },
      }),
      JSON.stringify({
        type: 'text',
        timestamp: 2,
        sessionID: 'ses_2',
        part: { type: 'text', text: 'Fallback ' },
      }),
      JSON.stringify({
        type: 'text',
        timestamp: 3,
        sessionID: 'ses_2',
        part: { type: 'text', text: 'works.' },
      }),
    ])
    expect(result.finalText).toBe('Fallback works.')
  })

  test('extracts error details across object, nested data, string, and multiple error events', () => {
    const parser = createOpenCodeJsonStreamParser()
    parser.feed(
      JSON.stringify({
        type: 'error',
        timestamp: 10,
        sessionID: 'ses_err',
        error: { type: 'auth_error', message: 'Missing OPENCODE_API_KEY' },
      }),
    )
    parser.feed(
      JSON.stringify({
        type: 'error',
        timestamp: 11,
        sessionID: 'ses_err',
        error: { name: 'RateLimitError', data: { message: 'Quota exceeded' } },
      }),
    )
    parser.feed(
      JSON.stringify({
        type: 'error',
        timestamp: 12,
        sessionID: 'ses_err',
        error: 'Plain string failure',
      }),
    )
    parser.feed(
      JSON.stringify({
        type: 'error',
        timestamp: 13,
        sessionID: 'ses_err',
        message: 'Top-level error message',
      }),
    )
    parser.feed(
      JSON.stringify({
        type: 'error',
        timestamp: 14,
        sessionID: 'ses_err',
      }),
    )

    expect(parser.getErrors()).toEqual([
      { type: 'auth_error', message: 'Missing OPENCODE_API_KEY' },
      { type: 'RateLimitError', message: 'Quota exceeded' },
      { type: null, message: 'Plain string failure' },
      { type: null, message: 'Top-level error message' },
      { type: null, message: 'Unknown OpenCode error' },
    ])
    expect(parser.getError()).toEqual({ type: null, message: 'Unknown OpenCode error' })
  })

  test('ignores blank lines, non-JSON output, malformed JSON, and auxiliary events', () => {
    const parser = createOpenCodeJsonStreamParser()
    expect(parser.feed('')).toBe(false)
    expect(parser.feed('   ')).toBe(false)
    expect(parser.feed('[opencode] plain text banner')).toBe(false)
    expect(parser.feed('{invalid json')).toBe(false)
    expect(parser.feed('[1, 2, 3]')).toBe(false)
    expect(parser.feed('{"noType": true}')).toBe(false)
    expect(parser.feed(JSON.stringify({ type: 'retry', timestamp: 1, sessionID: 'ses_3' }))).toBe(
      true,
    )
    expect(
      parser.feed(JSON.stringify({ type: 'background_wait', timestamp: 2, sessionID: 'ses_3' })),
    ).toBe(true)
    expect(
      parser.feed(
        JSON.stringify({
          type: 'text',
          timestamp: 3,
          sessionID: 'ses_3',
          part: { messageID: 'msg_ok', type: 'text', text: 'All good.' },
        }),
      ),
    ).toBe(true)

    expect(parser.getFinalText()).toBe('All good.')
    expect(parser.getError()).toBeNull()
    expect(parser.getResult().eventCounts).toEqual({
      retry: 1,
      background_wait: 1,
      text: 1,
    })
  })
})
