import { afterEach, describe, expect, it, vi } from 'vitest'
import { TurnWatchdog } from '../src/adapter.ts'

describe('TurnWatchdog', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('resets the idle deadline on progress', () => {
    vi.useFakeTimers()
    const watchdog = new TurnWatchdog(undefined, 1_000, 0)
    watchdog.startIdle()
    vi.advanceTimersByTime(900)
    expect(watchdog.signal.aborted).toBe(false)
    watchdog.touch()
    vi.advanceTimersByTime(900)
    expect(watchdog.signal.aborted).toBe(false)
    vi.advanceTimersByTime(200)
    expect(watchdog.signal.aborted).toBe(true)
    watchdog.dispose()
  })

  it('pauses while DSH is executing a tool and resumes afterwards', () => {
    vi.useFakeTimers()
    const watchdog = new TurnWatchdog(undefined, 1_000, 0)
    watchdog.startIdle()
    watchdog.pause()
    vi.advanceTimersByTime(5_000)
    expect(watchdog.signal.aborted).toBe(false)
    watchdog.resume()
    vi.advanceTimersByTime(900)
    expect(watchdog.signal.aborted).toBe(false)
    vi.advanceTimersByTime(200)
    expect(watchdog.signal.aborted).toBe(true)
    watchdog.dispose()
  })

  it('enforces the optional hard turn limit', () => {
    vi.useFakeTimers()
    const watchdog = new TurnWatchdog(undefined, 10_000, 2_000)
    watchdog.startIdle()
    vi.advanceTimersByTime(2_500)
    expect(watchdog.signal.aborted).toBe(true)
    expect((watchdog.signal.reason as Error).message).toContain('hard limit')
    watchdog.dispose()
  })

  it('propagates parent cancellation', () => {
    const parent = new AbortController()
    const watchdog = new TurnWatchdog(parent.signal, 1_000, 0)
    parent.abort(new Error('cancelled'))
    expect(watchdog.signal.aborted).toBe(true)
    expect((watchdog.signal.reason as Error).message).toBe('cancelled')
    watchdog.dispose()
  })
})
