import type CDP from 'chrome-remote-interface'

export type CdpClient = CDP.Client

export async function sendRaw<T = Record<string, unknown>>(
  client: CdpClient,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
): Promise<T> {
  return client.send(method as never, params as never, sessionId) as Promise<T>
}
