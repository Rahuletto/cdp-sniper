#!/usr/bin/env node
import { queryMain } from './query-command'

if (import.meta.main) {
  try { await queryMain() }
  catch (error) {
    process.stderr.write(`Query failed: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
