// bridge의 기록. stdout은 MCP 전용이라 토큰 파일 옆의 파일에 쓴다. 토큰과 메시지의 내용은 부르는 쪽이 넣지 않는다.
import { appendFileSync, renameSync, statSync } from 'node:fs'

export type Log = (event: string, extra?: Record<string, unknown>) => void

/** 파일 하나의 한도. 넘으면 .1로 옮기고 새로 쓰므로 둘을 합쳐 두 배까지다. (자체 결정) */
const MAX_BYTES = 512 * 1024

export function bridgeLog(file: string, maxBytes = MAX_BYTES): Log {
  return (event, extra) => {
    const line = `${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, event, ...extra })}\n`
    try {
      const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0
      if (size > 0 && size + Buffer.byteLength(line) > maxBytes) renameSync(file, `${file}.1`)
      appendFileSync(file, line)
    } catch {
      // 기록하지 못해도 세션은 이어져야 한다. Claude Code는 stderr를 MCP 로그에 남긴다.
      process.stderr.write(line)
    }
  }
}

/** 오류의 메시지에는 주고받은 글이 들어갈 수 있어 종류만 남긴다. */
export function kindOf(error: unknown): string {
  if (!(error instanceof Error)) return typeof error
  return (error as NodeJS.ErrnoException).code ?? error.name
}
