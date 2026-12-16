import type { EventEmitter } from 'node:events'

import { buildSentryOptions } from '@axiumine/qpanel-common/observability/sentry'
import type * as Sentry from '@sentry/node'

/** How long a process about to exit waits for the Sentry events it still holds. */
export const FLUSH_TIMEOUT_MS = 2000

/** What replaces the message of every exception that is sent. */
export const WITHHELD = '[Filtered]'

// TODO(common): move `withholdText` into qpanel-common (`observability/sentry`), in place of every service's copy.
/**
 * An event without anything an error or a library said in words, and without the request and the user: no message of an
 * exception, no message, extra or breadcrumb. What is left says what kind of failure it was and where: the exception's class, the
 * stack frames, the runtime (parent ADR-028).
 *
 * ⚠️ **qPanel is a credential vault, so no error text is sent.** A message can quote whatever the service was handed, and
 * qpanel-common's scrubber removes only what has a name or a shape it knows: a bare password has neither.
 */
export function withholdText(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  const sent: Sentry.ErrorEvent = { ...event }
  const values = event.exception?.values

  delete sent.message
  delete sent.logentry
  delete sent.extra
  delete sent.breadcrumbs
  delete sent.request
  delete sent.user
  if (values !== undefined) sent.exception = { values: values.map((exception) => ({ ...exception, value: WITHHELD })) }

  return sent
}

/** What the service uses of `@sentry/node`, and nothing else: `src/index.mts` hands in the SDK, a test its own. */
export type SentryApi = Pick<
  typeof Sentry,
  'init' | 'httpIntegration' | 'onUnhandledRejectionIntegration' | 'captureException' | 'flush'
>

export interface ReporterDeps {
  sentry: SentryApi
  /** Writes one line of the service's log. */
  write: (line: string) => void
  /** Ends the process. */
  exit: (code: number) => void
}

export interface Reporter {
  /** Starts Sentry when the environment names a `DSN`, and does nothing otherwise. Call it once the env files are loaded. */
  startSentry: (env: NodeJS.ProcessEnv) => void
  /** An unexpected error: one line to the log, and the error to Sentry. */
  report: (error: unknown) => void
  /** Ends the process with `code`, after the events still held had `FLUSH_TIMEOUT_MS` to leave. */
  stop: (code: number) => Promise<void>
  /**
   * Takes over what nothing caught, on `emitter` (the process): an unhandled rejection and an uncaught exception go to `crash`,
   * with a `DSN` or without. Call it before anything that can fail.
   */
  watch: (emitter: Pick<EventEmitter, 'on'>) => void
  /** An error nothing caught: one line with its name and code, the error to Sentry, then exit 1. */
  crash: (error: unknown) => Promise<void>
  /** A boot that failed: its line, the error to Sentry, then exit 1. */
  bootFailed: (error: unknown) => Promise<void>
}

const NOT_AN_ERROR = 'a value that is not an Error was thrown'

/**
 * One line, no stack and no cause: what a service that could not start says is its name and its message (a configuration error
 * names variables, and never a value).
 */
function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : NOT_AN_ERROR
}

/** What an error nothing caught says in the log: its name and its code. Where it came from is unknown, so its message may hold anything. */
function nameAndCode(error: unknown): string {
  if (!(error instanceof Error)) return NOT_AN_ERROR

  const { code } = error as NodeJS.ErrnoException

  return typeof code === 'string' ? `${error.name} (${code})` : error.name
}

/**
 * The service's one way out for an unexpected error: the log always, Sentry when `DSN` is set. An expected refusal (a 4xx)
 * never comes here (`createApp`, `guarded`).
 *
 * ⚠️ **Only the error goes to Sentry**: no tag, no extra, nothing of the request. `withholdText` takes every word out of the
 * event, whoever captured it (this service, koa-utils' Redis client, the SDK's own handlers), before qpanel-common's scrubber
 * reads it. Without a DSN the SDK is never initialised, and its capture and flush do nothing.
 *
 * ⚠️ **`watch` is what ends the process on an error nothing caught, and the SDK's own handlers print nothing.** Its rejection
 * handler is told `mode: 'none'` (by default it writes the stack to stderr) and its exception handler stays quiet because `watch`
 * listens too. Without `watch`, a `DSN` would leave a rejection swallowed: the SDK listens, so Node no longer ends the process.
 */
export function createReporter({ sentry, write, exit }: ReporterDeps): Reporter {
  const send = (line: string, error: unknown) => {
    write(line)
    sentry.captureException(error)
  }
  const report = (error: unknown) => {
    // The name and the code, never the message: where an unexpected error came from is unknown, and a driver's message can hold a key,
    // an address or a value that was being deleted.
    send(`[qpanel-authenticated-logout] ${nameAndCode(error)}`, error)
  }
  const stop = async (code: number) => {
    try {
      await sentry.flush(FLUSH_TIMEOUT_MS)
    } finally {
      exit(code)
    }
  }
  const crash = (error: unknown) => {
    send(`[qpanel-authenticated-logout] uncaught: ${nameAndCode(error)}`, error)

    return stop(1)
  }

  return {
    startSentry: (env) => {
      const options = buildSentryOptions({ dsn: env.DSN, environment: env.NODE_ENV }, sentry.httpIntegration)

      if (options === undefined) return

      const quietRejections = sentry.onUnhandledRejectionIntegration({ mode: 'none' })

      sentry.init({
        ...options,
        integrations: [...options.integrations, quietRejections],
        beforeSend: (event) => options.beforeSend(withholdText(event)),
        // No tracing: `SENTRY_TRACES_SAMPLE_RATE` alone would turn it on, and `withholdText` never reads a transaction.
        beforeSendTransaction: () => null
      })
    },
    report,
    stop,
    watch: (emitter) => {
      const onUncaught = (error: unknown) => {
        void crash(error)
      }

      emitter.on('unhandledRejection', onUncaught)
      emitter.on('uncaughtException', onUncaught)
    },
    crash,
    bootFailed: (error) => {
      send(`fatal: the service could not start. ${describe(error)}`, error)

      return stop(1)
    }
  }
}
