import { existsSync, type PathLike, readFileSync } from 'node:fs'
import { dirname, join, parse } from 'node:path'
import { parseEnv } from 'node:util'

/** The nearest `name` in `from` or any directory above it, the way direnv finds the nearest `.envrc`. */
export function findUp(name: string, from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, name)
    if (existsSync(candidate)) return candidate
    if (dir === parse(dir).root) return undefined
  }
}

/**
 * Loads one dotenv file into `env` the way the workspace layer does (`envrc`): a value that is already set and not empty
 * wins, and an empty value in the file never shadows anything. Returns the NAMES it set, never a value, so a caller can
 * report what it did without printing a secret. A missing file is not an error: systemd and CI set the variables directly
 * and have no file at all.
 */
export function loadEnvFile(path: PathLike, env: NodeJS.ProcessEnv): string[] {
  let content: string
  try {
    content = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }

  const applied: string[] = []
  for (const [name, value] of Object.entries(parseEnv(content))) {
    if (value === '' || (env[name] ?? '') !== '') continue
    env[name] = value
    applied.push(name)
  }
  return applied
}

/**
 * Fills in what the shell did not export (direnv, systemd and CI do): the workspace's shared file (`.env.shared`: Redis,
 * `KEYGRIP_KEK`), then this repo's own `.env`, each found by walking up from `from`, in the order the tests use. Neither
 * overrides an exported value. Returns the names it set and never a value.
 */
export function loadEnvFiles(from: string, env: NodeJS.ProcessEnv): string[] {
  const applied: string[] = []
  for (const name of ['.env.shared', '.env']) {
    const file = findUp(name, from)
    if (file !== undefined) applied.push(...loadEnvFile(file, env))
  }
  return applied
}
