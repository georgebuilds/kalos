import { describe, expect, test } from 'vitest'
import { MAX_RETAINED_STDOUT_CHARS, RetainedLines, TailText } from './bounded.js'

describe('RetainedLines', () => {
  test('keeps only the newest lines while preserving absolute indexes', () => {
    const lines = new RetainedLines(3)
    for (const line of ['one', 'two', 'three', 'four', 'five']) lines.push(line)

    expect(lines.length).toBe(5)
    expect(lines.earliestIndex).toBe(2)
    expect(lines.at(1)).toBeUndefined()
    expect(lines.at(2)).toBe('three')
    expect(lines.at(3)).toBe('four')
    expect(lines.at(4)).toBe('five')
  })
})

describe('TailText', () => {
  test('keeps the newest characters up to the cap across chunks', () => {
    const tail = new TailText(4)
    tail.push('abc')
    tail.push('def')
    expect(tail.toString()).toBe('cdef')
    tail.push('gh')
    expect(tail.toString()).toBe('efgh')
    expect(new TailText(0).toString()).toBe('')
    expect(new TailText(6).toString()).toBe('')
    expect(MAX_RETAINED_STDOUT_CHARS).toBeGreaterThan(0)
  })
})
