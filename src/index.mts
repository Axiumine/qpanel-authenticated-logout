// The one entry point: `yarn start` and `yarn dev` run this file, which Node executes as it is (type stripping). Everything it
// decides lives in the modules it calls, which are tested; what is left here is the wiring to the process (env files, Infisical,
// the Redis client of koa-utils, the Sentry SDK, signals and exit codes), and coverage-exempt.txt and stryker.config.mjs name
// it for that reason.
import * as Sentry from '@sentry/node'

import { readConfig } from './config.mts'
import { loadEnvFiles } from './env.mts'
import { loadFromInfisical } from './infisical.mts'
import { createReporter } from './report.mts'
import { startService } from './service.mts'
import { shutdown } from './shutdown.mts'

const reporter = createReporter({
  sentry: Sentry,
  write: (line) => {
    console.error(line)
  },
  exit: (code) => process.exit(code)
})

// Before anything that can fail: what nothing catches ends the process the same way, with Sentry on or off.
reporter.watch(process)

// The shell did not export everything (no direnv, no systemd unit): fill in from the env files, before anything reads the
// variables. koa-utils builds its Redis client when its module loads, which is why that module is imported only below.
loadEnvFiles(process.cwd(), process.env)
// Then Infisical, when its settings are there: it fills what is still unset. A load that fails ends the process here.
await loadFromInfisical(process.env, fetch, (line) => {
  console.info(line)
}).catch(reporter.bootFailed)
// Right after both, where `DSN` may come from, and before anything that can fail on its own.
reporter.startSentry(process.env)

try {
  const config = readConfig(process.env)
  const { redisClient, RedisConnect, RedisDisconnect } = await import('@axiumine/koa-utils/dataSources/Redis')

  await RedisConnect()

  const service = await startService({ config, store: redisClient, onError: reporter.report }).catch(async (error: unknown) => {
    await RedisDisconnect().catch(reporter.report)

    throw error
  })

  console.info(`Serving http://${service.host}:${String(service.port)}/logout for ${process.env.NODE_ENV ?? 'unknown'}.`)

  let stopping = false
  const stop = (signal: string) => {
    if (stopping) return
    stopping = true
    console.info(`${signal} received, shutting down.`)
    void shutdown({ close: () => service.close(), disconnect: RedisDisconnect, onError: reporter.report }).then(reporter.stop)
  }

  process.on('SIGTERM', () => {
    stop('SIGTERM')
  })
  process.on('SIGINT', () => {
    stop('SIGINT')
  })
} catch (error) {
  await reporter.bootFailed(error)
}
