import { findUp, loadEnvFile, loadEnvFiles } from '../../src/env.mts'
import { borrowedEnvFile } from './borrowedEnv.mts'

let loaded = false

/**
 * Loads the two env files the way the service does and the workspace does, and never overrides anything already exported: the
 * workspace's shared file (Redis, `KEYGRIP_KEK`; direnv exports it in a shell) and this repo's own. Found by walking up from the
 * working directory, so it works from the repo root and from Stryker's sandbox below it. In CI there is no file and the job
 * exports the variables instead. Values are never printed.
 */
export function loadTestEnv(): void {
  if (loaded) return
  loaded = true
  const borrowed = borrowedEnvFile(process.cwd())
  if (borrowed !== undefined) {
    // The shared file first, as `loadEnvFiles` orders them: what is exported wins, then the earlier file.
    const shared = findUp('.env.shared', process.cwd())
    if (shared !== undefined) loadEnvFile(shared, process.env)
    loadEnvFile(borrowed, process.env)
  }
  loadEnvFiles(process.cwd(), process.env)
}

/** The value of a variable the integration tests cannot run without. Names the variable, never its value. */
export function requireEnv(name: string): string {
  loadTestEnv()
  const value = process.env[name]
  if (value === undefined || value === '') {
    throw new Error(
      `${name} is not set: the integration tests need the qpanel_dev Redis user and KEYGRIP_KEK (see env.example).`
    )
  }
  return value
}
