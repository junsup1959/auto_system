// Runner의 시작점: node apps/runner/src/main.ts <데이터 폴더>
import { resolve } from 'node:path'
import { Jobs } from './jobs.ts'
import { kindOf, reasonOf, startServer } from './server.ts'
import { appendRunnerLog } from './store.ts'

/** 이유를 다 쓴 뒤에 끝낸다. 바로 끝내면 잘릴 수 있다. */
function fail(message: string): void {
  process.stderr.write(`${message}\n`, () => process.exit(1))
}

async function main(dataDir: string): Promise<void> {
  let ready = false
  // 처리하지 않은 rejection도 여기로 온다. 끝내면 도는 스크립트가 함께 죽으므로, 준비된 뒤에는 남기고 계속한다.
  process.on('uncaughtException', (error: unknown) => {
    if (!ready) return fail(`Runner를 시작할 수 없습니다: ${reasonOf(error)}`)
    appendRunnerLog(dataDir, `처리하지 못한 오류: ${kindOf(error)}${framesOf(error)}`)
  })
  try {
    await startServer({ dataDir, jobs: new Jobs({ dataDir }) })
  } catch (error) {
    return fail(`Runner를 시작할 수 없습니다: ${reasonOf(error)}`)
  }
  ready = true
  process.stdout.write(`Runner가 준비됐습니다: ${dataDir}\n`)
}

/** 오류가 난 위치. 메시지에는 환경 변수의 값이 들어갈 수 있어 뺀다. */
function framesOf(error: unknown): string {
  if (!(error instanceof Error)) return ''
  const frames = (error.stack ?? '').replace(error.message, '').split('\n').filter((line) => /^\s+at /.test(line))
  return frames.map((line) => `\n${line}`).join('')
}

const [dataDir, ...rest] = process.argv.slice(2)
if (!dataDir || rest.length > 0) {
  fail('사용법: node apps/runner/src/main.ts <데이터 폴더>\n경로에 공백이 있으면 큰따옴표로 감싸세요.')
} else {
  void main(resolve(dataDir))
}
