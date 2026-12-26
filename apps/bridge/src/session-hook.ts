// SessionStart와 SessionEnd를 Hub에 알리는 command hook. 이 두 이벤트의 HTTP hook은 없거나 세션이 끝날 때 잘릴 수 있다.
// 사용법: node session-hook.ts <SessionStart|SessionEnd> <Hub의 http 주소> <.run/업무 id 폴더>, 토큰은 HUB_HOOK_TOKEN, 창은 HUB_WINDOW_ID
// stdout은 Claude의 문맥에 들어가므로 아무것도 쓰지 않는다. 실패해도 세션을 막지 않도록 항상 0으로 끝난다.
import { type ClientRequest, request } from 'node:http'
import { join } from 'node:path'
import { bridgeLog, kindOf } from './log.ts'

/**
 * 프로세스가 시작한 때부터 끝날 때까지. Claude Code에 주는 기한(15초)보다 짧게 두어, 끊기기 전에 이유를 남긴다.
 * PC가 바쁘면 Node가 뜨는 데만 몇 초가 걸리므로 그 시간도 센다. 늦게 떴어도 한 번은 보내 본다.
 */
const LIMIT_MS = 4000
const MIN_MS = 500

const [event = '', url = '', dir] = process.argv.slice(2)
const token = process.env.HUB_HOOK_TOKEN ?? ''
const windowId = process.env.HUB_WINDOW_ID ?? ''
let sending: ClientRequest | undefined
let finished = false

/** problem은 종류만 적는다. 토큰과 주고받은 내용은 넣지 않는다. */
function finish(problem?: string): void {
  if (finished) return
  finished = true
  clearTimeout(limit)
  if (problem !== undefined) {
    if (dir) bridgeLog(join(dir, 'session-hook.log'))('session_hook_failed', { hook: EVENTS.includes(event) ? event : undefined, reason: problem })
    else process.stderr.write(`${problem}\n`)
  }
  // 열린 것을 닫으면 스스로 끝난다. Windows에서 process.exit를 부르면 닫히는 소켓 때문에 0이 아닌 코드로 끝날 수 있다.
  sending?.destroy()
  process.stdin.destroy()
}

const EVENTS = ['SessionStart', 'SessionEnd']
const limit = setTimeout(() => finish('timeout'), Math.max(MIN_MS, LIMIT_MS - performance.now()))
process.on('uncaughtException', (error) => finish(kindOf(error)))

function send(body: Buffer): void {
  sending = request(`${url}/hooks/${event}`, {
    method: 'POST', agent: false,
    headers: { 'content-type': 'application/json', 'content-length': body.length, authorization: `Bearer ${token}`, 'x-hub-window': windowId },
  }, (res) => {
    const { statusCode = 0 } = res
    finish(statusCode >= 200 && statusCode < 300 ? undefined : `status ${statusCode}`)
  })
  sending.on('error', (error) => finish(kindOf(error)))
  sending.end(body)
}

if (!EVENTS.includes(event) || !dir) finish('사용법: session-hook.ts <SessionStart|SessionEnd> <Hub 주소> <.run 폴더>')
else if (token === '') finish('HUB_HOOK_TOKEN이 없습니다')
else if (windowId === '') finish('HUB_WINDOW_ID가 없습니다')
else {
  const chunks: Buffer[] = []
  process.stdin.on('data', (chunk: Buffer) => chunks.push(chunk))
  process.stdin.on('end', () => {
    if (!finished) send(Buffer.concat(chunks))
  })
}
