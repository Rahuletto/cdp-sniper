#!/usr/bin/env node
import { replayMain } from './replay-command'

if (import.meta.main) {
  try { await replayMain() }
  catch (error) {
    process.stderr.write(`Replay failed: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
