// 실제 claude 대신 띄우는 프로그램. 받은 인자, 폴더, 환경 변수를 FAKE_LOG의 파일에 한 줄씩 적는다.
// 플러그인은 작업 폴더의 .claude/settings.local.json에 있는지로만 답한다. FAKE_FAIL에 적은 명령은 실패한다. 세션은 FAKE_WAIT의 파일이 생길 때까지 끝나지 않는다.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'

const args = process.argv.slice(2)
const { env } = process
const cwd = process.cwd()
const local = join(cwd, '.claude', 'settings.local.json')
const command = args.slice(0, args[1] === 'marketplace' ? 3 : 2).join(' ')

appendFileSync(env.FAKE_LOG!, `${JSON.stringify({ args, cwd, env })}\n`)
if (env.FAKE_FAIL !== undefined && command.startsWith(env.FAKE_FAIL)) {
  console.error('가짜 실패')
  process.exitCode = 1
} else if (args[0] === '--version') {
  console.log(env.FAKE_VERSION ?? '2.1.358 (Claude Code)')
} else if (command === 'plugin list') {
  // 다른 업무의 폴더에 설치한 것도 목록에 나온다.
  const other = { id: 'hub-bridge@hub-local', scope: 'local', enabled: false, projectPath: 'C:\\other' }
  console.log(JSON.stringify(existsSync(local) ? [other, { ...other, enabled: true, projectPath: cwd }] : [other]))
} else if (command === 'plugin install') {
  mkdirSync(join(cwd, '.claude'), { recursive: true })
  writeFileSync(local, '{}')
} else if (args[0] !== 'plugin') {
  // 시험이 잘못돼도 남지 않는다.
  for (const end = Date.now() + 15_000; env.FAKE_WAIT && !existsSync(env.FAKE_WAIT) && Date.now() < end;) await setTimeout(20)
  process.exitCode = Number(env.FAKE_EXIT ?? 0)
}
