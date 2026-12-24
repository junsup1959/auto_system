// SessionStart, SessionEnd용 command hook.
// 사용: node session-start-hook.mjs <이벤트> <Hub 주소> <기록 파일>
// SessionStart의 stdout은 Claude의 문맥에 들어가므로 아무것도 출력하지 않는다. 실패해도 항상 0으로 끝난다.
import { createLogger, truncate } from './lib.mjs'

const [event, hubUrl, logFile] = process.argv.slice(2)
const token = process.env.HUB_HOOK_TOKEN

function finish(error) {
  try {
    if (error && logFile) createLogger(logFile, [token])({ event, error: truncate(error) })
  } catch {}
  process.exit(0)
}
setTimeout(() => finish('시간 초과'), 3000)

try {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  const headers = { 'content-type': 'application/json', 'x-phase0-via': 'command' }
  if (token !== undefined) headers.authorization = `Bearer ${token}`
  const res = await fetch(`${hubUrl}/hooks/${event}`, {
    method: 'POST', headers, body: Buffer.concat(chunks), signal: AbortSignal.timeout(2000),
  })
  finish(res.ok ? undefined : `Hub 응답 ${res.status}`)
} catch (e) {
  finish(e.cause?.code ?? e.message)
}
