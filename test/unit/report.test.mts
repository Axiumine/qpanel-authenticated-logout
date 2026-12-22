import { type ExecException, execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import * as Sentry from '@sentry/node'
import { afterAll, beforeAll, describe, expect, it, type MockInstance, vi } from 'vitest'

import { createReporter, FLUSH_TIMEOUT_MS, type SentryApi } from '../../src/report.mts'
import { FakeStore } from '../support/fakeStore.mts'
import { startTestService } from '../support/service.mts'

const DSN = 'https://public@127.0.0.1:9/1'
const PREFIX = '[qpanel-authenticated-logout]'

/** A reporter over a stand-in for the SDK. `done` is what happened, in order. */
function fakeReporter(flush: () => Promise<boolean> = () => Promise.resolve(true)) {
  const done: string[] = []
  const sentry = {
    init: vi.fn(),
    httpIntegration: vi.fn(() => ({ name: 'Http' })),
    onUnhandledRejectionIntegration: vi.fn(() => ({ name: 'OnUnhandledRejection' })),
    captureException: vi.fn(() => {
      done.push('capture')

      return 'event-id'
    }),
    flush: vi.fn((timeout?: number) => {
      done.push(`flush ${String(timeout)}`)

      return flush()
    })
  }
  const exit = vi.fn((code: number) => {
    done.push(`exit ${String(code)}`)
  })
  const reporter = createReporter({
    sentry: sentry as unknown as SentryApi,
    write: (line) => {
      done.push(line)
    },
    exit
  })

  return { reporter, sentry, exit, done }
}

/** An error event that says things in every place text can sit. */
function talkativeEvent(): Sentry.ErrorEvent {
  return {
    type: undefined,
    environment: 'staging',
    message: 'Tr0ub4dor in a message',
    logentry: { message: 'Tr0ub4dor in a log entry' },
    extra: { __serialized__: { note: 'Tr0ub4dor in an object' } },
    breadcrumbs: [{ message: 'Tr0ub4dor in a breadcrumb' }],
    request: { url: 'https://host.test/x' },
    user: { id: 'Tr0ub4dor' },
    exception: {
      values: [
        { type: 'Error', value: 'Tr0ub4dor in the cause', stacktrace: { frames: [{ function: 'login', lineno: 3 }] } },
        { type: 'TypeError', value: 'Tr0ub4dor in the error' }
      ]
    }
  }
}

const SAID_NOTHING = {
  type: undefined,
  environment: 'staging',
  exception: {
    values: [
      { type: 'Error', value: '[Filtered]', stacktrace: { frames: [{ function: 'login', lineno: 3 }] } },
      { type: 'TypeError', value: '[Filtered]' }
    ]
  }
}

describe('startSentry', () => {
  it.each([
    ['no DSN', {}],
    ['an empty DSN', { DSN: '', NODE_ENV: 'production' }]
  ])('does nothing with %s', (_label, env) => {
    const { reporter, sentry } = fakeReporter()

    reporter.startSentry(env)

    expect(sentry.init).not.toHaveBeenCalled()
    expect(sentry.httpIntegration).not.toHaveBeenCalled()
    expect(sentry.onUnhandledRejectionIntegration).not.toHaveBeenCalled()
  })

  it('initialises the SDK with the shared options of the DSN and the environment, and a silent rejection handler', () => {
    const { reporter, sentry } = fakeReporter()

    reporter.startSentry({ DSN, NODE_ENV: 'staging' })

    expect(sentry.httpIntegration).toHaveBeenCalledExactlyOnceWith({
      maxIncomingRequestBodySize: 'none',
      trackIncomingRequestsAsSessions: false
    })
    expect(sentry.onUnhandledRejectionIntegration).toHaveBeenCalledExactlyOnceWith({ mode: 'none' })
    expect(sentry.init).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        dsn: DSN,
        environment: 'staging',
        integrations: expect.any(Function) as unknown,
        enableLogs: false,
        enableMetrics: false
      })
    )
  })

  it('keeps the shared integrations and the silent rejection handler, and drops the process session of the SDK', () => {
    const { reporter, sentry } = fakeReporter()

    reporter.startSentry({ DSN, NODE_ENV: 'staging' })

    const [[options]] = sentry.init.mock.calls as unknown as [
      [{ integrations: (defaults: { name: string }[]) => { name: string }[] }]
    ]

    expect(options.integrations([{ name: 'ProcessSession' }, { name: 'Console' }])).toStrictEqual([
      { name: 'Console' },
      { name: 'Http' },
      { name: 'OnUnhandledRejection' }
    ])
  })
})

describe('what is sent', () => {
  it('has its text withheld and is then scrubbed', () => {
    const { reporter, sentry } = fakeReporter()

    reporter.startSentry({ DSN, NODE_ENV: 'staging' })

    const [[options]] = sentry.init.mock.calls as unknown as [[{ beforeSend: (event: Sentry.ErrorEvent) => unknown }]]

    expect(options.beforeSend(talkativeEvent())).toStrictEqual(SAID_NOTHING)
  })

  it('is never a transaction', () => {
    const { reporter, sentry } = fakeReporter()

    reporter.startSentry({ DSN, NODE_ENV: 'staging' })

    const [[options]] = sentry.init.mock.calls as unknown as [[{ beforeSendTransaction: (event: unknown) => unknown }]]

    expect(options.beforeSendTransaction({ type: 'transaction', transaction: 'POST /' })).toBeNull()
  })
})

describe('report', () => {
  it('writes one line with the name, and the code when there is one, and never the message', () => {
    const { reporter, done } = fakeReporter()
    const driver = Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:6379 as qpanel_prod with hunter2'), {
      code: 'ECONNREFUSED'
    })

    reporter.report(new RangeError('a value of hunter2 is out of range'))
    reporter.report(driver)
    reporter.report('hunter2')

    expect(done).toEqual([
      `${PREFIX} RangeError`,
      'capture',
      `${PREFIX} Error (ECONNREFUSED)`,
      'capture',
      `${PREFIX} a value that is not an Error was thrown`,
      'capture'
    ])
  })

  it('hands Sentry the error and nothing else', () => {
    const { reporter, sentry, exit, done } = fakeReporter()
    const error = new TypeError('the store is closed', { cause: new Error('the cause') })

    reporter.report(error)

    expect(done).toEqual([`${PREFIX} TypeError`, 'capture'])
    expect(sentry.captureException).toHaveBeenCalledExactlyOnceWith(error)
    expect(exit).not.toHaveBeenCalled()
  })

  it('says a fixed sentence for a thrown value that is not an Error', () => {
    const { reporter, sentry, done } = fakeReporter()

    reporter.report({ token: 'made-up' })

    expect(done[0]).toBe(`${PREFIX} a value that is not an Error was thrown`)
    expect(sentry.captureException).toHaveBeenCalledExactlyOnceWith({ token: 'made-up' })
  })
})

describe('stop, crash and bootFailed', () => {
  it('waits two seconds at most for the events still held', () => {
    expect(FLUSH_TIMEOUT_MS).toBe(2000)
  })

  it('exits with the code only after the flush answered', async () => {
    let release: (sent: boolean) => void = () => undefined
    const { reporter, exit, done } = fakeReporter(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    const stopped = reporter.stop(0)

    await new Promise((resolve) => setImmediate(resolve))
    expect(exit).not.toHaveBeenCalled()
    release(true)
    await stopped

    expect(done).toEqual(['flush 2000', 'exit 0'])
  })

  it('exits even when the flush fails', async () => {
    const { reporter, exit } = fakeReporter(() => Promise.reject(new Error('no transport')))

    await expect(reporter.stop(0)).rejects.toThrow('no transport')
    expect(exit).toHaveBeenCalledExactlyOnceWith(0)
  })

  it('reports a crash, flushes and exits 1', async () => {
    const { reporter, sentry, done } = fakeReporter()
    const error = new Error('boom')

    await reporter.crash(error)

    expect(done).toEqual([`${PREFIX} uncaught: Error`, 'capture', 'flush 2000', 'exit 1'])
    expect(sentry.captureException).toHaveBeenCalledExactlyOnceWith(error)
  })

  it.each<[string, unknown, string]>([
    ['a code', Object.assign(new RangeError('made-up text'), { code: 'ERR_MADE_UP' }), 'RangeError (ERR_MADE_UP)'],
    ['a code that is not text', Object.assign(new RangeError('made-up text'), { code: 7 }), 'RangeError'],
    ['no Error at all', 'made-up text', 'a value that is not an Error was thrown']
  ])('logs the name and the code alone of a crash with %s', async (_label, error, said) => {
    const { reporter, done } = fakeReporter()

    await reporter.crash(error)

    expect(done[0]).toBe(`${PREFIX} uncaught: ${said}`)
  })

  it('says that the service could not start, reports why, flushes and exits 1', async () => {
    const { reporter, sentry, done } = fakeReporter()
    const error = new Error('boom')

    await reporter.bootFailed(error)

    expect(done).toEqual(['fatal: the service could not start. Error: boom', 'capture', 'flush 2000', 'exit 1'])
    expect(sentry.captureException).toHaveBeenCalledExactlyOnceWith(error)
  })

  it('says only that something that is not an Error was thrown when a boot fails with one', async () => {
    const { reporter, done } = fakeReporter()

    await reporter.bootFailed('made-up text')

    expect(done[0]).toBe('fatal: the service could not start. a value that is not an Error was thrown')
  })
})

describe('watch', () => {
  it.each(['unhandledRejection', 'uncaughtException'])('crashes on %s', async (event) => {
    const { reporter, sentry, done } = fakeReporter()
    const emitter = new EventEmitter()
    const error = new Error('boom')

    reporter.watch(emitter)
    emitter.emit(event, error, 'the second argument Node adds')
    await new Promise((resolve) => setImmediate(resolve))

    expect(done).toEqual([`${PREFIX} uncaught: Error`, 'capture', 'flush 2000', 'exit 1'])
    expect(sentry.captureException).toHaveBeenCalledExactlyOnceWith(error)
  })
})

// A process of its own, wired as src/index.mts is (test/support/crashChild.mts), so that what answers is Node, the service and the
// SDK's own handlers together. Its events go to a collector on the loopback.
describe('an error nothing caught, in a process of its own', () => {
  const CHILD = fileURLToPath(new URL('../support/crashChild.mts', import.meta.url))
  const received: string[] = []
  const collector = createServer((request, response) => {
    let body = ''

    request
      .setEncoding('utf8')
      .on('data', (chunk: string) => {
        body += chunk
      })
      .on('end', () => {
        received.push(body)
        response.end('{}')
      })
  })

  beforeAll(async () => {
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve))
  })

  afterAll(() => {
    collector.close()
  })

  /** Runs the child, which must end badly, and answers how. */
  const run = (failure: string, env: NodeJS.ProcessEnv) =>
    promisify(execFile)(process.execPath, ['--no-deprecation', CHILD, failure], { env, timeout: 20_000 }).then(
      () => {
        throw new Error('the child ended with exit 0')
      },
      (error: unknown) => {
        const { code, stdout, stderr } = error as ExecException

        return { code, stdout, stderr }
      }
    )

  it.each([
    ['rejection', 'without', 0],
    ['exception', 'without', 0],
    ['rejection', 'with', 1],
    ['exception', 'with', 1]
  ])('ends it with exit 1 and one line (%s, %s a DSN)', async (failure, dsn, events) => {
    const { port } = collector.address() as AddressInfo

    received.length = 0

    const ended = await run(failure, {
      NODE_ENV: 'test',
      ...(dsn === 'with' ? { DSN: `http://public@127.0.0.1:${String(port)}/1` } : {})
    })

    expect(ended).toEqual({ code: 1, stdout: '', stderr: `${PREFIX} uncaught: TypeError (ERR_MADE_UP)\n` })
    // The event left before the process did, and without a word of the error.
    expect(received.join('\n').split('{"type":"event"')).toHaveLength(events + 1)
    expect(received.join('\n')).not.toContain('Tr0ub4dor')
  })
})

// The SDK itself, the real `beforeSend` and a transport that keeps the envelopes in memory: nothing leaves the process. The tests
// of this block run in order: the SDK is initialised once and stays.
describe('with the real SDK', () => {
  const processEvents = ['uncaughtException', 'unhandledRejection'] as const
  const before = new Map(processEvents.map((event) => [event, process.listeners(event)]))
  const envelopes: unknown[] = []
  const lines: string[] = []
  const reporter = createReporter({
    sentry: {
      init: (options) =>
        Sentry.init({
          ...options,
          transport: () => ({
            send: (envelope) => {
              envelopes.push(envelope)

              return Promise.resolve({})
            },
            flush: () => Promise.resolve(true)
          })
        }),
      httpIntegration: Sentry.httpIntegration,
      onUnhandledRejectionIntegration: Sentry.onUnhandledRejectionIntegration,
      captureException: Sentry.captureException,
      flush: Sentry.flush
    },
    write: (line) => {
      lines.push(line)
    },
    exit: () => undefined
  })

  /** The event items of every envelope sent so far. */
  async function sentEvents(): Promise<unknown[]> {
    await Sentry.flush(FLUSH_TIMEOUT_MS)

    return (envelopes as [unknown, [{ type: string }, unknown][]][]).flatMap(([, items]) =>
      items.filter(([header]) => header.type === 'event').map(([, event]) => event)
    )
  }

  /** The listeners this block added to the process. */
  const added = (event: (typeof processEvents)[number]) =>
    process.listeners(event).filter((listener) => !before.get(event)?.includes(listener))

  // Spied on before the SDK wraps the console: its `consoleSandbox` prints through what it found there.
  let consoleError: MockInstance<typeof console.error>
  let consoleWarn: MockInstance<typeof console.warn>

  beforeAll(() => {
    // A release in the environment (a CI run has `GITHUB_SHA`) is what makes the SDK count every request as a session.
    vi.stubEnv('SENTRY_RELEASE', 'a-release-the-environment-names')
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterAll(async () => {
    await Sentry.close()
    for (const event of processEvents) for (const listener of added(event)) process.removeListener(event, listener)
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('initialises nothing and sends nothing without a DSN', async () => {
    reporter.startSentry({ NODE_ENV: 'test' })
    reporter.report(new Error('nobody receives this'))

    expect(Sentry.getClient()).toBeUndefined()
    await expect(sentEvents()).resolves.toEqual([])
    expect(added('unhandledRejection')).toEqual([])
    expect(lines).toEqual([`${PREFIX} Error`])
  })

  it('sends one event for a masked 500, with none of its text, and none for a refusal', async () => {
    reporter.startSentry({ DSN, NODE_ENV: 'test' })

    const store = new FakeStore()
    const service = await startTestService({ store, onError: reporter.report })
    const access = randomUUID()
    const leaked = randomUUID()

    try {
      // Expected refusals: no token (401), a wrong method (405), no session behind the token (498).
      expect((await service.call('mutation { logout }')).status).toBe(401)
      expect((await service.call('query { ping }', { method: 'GET', access })).status).toBe(405)
      expect((await service.call('mutation { logoutAll }', { access })).body.errors).toHaveLength(1)
      await expect(sentEvents()).resolves.toEqual([])

      store.hGetAll = () => Promise.reject(new Error(`the password Tr0ub4dor was refused for ${leaked}`))

      expect((await service.call('mutation { logout }', { access })).status).toBe(500)
    } finally {
      await service.close()
    }

    const events = await sentEvents()
    const sent = JSON.stringify(envelopes)

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ exception: { values: [{ type: 'Error', value: '[Filtered]' }] } })
    expect(sent).not.toContain('Tr0ub4dor')
    expect(sent).not.toContain(leaked)
    expect(sent).not.toContain(access)
  })

  // ADR-028: errors and nothing else. A session is sent apart from the events, so it is the envelopes that are read.
  it('sends events alone: no session for a served request, none for the process', async () => {
    const service = await startTestService()

    try {
      expect((await service.call('query { ping }')).status).toBe(401)
    } finally {
      await service.close()
    }

    await Sentry.flush(FLUSH_TIMEOUT_MS)

    const types = (envelopes as [unknown, [{ type: string }, unknown][]][]).flatMap(([, items]) =>
      items.map(([header]) => header.type)
    )

    // A client report is the SDK's count of what it dropped, by category: no text.
    expect(types).not.toEqual([])
    expect(types.filter((type) => type !== 'event' && type !== 'client_report')).toEqual([])
  })

  it('captures an unhandled rejection without printing it', async () => {
    const earlier = (await sentEvents()).length

    consoleError.mockClear()
    consoleWarn.mockClear()
    for (const listener of added('unhandledRejection')) listener(new Error('rejected and unhandled'), Promise.resolve())

    await expect(sentEvents()).resolves.toHaveLength(earlier + 1)
    expect(consoleError).not.toHaveBeenCalled()
    expect(consoleWarn).not.toHaveBeenCalled()
  })
})
