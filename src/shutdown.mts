/** How long the service gets to stop before it gives up and exits non-zero: Apollo drains the connections, then Redis closes. */
export const SHUTDOWN_TIMEOUT_MS = 10_000

export interface ShutdownOptions {
  /** Stops the HTTP server: in-flight requests finish, the port is released. */
  close: () => Promise<void>
  /** Closes the Redis client. */
  disconnect: () => Promise<void>
  /** Receives whatever went wrong: a failure, or the deadline. */
  onError: (error: unknown) => void
  timeoutMs?: number
}

/** `close`, then `disconnect` even when `close` failed: a stuck server must not leave a Redis connection behind. */
async function drain({ close, disconnect }: Pick<ShutdownOptions, 'close' | 'disconnect'>): Promise<void> {
  try {
    await close()
  } finally {
    await disconnect()
  }
}

/**
 * The graceful shutdown, answering the exit code: `0` when the server and the Redis client both closed within `timeoutMs`, `1`
 * for a failure of either and for the deadline. It never throws and never exits: the process wiring calls `process.exit` with
 * the answer, which is what lets a test drive every outcome.
 */
export async function shutdown({
  close,
  disconnect,
  onError,
  timeoutMs = SHUTDOWN_TIMEOUT_MS
}: ShutdownOptions): Promise<number> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Shutdown timed out'))
    }, timeoutMs)
  })

  try {
    await Promise.race([drain({ close, disconnect }), deadline])

    return 0
  } catch (error) {
    onError(error)

    return 1
  } finally {
    clearTimeout(timer)
  }
}
