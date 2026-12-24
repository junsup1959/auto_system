import { DEFAULT_PORT, DEFAULT_RUN_DIR, readToken, tokenPath } from './lib.mjs'

const port = process.env.PHASE0_PORT ?? DEFAULT_PORT
const runDir = process.env.PHASE0_RUN_DIR ?? DEFAULT_RUN_DIR

const USAGE = `사용법: node ctl.mjs <명령>
  status                         연결 상태, 협상된 MCP 개정판, 최근 메시지
  send [--meta 키=값]... <글>    채널 메시지 보내기
  permissions [--all]            대기 중인 승인 요청 (--all: 처리한 것도)
  allow <id> | deny <id>         원격 승인 / 거절
  block on | off                 PreToolUse에서 모든 도구 차단 / 해제
  drop [초]                      bridge 연결을 끊고 그동안 재연결 거부 (기본 15)
  tail [개수] [-f]               최근 이벤트 (기본 20, -f: 계속 보기)`

class Failure extends Error {}

async function api(method, path, body) {
  let token
  try {
    token = readToken(tokenPath(runDir, 'control'))
  } catch {
    throw new Failure('제어 토큰이 없습니다. 먼저 node hub.mjs 를 실행하세요.')
  }
  let res
  try {
    res = await fetch(`http://127.0.0.1:${port}/control/${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
  } catch {
    throw new Failure(`Hub에 연결할 수 없습니다 (127.0.0.1:${port}).`)
  }
  const data = await res.json()
  if (!res.ok) throw new Failure(`실패 (${res.status}): ${data.error}`)
  return data
}

const show = data => console.log(JSON.stringify(data, null, 2))
const usage = () => {
  throw new Failure(USAGE)
}

async function main([cmd, ...args]) {
  switch (cmd) {
    case 'status':
      return show(await api('GET', 'status'))
    case 'send': {
      const meta = {}
      const words = []
      for (let i = 0; i < args.length; i++) {
        if (args[i] !== '--meta') {
          words.push(args[i])
          continue
        }
        const m = /^([^=]+)=(.*)$/s.exec(args[++i] ?? '')
        if (!m) usage()
        meta[m[1]] = m[2]
      }
      if (!words.length) usage()
      return show(await api('POST', 'send', { text: words.join(' '), meta }))
    }
    case 'permissions':
      return show(await api('GET', args.includes('--all') ? 'permissions?all=1' : 'permissions'))
    case 'allow':
    case 'deny':
      if (args.length !== 1) usage()
      return show(await api('POST', 'verdict', { request_id: args[0].toLowerCase(), behavior: cmd }))
    case 'block':
      if (args[0] !== 'on' && args[0] !== 'off') usage()
      return show(await api('POST', 'block', { on: args[0] === 'on' }))
    case 'drop':
      return show(await api('POST', 'drop', { seconds: Number(args[0] ?? 15) }))
    case 'tail': {
      const count = Number(args.find(a => /^\d+$/.test(a)) ?? 20)
      let since = 0
      let events = await api('GET', `events?last=${count}`)
      for (;;) {
        for (const e of events) {
          console.log(JSON.stringify(e))
          since = e.seq
        }
        if (!args.includes('-f')) return
        await new Promise(r => setTimeout(r, 1000))
        events = await api('GET', `events?since=${since}`)
      }
    }
    default:
      usage()
  }
}

try {
  await main(process.argv.slice(2))
} catch (e) {
  if (!(e instanceof Failure)) throw e
  console.error(e.message)
  process.exitCode = 1
}
