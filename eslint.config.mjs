import js from '@eslint/js'
import { defineConfig } from 'eslint/config'
import eslintConfigPrettier from 'eslint-config-prettier'
import simpleImportSort from 'eslint-plugin-simple-import-sort'
import globals from 'globals'
import tseslint from 'typescript-eslint'

export default defineConfig(
  // Tool output, not sources. `.stryker-tmp` is the sandbox Stryker copies the repo into and only removes on a
  // clean exit, so an interrupted run leaves a second copy of every file behind; `.qodana` is its SARIF and
  // report. The vendored semgrep rules are YAML, so nothing here reads them anyway.
  { ignores: ['coverage/**', 'reports/**', '.stryker-tmp/**', '.qodana/**', 'node_modules/**'] },

  // Every .mts file: the sources, the migrations, the tests and the vitest configs, type-checked with the one
  // tsconfig.json. Prettier alone owns formatting (eslint-config-prettier is last in this file).
  {
    files: ['**/*.mts', 'test/property/**/*.ts'],
    extends: [js.configs.recommended, tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      globals: globals.node,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname }
    },
    plugins: { 'simple-import-sort': simpleImportSort },
    rules: {
      'simple-import-sort/imports': 'error',
      'simple-import-sort/exports': 'error',
      // `String(count)` and friends are spelled out in messages; a template literal may hold a number.
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }]
    }
  },

  // The root-level and scripts/ JavaScript: this file, stryker.config.mjs and coverage-audit.mjs. A flat-config
  // `*.mjs` pattern matches the config's own directory only, so no leftover sandbox or report is reachable.
  {
    files: ['*.mjs', 'scripts/**/*.mjs'],
    extends: [js.configs.recommended],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: globals.node },
    plugins: { 'simple-import-sort': simpleImportSort },
    rules: { 'simple-import-sort/imports': 'error', 'simple-import-sort/exports': 'error' }
  },

  eslintConfigPrettier
)
