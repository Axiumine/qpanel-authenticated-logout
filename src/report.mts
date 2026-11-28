import type * as Sentry from '@sentry/node'
import { buildSentryOptions } from '@thedoctorweb_agency/qpanel-common/observability/sentry'

/** How long a process about to exit waits for the Sentry events it still holds. */
export const FLUSH_TIMEOUT_MS = 2000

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
  /** An error nothing caught: reported, then exit 1. */
  crash: (error: unknown) => Promise<void>
  /** A boot that failed: its line, the error to Sentry, then exit 1. */
  bootFailed: (error: unknown) => Promise<void>
}

/** One line, no stack and no cause: what an error says is its name and its message, and nothing of what it was holding. */
function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : 'a value that is not an Error was thrown'
}

/**
 * The service's one way out for an unexpected error: the log always, Sentry when `DSN` is set. An expected refusal (a 4xx)
 * never comes here (`createApp`, `guarded`).
 *
 * ⚠️ **Only the error goes to Sentry**: no tag, no extra, nothing of the request. What its message may carry is scrubbed by
 * qpanel-common's `beforeSend`, which `buildSentryOptions` wires. Without a DSN the SDK is never initialised, and its capture
 * and flush do nothing.
 *
 * ⚠️ **The SDK's own `unhandledRejection` handler is told to print nothing** (`mode: 'none'`): by default it writes the stack of
 * the rejection to stderr, which this service's log never holds.
 */
export function createReporter({ sentry, write, exit }: ReporterDeps): Reporter {
  const send = (line: string, error: unknown) => {
    write(line)
    sentry.captureException(error)
  }
  const report = (error: unknown) => {
    send(`[qpanel-authenticated-logout] ${describe(error)}`, error)
  }
  const stop = async (code: number) => {
    try {
      await sentry.flush(FLUSH_TIMEOUT_MS)
    } finally {
      exit(code)
    }
  }

  return {
    startSentry: (env) => {
      const options = buildSentryOptions({ dsn: env.DSN, environment: env.NODE_ENV }, sentry.httpIntegration)

      if (options === undefined) return

      const quietRejections = sentry.onUnhandledRejectionIntegration({ mode: 'none' })

      sentry.init({ ...options, integrations: [...options.integrations, quietRejections] })
    },
    report,
    stop,
    crash: (error) => {
      report(error)

      return stop(1)
    },
    bootFailed: (error) => {
      send(`fatal: the service could not start. ${describe(error)}`, error)

      return stop(1)
    }
  }
}
