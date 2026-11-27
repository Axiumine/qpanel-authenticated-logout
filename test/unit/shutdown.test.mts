import { afterEach, describe, expect, it, vi } from 'vitest'

import { shutdown, SHUTDOWN_TIMEOUT_MS } from '../../src/shutdown.mts'

afterEach(() => {
  vi.useRealTimers()
})

describe('shutdown', () => {
  it('closes the server, then the Redis client, and answers 0', async () => {
    const order: string[] = []
    const onError = vi.fn()

    const code = await shutdown({
      close: () => Promise.resolve().then(() => void order.push('close')),
      disconnect: () => Promise.resolve().then(() => void order.push('disconnect')),
      onError
    })

    expect(code).toBe(0)
    expect(order).toEqual(['close', 'disconnect'])
    expect(onError).not.toHaveBeenCalled()
  })

  it('reports a failed close, still disconnects, and answers 1', async () => {
    const failure = new Error('close failed')
    const disconnect = vi.fn(() => Promise.resolve())
    const onError = vi.fn()

    const code = await shutdown({ close: () => Promise.reject(failure), disconnect, onError })

    expect(code).toBe(1)
    expect(disconnect).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure)
  })

  it('reports a failed disconnect and answers 1', async () => {
    const failure = new Error('disconnect failed')
    const onError = vi.fn()

    const code = await shutdown({ close: () => Promise.resolve(), disconnect: () => Promise.reject(failure), onError })

    expect(code).toBe(1)
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure)
  })

  it('gives up at the deadline, reports it, and answers 1', async () => {
    vi.useFakeTimers()

    const onError = vi.fn()
    const pending = shutdown({
      close: () => new Promise<void>(() => undefined),
      disconnect: () => Promise.resolve(),
      onError,
      timeoutMs: 250
    })

    await vi.advanceTimersByTimeAsync(249)
    expect(onError).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)

    await expect(pending).resolves.toBe(1)
    expect(onError).toHaveBeenCalledExactlyOnceWith(new Error('Shutdown timed out'))
  })

  it('waits ten seconds by default', async () => {
    vi.useFakeTimers()

    const onError = vi.fn()
    const pending = shutdown({ close: () => new Promise<void>(() => undefined), disconnect: () => Promise.resolve(), onError })

    expect(SHUTDOWN_TIMEOUT_MS).toBe(10_000)

    await vi.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS - 1)
    expect(onError).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)

    await expect(pending).resolves.toBe(1)
  })

  it('leaves no timer behind when it finishes in time', async () => {
    vi.useFakeTimers()

    await shutdown({ close: () => Promise.resolve(), disconnect: () => Promise.resolve(), onError: vi.fn() })

    expect(vi.getTimerCount()).toBe(0)
  })
})
