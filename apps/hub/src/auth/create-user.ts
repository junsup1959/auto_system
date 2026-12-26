// 명령: node apps/hub/src/auth/create-user.ts <운영 폴더> [--reset]
// Hub가 꺼져 있을 때 PC에서 사용자를 만들거나(첫 설치) 비밀번호를 다시 정한다(분실).
import { Cancelled, openTerminal, runEnrolment } from './enrol.ts'
import { Refused } from '../errors.ts'

const args = process.argv.slice(2)
const reset = args.includes('--reset')
const rest = args.filter((arg) => arg !== '--reset')
if (rest.length !== 1 || rest[0]!.startsWith('-')) {
  // 인자는 다시 보여 주지 않는다. 비밀번호를 적었을 수 있다.
  console.error('사용법: node apps/hub/src/auth/create-user.ts <운영 폴더> [--reset]')
  console.error('비밀번호는 명령 인자로 받지 않습니다. 실행하면 화면에 보이지 않게 묻습니다.')
  process.exit(2)
}

try {
  await runEnrolment(
    rest[0]!,
    reset ? 'reset' : 'create',
    () => {
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        throw new Refused('터미널(Windows Terminal, PowerShell)에서 직접 실행하세요. 입력이나 출력을 파이프나 파일로 바꿀 수 없습니다')
      }
      return openTerminal(process.stdin, process.stdout)
    },
    (release) => {
      // 창을 닫거나 묻는 중이 아닐 때 Ctrl+C를 누른 경우
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
        process.on(signal, () => {
          release()
          process.exit(130)
        })
      }
    },
  )
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = error instanceof Cancelled ? 130 : 1
}
