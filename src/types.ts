export interface CliOptions {
  url: string
  app?: string
  appPath?: string
  cdp?: string
  out: string
  durationMs: number
  interactive: boolean
  userDataDir?: string
  headless: boolean
  trace: boolean
  snapshots: boolean
  fetchSourceMaps: boolean
  launch: boolean
}

export interface CaptureWarning {
  at: string
  scope: string
  message: string
  detail?: unknown
}

export interface CaptureCounts {
  targets: number
  requests: number
  bodies: number
  scripts: number
  stylesheets: number
  websocketFrames: number
  warnings: number
}
