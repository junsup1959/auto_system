// Hub의 시작점: node apps/hub/src/main.ts <운영 폴더>
// 표준 출력에서 '{'로 시작하는 줄은 기록(JSON)이고 나머지는 사람에게 보이는 안내다.
import { resolve } from 'node:path'
import { Refused } from './errors.ts'
import { type RunningHub, startHub } from './hub.ts'
import { protectFolder } from './session/protect.ts'

/** 닫는 시간의 상한. 갱신을 멈춘 lease(15초 중 10초 이상 남음)가 끝나 새 Hub가 뜨기 전에 끝낸다. */
const CLOSE_LIMIT_MS = 10_000

// 출력을 받던 창이나 프로그램이 먼저 사라져도 Hub는 계속 돈다. 듣지 않으면 EPIPE로 꺼져 lease도 내려놓지 못한다.
for (const out of [process.stdout, process.stderr]) out.on('error', () => {})

/** 이유를 다 쓴 뒤에 끝낸다. 바로 끝내면 잘릴 수 있다. */
function exit(code: number, message: string): void {
  const out = code === 0 ? process.stdout : process.stderr
  out.write(`${message}\n`, () => process.exit(code))
}

async function main(root: string): Promise<void> {
  const cancel = new AbortController()
  let hub: RunningHub | undefined
  let ending: { code: number; message: string } | undefined

  function end(code: number, message: string): void {
    if (ending) return
    ending = { code, message }
    cancel.abort()
    // 아직 뜨는 중이면 startHub가 취소를 알아채고 정리한다. 이미 떴으면 아래에서 닫는다.
    if (hub) void close(hub, code, message)
  }
  async function close(hub: RunningHub, code: number, message: string): Promise<void> {
    setTimeout(() => exit(1, `${message}\nHub를 ${CLOSE_LIMIT_MS / 1000}초 안에 닫지 못해 그대로 끝냅니다. 다시 띄우면 이어서 합니다`), CLOSE_LIMIT_MS)
    try {
      await hub.close()
    } catch (error) {
      return exit(1, `${message}\nHub를 닫는 중에 실패했습니다. 다시 띄우면 이어서 합니다: ${(error as Error).message}`)
    }
    exit(code, message)
  }

  // SIGHUP은 창을 닫을 때, SIGBREAK는 Ctrl+Break다.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
    process.on(signal, () => end(0, 'Hub를 껐습니다'))
  }
  try {
    hub = await startHub({
      root,
      signal: cancel.signal,
      log: process.stdout,
      protect: protectFolder,
      onWaiting: () => void process.stdout.write('다른 Hub가 이 운영 폴더를 쓰고 있어 끝날 때까지 기다립니다\n'),
      onLost: (error) => end(1, `Hub를 끝냅니다. ${(error as Error).message}`),
    })
  } catch (error) {
    // 신호 때문에 그만둔 것만 정상이다. 그 직전에 다른 이유로 실패했을 수 있다.
    if (ending && error instanceof Error && error.name === 'AbortError') return exit(ending.code, ending.message)
    // 사용자가 고칠 수 있는 것은 이유만, 나머지는 위치까지 보여 준다.
    const reason = error instanceof Refused ? error.message : error instanceof Error ? error.stack : String(error)
    return exit(1, `Hub를 시작할 수 없습니다: ${reason}`)
  }
  if (ending) return close(hub, ending.code, ending.message)
  process.stdout.write(`Hub가 준비됐습니다: http://127.0.0.1:${hub.port}\n`)
}

const [root, ...rest] = process.argv.slice(2)
if (!root || rest.length > 0) {
  exit(1, '사용법: node apps/hub/src/main.ts <운영 폴더>\n경로에 공백이 있으면 큰따옴표로 감싸세요.')
} else {
  void main(resolve(root))
}
