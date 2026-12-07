/**
 * Shared parser for `opencode run --format json` NDJSON event streams.
 *
 * OpenCode emits one JSON object per line with `{ type, timestamp, sessionID, ... }`.
 * Relevant event types verified against `opencode v2.4.5`:
 * - `step_start`: `{ type: "step_start", timestamp, sessionID, part: { id, sessionID, messageID, type: "step-start", snapshot? } }`
 * - `text`: `{ type: "text", timestamp, sessionID, part: { id, sessionID, messageID, type: "text", text, time?: { start, end } } }`
 * - `tool_use`: `{ type: "tool_use", timestamp, sessionID, part: { partID, sessionID, messageID, type: "tool", id, tool, state } }`
 * - `step_finish`: `{ type: "step_finish", timestamp, sessionID, part: { id, sessionID, messageID, type: "step-finish", reason, snapshot?, cost, tokens } }`
 * - `error`: `{ type: "error", timestamp, sessionID, error: { type?, name?, message?, data?: { message? } } }`
 */

export type OpenCodeStreamError = {
  type: string | null
  message: string
}

export type OpenCodeParsedStream = {
  /** Trimmed text of the final assistant message that produced non-empty text, or null. */
  finalText: string | null
  /** Most recent error emitted in an `error` event, or null. */
  error: OpenCodeStreamError | null
  /** All errors recorded in arrival order. */
  errors: readonly OpenCodeStreamError[]
  /** Session ID seen on stream events, if any. */
  sessionId: string | null
  /** Count of parsed OpenCode JSON events by `type`. */
  eventCounts: Readonly<Record<string, number>>
}

export type OpenCodeJsonStreamParser = {
  /** Feed a single stdout line. Returns true if parsed as a typed OpenCode JSON event. */
  feed: (line: string) => boolean
  /** Trimmed text of the final assistant message that produced non-empty text, or null. */
  getFinalText: () => string | null
  /** Alias for `getFinalText()` for callers extracting a task summary. */
  getSummary: () => string | null
  /** Most recent error emitted in an `error` event, or null. */
  getError: () => OpenCodeStreamError | null
  /** All errors emitted in arrival order. */
  getErrors: () => readonly OpenCodeStreamError[]
  /** Full parsed snapshot of the stream so far. */
  getResult: () => OpenCodeParsedStream
}

type RawOpenCodeEvent = {
  type?: unknown
  timestamp?: unknown
  sessionID?: unknown
  part?: {
    id?: unknown
    partID?: unknown
    sessionID?: unknown
    messageID?: unknown
    type?: unknown
    text?: unknown
    tool?: unknown
    reason?: unknown
  }
  error?: unknown
  message?: unknown
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractErrorDetail(event: RawOpenCodeEvent): OpenCodeStreamError {
  const err = event.error
  if (typeof err === 'string' && err.trim().length > 0) {
    return { type: null, message: err.trim() }
  }
  if (isPlainObject(err)) {
    const type =
      typeof err.type === 'string' && err.type.length > 0
        ? err.type
        : typeof err.name === 'string' && err.name.length > 0
          ? err.name
          : null

    const directMessage =
      typeof err.message === 'string' && err.message.trim().length > 0 ? err.message.trim() : null
    const nestedData = isPlainObject(err.data) ? err.data : null
    const nestedMessage =
      nestedData && typeof nestedData.message === 'string' && nestedData.message.trim().length > 0
        ? nestedData.message.trim()
        : null

    return {
      type,
      message: directMessage ?? nestedMessage ?? type ?? 'Unknown OpenCode error',
    }
  }
  if (typeof event.message === 'string' && event.message.trim().length > 0) {
    return { type: null, message: event.message.trim() }
  }
  return { type: null, message: 'Unknown OpenCode error' }
}

const FALLBACK_MESSAGE_ID = '__default__'

/**
 * Create a streaming NDJSON parser for `opencode run --format json`.
 *
 * Accumulates `text` chunks grouped by `part.messageID` in arrival order,
 * tracks `step_start`, `tool_use`, `step_finish`, and `error` events, and
 * resolves the final non-empty assistant message text alongside error details.
 */
export function createOpenCodeJsonStreamParser(): OpenCodeJsonStreamParser {
  const textByMessage = new Map<string, string[]>()
  const errors: OpenCodeStreamError[] = []
  const eventCounts: Record<string, number> = {}
  let sessionId: string | null = null
  let currentMessageId: string | null = null

  function getFinalText(): string | null {
    const entries = [...textByMessage.entries()]
    for (let i = entries.length - 1; i >= 0; i--) {
      const chunks = entries[i]![1]
      const joined = chunks.join('').trim()
      if (joined.length > 0) return joined
    }
    return null
  }

  function getError(): OpenCodeStreamError | null {
    return errors.length > 0 ? errors[errors.length - 1]! : null
  }

  return {
    feed(line: string): boolean {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) return false

      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        return false
      }
      if (!isPlainObject(parsed)) return false

      const event = parsed as RawOpenCodeEvent
      if (typeof event.type !== 'string' || event.type.length === 0) return false

      if (typeof event.sessionID === 'string' && event.sessionID.length > 0) {
        sessionId = event.sessionID
      }

      eventCounts[event.type] = (eventCounts[event.type] ?? 0) + 1

      const part = isPlainObject(event.part) ? event.part : null
      const partMessageId =
        part && typeof part.messageID === 'string' && part.messageID.length > 0
          ? part.messageID
          : null

      switch (event.type) {
        case 'step_start':
        case 'tool_use':
        case 'step_finish': {
          if (partMessageId) currentMessageId = partMessageId
          break
        }
        case 'text': {
          if (part && typeof part.text === 'string') {
            const messageId = partMessageId ?? currentMessageId ?? FALLBACK_MESSAGE_ID
            currentMessageId = messageId
            let chunks = textByMessage.get(messageId)
            if (!chunks) {
              chunks = []
              textByMessage.set(messageId, chunks)
            }
            chunks.push(part.text)
          }
          break
        }
        case 'error': {
          errors.push(extractErrorDetail(event))
          break
        }
        default: {
          // Ignore auxiliary event types such as retry or background_wait.
          break
        }
      }

      return true
    },

    getFinalText,
    getSummary: getFinalText,
    getError,
    getErrors(): readonly OpenCodeStreamError[] {
      return [...errors]
    },
    getResult(): OpenCodeParsedStream {
      return {
        finalText: getFinalText(),
        error: getError(),
        errors: [...errors],
        sessionId,
        eventCounts: { ...eventCounts },
      }
    },
  }
}

/** Parse a complete iterable of NDJSON lines from `opencode run --format json`. */
export function parseOpenCodeJsonStream(lines: Iterable<string>): OpenCodeParsedStream {
  const parser = createOpenCodeJsonStreamParser()
  for (const line of lines) parser.feed(line)
  return parser.getResult()
}
