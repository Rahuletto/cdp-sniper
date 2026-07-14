#!/usr/bin/env bun
import { HelpRequested, helpText, parseArgs } from './args'
import { runCapture } from './session'

async function main(): Promise<void> {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    if (error instanceof HelpRequested) {
      process.stdout.write(error.message)
      return
    }
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n\n${helpText()}`)
    process.exitCode = 2
    return
  }

  try {
    const store = await runCapture(options)
    const counts = store.counts
    process.stdout.write([
      '',
      `Capture: ${store.root}`,
      `Targets: ${counts.targets}`,
      `Requests: ${counts.requests}`,
      `Bodies: ${counts.bodies}`,
      `Scripts: ${counts.scripts}`,
      `Stylesheets: ${counts.stylesheets}`,
      `WebSocket frames: ${counts.websocketFrames}`,
      `Warnings: ${counts.warnings}`,
      '',
    ].join('\n'))
  } catch (error) {
    process.stderr.write(`Capture failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}

await main()
