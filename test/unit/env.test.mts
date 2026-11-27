import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { findUp, loadEnvFile, loadEnvFiles } from '../../src/env.mts'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'qpanel-logout-env-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** A file name no directory above the temp folder can hold. */
const NOBODY = `.nobody-has-this-${String(process.pid)}`

describe('findUp', () => {
  it('finds a file in the directory it starts from', () => {
    writeFileSync(join(root, 'a.txt'), '')

    expect(findUp('a.txt', root)).toBe(join(root, 'a.txt'))
  })

  it('finds the nearest file above the directory, and the nearest of two', () => {
    const inner = join(root, 'one', 'two')

    mkdirSync(inner, { recursive: true })
    writeFileSync(join(root, 'a.txt'), '')
    writeFileSync(join(root, 'one', 'a.txt'), '')

    expect(findUp('a.txt', inner)).toBe(join(root, 'one', 'a.txt'))
  })

  it('answers undefined when no directory up to the root has it', () => {
    expect(findUp(NOBODY, root)).toBeUndefined()
    expect(findUp(NOBODY, parse(root).root)).toBeUndefined()
  })
})

describe('loadEnvFile', () => {
  it('sets what is not set and answers the names, never the values', () => {
    const file = join(root, 'env')
    const env: NodeJS.ProcessEnv = {}

    writeFileSync(file, 'QL_ONE=first\nQL_TWO="second value"\n')

    expect(loadEnvFile(file, env)).toEqual(['QL_ONE', 'QL_TWO'])
    expect(env).toEqual({ QL_ONE: 'first', QL_TWO: 'second value' })
  })

  it('never overrides a value that is already set, and fills one that is set but empty', () => {
    const file = join(root, 'env')
    const env: NodeJS.ProcessEnv = { QL_SET: 'exported', QL_EMPTY: '' }

    writeFileSync(file, 'QL_SET=from-file\nQL_EMPTY=from-file\n')

    expect(loadEnvFile(file, env)).toEqual(['QL_EMPTY'])
    expect(env).toEqual({ QL_SET: 'exported', QL_EMPTY: 'from-file' })
  })

  it('ignores an empty value in the file', () => {
    const file = join(root, 'env')
    const env: NodeJS.ProcessEnv = {}

    writeFileSync(file, 'QL_BLANK=\nQL_FULL=x\n')

    expect(loadEnvFile(file, env)).toEqual(['QL_FULL'])
    expect(Object.keys(env)).toEqual(['QL_FULL'])
  })

  it('reads a file given as a URL', () => {
    const file = join(root, 'env')
    const env: NodeJS.ProcessEnv = {}

    writeFileSync(file, 'QL_URL=x\n')

    expect(loadEnvFile(pathToFileURL(file), env)).toEqual(['QL_URL'])
  })

  it('treats a missing file as no file at all', () => {
    const env: NodeJS.ProcessEnv = {}

    expect(loadEnvFile(join(root, 'absent'), env)).toEqual([])
    expect(env).toEqual({})
  })

  it('does not hide any other read error', () => {
    mkdirSync(join(root, 'a-directory'))

    expect(() => loadEnvFile(join(root, 'a-directory'), {})).toThrow(/EISDIR/)
  })
})

describe('loadEnvFiles', () => {
  it('loads the shared file above and the repo file beside, the shared one first', () => {
    const repo = join(root, 'repo')
    const env: NodeJS.ProcessEnv = {}

    mkdirSync(repo)
    writeFileSync(join(root, '.env.shared'), 'QL_SHARED=shared\nQL_BOTH=from-shared\n')
    writeFileSync(join(repo, '.env'), 'QL_REPO=repo\nQL_BOTH=from-repo\n')

    expect(loadEnvFiles(repo, env).sort()).toEqual(['QL_BOTH', 'QL_REPO', 'QL_SHARED'])
    expect(env).toEqual({ QL_SHARED: 'shared', QL_BOTH: 'from-shared', QL_REPO: 'repo' })
  })

  it('loads whichever of the two exists, and nothing when neither does', () => {
    const only = join(root, 'only')
    const none = join(root, 'none')

    mkdirSync(only)
    mkdirSync(none)
    writeFileSync(join(only, '.env'), 'QL_ONLY=x\n')

    // The temp folder sits outside this repo, so no file above it is picked up unless the test wrote it.
    expect(loadEnvFiles(only, {})).toEqual(['QL_ONLY'])
    expect(loadEnvFiles(none, {})).toEqual([])
  })
})
