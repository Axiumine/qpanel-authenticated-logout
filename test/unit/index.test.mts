import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ReporterDeps } from '../../src/report.mts'
import type { ShutdownOptions } from '../../src/shutdown.mts'

// src/index.mts runs when it is imported, so each test sets the fakes up and then imports it afresh. Everything it wires is
// faked: what these tests hold is the order of the wiring, what each part is handed, and what a signal or a failed boot does.
const wiring = vi.hoisted(() => ({
  createReporter: vi.fn(),
  watch: vi.fn(),
  startSentry: vi.fn(),
  report: vi.fn(),
  exitWith: vi.fn<(code: number) => Promise<void>>(),
  bootFailed: vi.fn<(error: unknown) => Promise<void>>(),
  flush: vi.fn(),
  loadEnvFiles: vi.fn(),
  loadFromInfisical: vi.fn(),
  readConfig: vi.fn(),
  redisLoaded: vi.fn(),
  redisClient: { name: 'the Redis client' },
  connect: vi.fn<() => Promise<void>>(),
  disconnect: vi.fn<() => Promise<void>>(),
  startService: vi.fn(),
  close: vi.fn<() => Promise<void>>(),
  shutdown: vi.fn<(options: ShutdownOptions) => Promise<number>>()
}))

vi.mock('@sentry/node', () => ({ flush: wiring.flush }))
vi.mock('../../src/config.mts', () => ({ readConfig: wiring.readConfig }))
vi.mock('../../src/env.mts', () => ({ loadEnvFiles: wiring.loadEnvFiles }))
vi.mock('../../src/infisical.mts', () => ({ loadFromInfisical: wiring.loadFromInfisical }))
vi.mock('../../src/report.mts', () => ({ createReporter: wiring.createReporter }))
vi.mock('../../src/service.mts', () => ({ startService: wiring.startService }))
vi.mock('../../src/shutdown.mts', () => ({ shutdown: wiring.shutdown }))

type Signal = 'SIGTERM' | 'SIGINT'

const SIGNALS: readonly Signal[] = ['SIGTERM', 'SIGINT']
const CONFIG = { port: 4144 }

/** The listeners the process had before the test: the runner's own, which the tests leave alone. */
const listenersOf = (signal: Signal) => process.rawListeners(signal) as unknown as (() => void)[]
const before = new Map(SIGNALS.map((signal) => [signal, listenersOf(signal)]))
const added = (signal: Signal) => listenersOf(signal).filter((listener) => !before.get(signal)?.includes(listener))

const boot = async (): Promise<void> => {
  await import('../../src/index.mts')
}

const order = (mock: { mock: { invocationCallOrder: number[] } }) => mock.mock.invocationCallOrder[0] ?? Number.NaN

let exit: ReturnType<typeof vi.fn<(code?: number | string | null) => void>>
let info: ReturnType<typeof vi.fn<(line: string) => void>>
let errors: ReturnType<typeof vi.fn<(line: string) => void>>

beforeEach(() => {
  vi.resetAllMocks()
  vi.resetModules()
  // Registered again for every test, so that the factory runs when index.mts imports the module, and not before.
  vi.doMock('@axiumine/koa-utils/dataSources/Redis', () => {
    wiring.redisLoaded()

    return { redisClient: wiring.redisClient, RedisConnect: wiring.connect, RedisDisconnect: wiring.disconnect }
  })
  wiring.createReporter.mockReturnValue({
    watch: wiring.watch,
    startSentry: wiring.startSentry,
    report: wiring.report,
    stop: wiring.exitWith,
    bootFailed: wiring.bootFailed
  })
  wiring.exitWith.mockResolvedValue()
  wiring.bootFailed.mockResolvedValue()
  wiring.loadFromInfisical.mockResolvedValue(undefined)
  wiring.readConfig.mockReturnValue(CONFIG)
  wiring.connect.mockResolvedValue()
  wiring.disconnect.mockResolvedValue()
  wiring.close.mockResolvedValue()
  wiring.startService.mockResolvedValue({ host: '127.0.0.1', port: 4144, close: wiring.close })
  wiring.shutdown.mockResolvedValue(0)
  exit = vi.fn<(code?: number | string | null) => void>()
  info = vi.fn<(line: string) => void>()
  errors = vi.fn<(line: string) => void>()
  vi.spyOn(process, 'exit').mockImplementation(exit as unknown as typeof process.exit)
  vi.spyOn(console, 'info').mockImplementation(info)
  vi.spyOn(console, 'error').mockImplementation(errors)
})

afterEach(() => {
  for (const signal of SIGNALS) {
    for (const listener of added(signal)) process.removeListener(signal, listener)
  }
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('the process wiring, a start', () => {
  it('watches, loads the env files and Infisical, starts Sentry, then reads the config and only then loads Redis', async () => {
    await boot()

    expect(wiring.watch).toHaveBeenCalledOnce()
    expect(wiring.watch.mock.calls[0]?.[0]).toBe(process)
    expect(wiring.loadEnvFiles).toHaveBeenCalledOnce()
    expect(wiring.loadEnvFiles.mock.calls[0]?.[0]).toBe(process.cwd())
    expect(wiring.loadEnvFiles.mock.calls[0]?.[1]).toBe(process.env)
    expect(wiring.loadFromInfisical).toHaveBeenCalledOnce()
    expect(wiring.loadFromInfisical.mock.calls[0]?.[0]).toBe(process.env)
    expect(wiring.loadFromInfisical.mock.calls[0]?.[1]).toBe(fetch)
    expect(wiring.startSentry).toHaveBeenCalledOnce()
    expect(wiring.startSentry.mock.calls[0]?.[0]).toBe(process.env)
    expect(wiring.readConfig).toHaveBeenCalledOnce()
    expect(wiring.readConfig.mock.calls[0]?.[0]).toBe(process.env)

    const steps = [
      wiring.watch,
      wiring.loadEnvFiles,
      wiring.loadFromInfisical,
      wiring.startSentry,
      wiring.readConfig,
      wiring.redisLoaded,
      wiring.connect,
      wiring.startService
    ]
    const ran = steps.map(order)
    expect(ran).toEqual([...ran].sort((a, b) => a - b))
    expect(wiring.startService).toHaveBeenCalledExactlyOnceWith({
      config: CONFIG,
      store: wiring.redisClient,
      onError: wiring.report
    })
    expect(wiring.bootFailed).not.toHaveBeenCalled()
    expect(wiring.disconnect).not.toHaveBeenCalled()
  })

  it('hands the reporter the Sentry SDK, the error log and the exit of the process', async () => {
    await boot()

    const deps = wiring.createReporter.mock.calls[0]?.[0] as ReporterDeps
    expect(deps.sentry).toMatchObject({ flush: wiring.flush })

    deps.write('one line')
    deps.exit(7)

    expect(errors).toHaveBeenCalledExactlyOnceWith('one line')
    expect(exit).toHaveBeenCalledExactlyOnceWith(7)
  })

  it("logs what Infisical prints, and where it serves with the environment's name", async () => {
    vi.stubEnv('NODE_ENV', 'staging')

    await boot()

    expect(info).toHaveBeenCalledExactlyOnceWith('Serving http://127.0.0.1:4144/logout for staging.')

    const print = wiring.loadFromInfisical.mock.calls[0]?.[2] as (line: string) => void
    print('Infisical set 2 names.')

    expect(info).toHaveBeenLastCalledWith('Infisical set 2 names.')
  })

  it('says the environment is unknown when NODE_ENV is not set', async () => {
    vi.stubEnv('NODE_ENV', undefined)

    await boot()

    expect(info).toHaveBeenCalledExactlyOnceWith('Serving http://127.0.0.1:4144/logout for unknown.')
  })
})

describe('the process wiring, a start that fails', () => {
  const failure = new Error('it did not work')

  const expectNoSignalHandled = () => {
    expect(SIGNALS.flatMap(added)).toEqual([])
    expect(info).not.toHaveBeenCalled()
  }

  it('stops at an Infisical that fails, before Sentry, the config and Redis', async () => {
    wiring.loadFromInfisical.mockRejectedValue(failure)
    // The real `bootFailed` ends the process: a rejection stands for it, so that nothing after it runs here either.
    wiring.bootFailed.mockRejectedValue(new Error('the process ended'))

    await expect(boot()).rejects.toThrow('the process ended')

    expect(wiring.bootFailed).toHaveBeenCalledExactlyOnceWith(failure)
    expect(wiring.startSentry).not.toHaveBeenCalled()
    expect(wiring.readConfig).not.toHaveBeenCalled()
    expect(wiring.redisLoaded).not.toHaveBeenCalled()
    expectNoSignalHandled()
  })

  it('reports a configuration that is refused, without loading Redis', async () => {
    wiring.readConfig.mockImplementation(() => {
      throw failure
    })

    await boot()

    expect(wiring.bootFailed).toHaveBeenCalledExactlyOnceWith(failure)
    expect(wiring.redisLoaded).not.toHaveBeenCalled()
    expectNoSignalHandled()
  })

  it('reports a Redis that does not connect, without starting the service', async () => {
    wiring.connect.mockRejectedValue(failure)

    await boot()

    expect(wiring.bootFailed).toHaveBeenCalledExactlyOnceWith(failure)
    expect(wiring.startService).not.toHaveBeenCalled()
    expectNoSignalHandled()
  })

  it('closes Redis when the service does not start, then reports why', async () => {
    wiring.startService.mockRejectedValue(failure)

    await boot()

    expect(wiring.disconnect).toHaveBeenCalledOnce()
    expect(wiring.report).not.toHaveBeenCalled()
    expect(wiring.bootFailed).toHaveBeenCalledExactlyOnceWith(failure)
    expect(order(wiring.disconnect)).toBeLessThan(order(wiring.bootFailed))
    expectNoSignalHandled()
  })

  it('reports a Redis that does not close too, and keeps the first failure as the cause', async () => {
    const closing = new Error('nor did this')
    wiring.startService.mockRejectedValue(failure)
    wiring.disconnect.mockRejectedValue(closing)

    await boot()

    expect(wiring.report).toHaveBeenCalledExactlyOnceWith(closing)
    expect(wiring.bootFailed).toHaveBeenCalledExactlyOnceWith(failure)
  })
})

describe('the process wiring, a signal', () => {
  it.each(SIGNALS)('on %s shuts the service and Redis down, then exits with the answer', async (signal) => {
    wiring.shutdown.mockResolvedValue(1)
    await boot()
    expect(added(signal)).toHaveLength(1)

    added(signal)[0]?.()

    expect(info).toHaveBeenLastCalledWith(`${signal} received, shutting down.`)
    expect(wiring.shutdown).toHaveBeenCalledOnce()
    const options = wiring.shutdown.mock.calls[0]?.[0]
    expect(options?.disconnect).toBe(wiring.disconnect)
    expect(options?.onError).toBe(wiring.report)
    expect(wiring.close).not.toHaveBeenCalled()

    await options?.close()

    expect(wiring.close).toHaveBeenCalledOnce()
    await vi.waitFor(() => {
      expect(wiring.exitWith).toHaveBeenCalledExactlyOnceWith(1)
    })
  })

  it('shuts down once, whatever signals follow the first', async () => {
    await boot()

    added('SIGTERM')[0]?.()
    added('SIGINT')[0]?.()
    added('SIGTERM')[0]?.()

    expect(wiring.shutdown).toHaveBeenCalledOnce()
    expect(info.mock.calls.slice(1)).toEqual([['SIGTERM received, shutting down.']])
  })
})
