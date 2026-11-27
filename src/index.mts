// The one entry point: `yarn start` and `yarn dev` run this file, which Node executes as it is (type stripping). Everything it
// decides lives in the modules it calls, which are tested; what is left here is the wiring to the process (env files, the Redis
// client of koa-utils, signals and exit codes), and coverage-exempt.txt and stryker.config.mjs name it for that reason.
import { readConfig } from './config.mts'
import { loadEnvFiles } from './env.mts'
import { startService } from './service.mts'
import { shutdown } from './shutdown.mts'

/** One line, no stack and no cause: what an error says is its name and its message, and nothing of what it was holding. */
function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : 'a value that is not an Error was thrown'
}

function onError(error: unknown): void {
  console.error(`[qpanel-authenticated-logout] ${describe(error)}`)
}

process.on('unhandledRejection', (reason) => {
  onError(reason)
  process.exit(1)
})
process.on('uncaughtException', (error) => {
  onError(error)
  process.exit(1)
})

// The shell did not export everything (no direnv, no systemd unit): fill in from the env files, before anything reads the
// variables. koa-utils builds its Redis client when its module loads, which is why that module is imported only below.
loadEnvFiles(process.cwd(), process.env)

try {
  const config = readConfig(process.env)
  const { redisClient, RedisConnect, RedisDisconnect } = await import('@axiumine/koa-utils/dataSources/Redis')

  await RedisConnect()

  const service = await startService({ config, store: redisClient, onError }).catch(async (error: unknown) => {
    await RedisDisconnect().catch(onError)

    throw error
  })

  console.info(`Serving http://*:${String(service.port)}/logout for ${process.env.NODE_ENV ?? 'unknown'}.`)

  let stopping = false
  const stop = (signal: string) => {
    if (stopping) return
    stopping = true
    console.info(`${signal} received, shutting down.`)
    void shutdown({ close: () => service.close(), disconnect: RedisDisconnect, onError }).then((code) => process.exit(code))
  }

  process.on('SIGTERM', () => {
    stop('SIGTERM')
  })
  process.on('SIGINT', () => {
    stop('SIGINT')
  })
} catch (error) {
  console.error(`fatal: the service could not start. ${describe(error)}`)
  process.exit(1)
}
