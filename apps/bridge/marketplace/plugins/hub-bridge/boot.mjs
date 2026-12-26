// 세션을 연 릴리스의 bridge를 실행한다. 플러그인이 다른 곳에 복사돼도 되도록 다른 파일을 상대 경로로 부르지 않는다.
// stdout은 MCP 전용이라 이유는 stderr에 쓴다.
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

const entry = process.env.HUB_BRIDGE_ENTRY ?? ''
if (isAbsolute(entry)) {
  await import(pathToFileURL(entry).href)
} else {
  // process.exit는 이유를 다 쓰기 전에 끝낼 수 있다.
  console.error('업무 세션이 아닙니다. scripts/start-work.ps1로 연 세션에서만 동작합니다')
  process.exitCode = 1
}
