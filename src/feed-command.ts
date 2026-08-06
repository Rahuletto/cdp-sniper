import { readFileSync, writeFileSync, existsSync, readdirSync } from 'fs'
import { join, relative } from 'path'

export async function feedMain(args: string[]): Promise<void> {
  const targetDir = args[0] || '.'
  const outputFile = args[1] || './AGENTS.md'

  console.log(`[battleship feed] Packaging agent context for target directory: ${targetDir}`)

  const detectedFiles = scanFiles(targetDir)
  const jsonSchemas: string[] = []

  for (const file of detectedFiles.slice(0, 20)) { // Bound inspection
    if (file.endsWith('.json')) {
      try {
        const content = JSON.parse(readFileSync(file, 'utf-8'))
        const sample = Array.isArray(content) ? content[0] : content
        if (sample && typeof sample === 'object') {
          const keys = Object.keys(sample).slice(0, 10).join(', ')
          const relPath = relative(targetDir, file)
          jsonSchemas.push(`- \`${relPath}\`: Keys [ ${keys} ]`)
        }
      } catch (e) {
        // Skip unparseable JSON
      }
    }
  }

  const contextContent = `# Battleship Agent Context

> Auto-generated context index for AI agents (OpenCode / Cursor / Antigravity).

## Workspace Overview
Target Directory: \`${targetDir}\`

## Available Tools & CLI Interfaces
- \`bun run src/cli.ts capture <url>\` — Record browser traffic and API endpoints.
- \`bun run src/cli.ts query <capture> <command>\` — Bounded inspection of recorded traffic.
- \`bun run src/cli.ts replay <capture> <hop-id>\` — Replay HTTP endpoints deterministically.
- \`bun run src/cli.ts process <input-dir> <output-dir>\` — Normalize JSON datasets to CSV/JSON schemas.
- \`bun run src/cli.ts feed <target-dir>\` — Regenerate this agent context.

## Auto-Discovered Schemas & Datasets
${jsonSchemas.length > 0 ? jsonSchemas.join('\n') : '*No structured JSON datasets detected in root target.*'}

## Usage in Agent Tools
When referencing outputs from \`battleship process\` or \`battleship capture\`, pass the generated CSV/JSON paths directly to your subagents or tool calls.
`

  writeFileSync(outputFile, contextContent, 'utf-8')
  console.log(`[battleship feed] Generated agent context file: ${outputFile}`)
}

function scanFiles(dir: string): string[] {
  let results: string[] = []
  if (!existsSync(dir)) return results
  const list = readdirSync(dir, { withFileTypes: true })
  for (const file of list) {
    const filePath = join(dir, file.name)
    if (file.isDirectory() && file.name !== 'node_modules' && file.name !== '.git') {
      results = results.concat(scanFiles(filePath))
    } else if (file.isFile()) {
      results.push(filePath)
    }
  }
  return results
}
