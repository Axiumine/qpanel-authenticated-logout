// A process wired as src/index.mts is, which then fails the way its argument says. `test/unit/report.test.mts` runs it, with a
// `DSN` and without, to see what Node, the service and the Sentry SDK do together.
import * as Sentry from '@sentry/node'

import { createReporter } from '../../src/report.mts'

const reporter = createReporter({
  sentry: Sentry,
  write: (line) => {
    console.error(line)
  },
  exit: (code) => process.exit(code)
})

reporter.watch(process)
reporter.startSentry(process.env)

// What keeps the process up, as the server does: an error nobody acts on leaves it running until the test gives up.
setInterval(() => undefined, 1000)

const failure = Object.assign(new TypeError('the password Tr0ub4dor stays out of the log and of the event'), {
  code: 'ERR_MADE_UP'
})

if (process.argv[2] === 'rejection') void Promise.reject(failure)
else
  setImmediate(() => {
    throw failure
  })
