import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { join, dirname } from 'path'

export interface ProcessOptions {
  inputDir: string
  outputDir: string
}

export async function processMain(args: string[]): Promise<void> {
  const inputDir = args[0]
  const outputDir = args[1] || './processed'

  if (!inputDir) {
    console.error('Usage: battleship process <input-dir> [output-dir]')
    process.exit(1)
  }

  if (!existsSync(inputDir)) {
    console.error(`Input directory does not exist: ${inputDir}`)
    process.exit(1)
  }

  if (!existsSync(outputDir)) {
    mkdirSync(outputDir, { recursive: true })
  }

  console.log(`[battleship process] Processing captures from: ${inputDir}`)
  
  // Find all JSON files in input directory
  const files = getJsonFiles(inputDir)
  let processedCount = 0

  for (const file of files) {
    try {
      const content = JSON.parse(readFileSync(file, 'utf-8'))
      if (Array.isArray(content) && content.length > 0 && typeof content[0] === 'object') {
        const csvPath = join(outputDir, file.replace(inputDir, '').replace(/\.json$/, '.csv'))
        const csvContent = jsonToCsv(content)
        mkdirSync(dirname(csvPath), { recursive: true })
        writeFileSync(csvPath, csvContent, 'utf-8')
        processedCount++
      }
    } catch (e) {
      // Skip invalid or non-array JSONs
    }
  }

  console.log(`[battleship process] Successfully converted ${processedCount} JSON arrays to CSV in ${outputDir}`)
}

function getJsonFiles(dir: string): string[] {
  let results: string[] = []
  const list = readdirSync(dir, { withFileTypes: true })
  for (const file of list) {
    const filePath = join(dir, file.name)
    if (file.isDirectory()) {
      results = results.concat(getJsonFiles(filePath))
    } else if (file.name.endsWith('.json')) {
      results.push(filePath)
    }
  }
  return results
}

function jsonToCsv(items: Record<string, any>[]): string {
  if (items.length === 0) return ''
  const headers = Array.from(new Set(items.flatMap(item => Object.keys(item))))
  const csvRows = [headers.join(',')]

  for (const item of items) {
    const row = headers.map(header => {
      const val = item[header]
      if (val === null || val === undefined) return ''
      if (typeof val === 'object') return `"${JSON.stringify(val).replace(/"/g, '""')}"`
      return `"${String(val).replace(/"/g, '""')}"`
    })
    csvRows.push(row.join(','))
  }

  return csvRows.join('\n')
}
