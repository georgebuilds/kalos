/** Maximum number of log lines retained in memory per execution. */
export const MAX_RETAINED_LOG_LINES = 50_000

/** Maximum stdout tail retained for PR_URL extraction and error reporting. */
export const MAX_RETAINED_STDOUT_CHARS = 1_000_000

/**
 * Append-only line buffer that drops the oldest lines once the configured cap
 * is exceeded. Absolute indexes are preserved so a stream consumer can keep
 * reading from where it left off even after old lines are discarded.
 */
export class RetainedLines {
  private lines: string[] = []
  private baseIndex = 0

  constructor(private readonly maxLines: number = MAX_RETAINED_LOG_LINES) {}

  push(line: string): void {
    this.lines.push(line)
    if (this.lines.length > this.maxLines) {
      const drop = this.lines.length - this.maxLines
      this.lines.splice(0, drop)
      this.baseIndex += drop
    }
  }

  /** Total number of lines ever pushed, including discarded ones. */
  get length(): number {
    return this.baseIndex + this.lines.length
  }

  /** Absolute index of the oldest line still retained. */
  get earliestIndex(): number {
    return this.baseIndex
  }

  at(index: number): string | undefined {
    return this.lines[index - this.baseIndex]
  }
}

/** Keep only the newest characters up to a bounded buffer. */
export class TailText {
  private chunks: string[] = []
  private size = 0

  constructor(private readonly maxChars: number = MAX_RETAINED_STDOUT_CHARS) {}

  push(chunk: string): void {
    if (!chunk || this.maxChars <= 0) return
    this.chunks.push(chunk)
    this.size += chunk.length
    while (this.size > this.maxChars && this.chunks.length > 0) {
      const excess = this.size - this.maxChars
      const first = this.chunks[0]!
      if (first.length <= excess) {
        this.chunks.shift()
        this.size -= first.length
      } else {
        this.chunks[0] = first.slice(excess)
        this.size -= excess
      }
    }
  }

  toString(): string {
    return this.chunks.join('')
  }
}
