#!/usr/bin/env node
import { HelpRequested, helpText, parseArgs } from './args'
import { runCapture } from './session'

const COMMAND_HELP = `Commands:
  battleship capture <url> [options]         Record a browser session
  battleship query <capture> <command>       Read bounded capture slices
  battleship replay <capture> <hop-id>       Build or execute an HTTP replay
  battleship authz <capture> <command>       IDOR/BOLA authorization differential
  battleship process <input-dir> [out-dir]   Normalize JSON data to CSV
  battleship feed <target-dir> [out-file]    Generate OpenCode / Agent AGENTS.md context

`

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const command = argv[0]
  if (command === 'query') {
    const { queryMain } = await import('./query-command')
    await queryMain(argv.slice(1))
    return
  }
  if (command === 'replay') {
    const { replayMain } = await import('./replay-command')
    await replayMain(argv.slice(1))
    return
  }
  if (command === 'authz') {
    const { authzMain } = await import('./authz-command')
    await authzMain(argv.slice(1))
    return
  }
  if (command === 'process') {
    const { processMain } = await import('./process-command')
    await processMain(argv.slice(1))
    return
  }
  if (command === 'feed') {
    const { feedMain } = await import('./feed-command')
    await feedMain(argv.slice(1))
    return
  }
  const captureArgs = command === 'capture' ? argv.slice(1) : argv
  let options
  try {
    options = parseArgs(captureArgs)
  } catch (error) {
    if (error instanceof HelpRequested) {
      process.stdout.write(`${COMMAND_HELP}${error.message}`)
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
      `Agent guide: ${store.path('agent/README.md')}`,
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

if (import.meta.main) {
  try { await main() }
  catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
