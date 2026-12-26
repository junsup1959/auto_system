// 업무 토큰이 든 .run 폴더의 권한. Windows에서는 파일을 0600으로 만들어도 권한이 바뀌지 않고, C:\ 아래의 새 폴더는 이 PC의 다른 계정도 읽을 수 있다.
import { execFile } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { assertNotLink } from '../artifacts/store.ts'

const run = promisify(execFile)
const TIMEOUT_MS = 10_000
/** SYSTEM과 Administrators. 이름은 Windows의 언어에 따라 달라 SID로 적는다. */
const ALWAYS = ['S-1-5-18', 'S-1-5-32-544']

/**
 * 이 계정, SYSTEM, Administrators만 열 수 있게 한다. 위 폴더에서 물려받은 권한을 버리며 안의 파일에도 적용된다.
 * 여러 번 해도 같다. 되돌리기: icacls <폴더> /reset /T
 */
export async function protectFolder(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true })
  assertNotLink(dir)
  const system = (name: string) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name)
  const options = { windowsHide: true, timeout: TIMEOUT_MS }
  const { stdout } = await run(system('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options)
  const user = /S-1-[\d-]+/.exec(stdout)?.[0]
  // 이 계정을 모르고 바꾸면 Hub도 토큰을 읽지 못한다.
  if (!user) throw new Error('이 계정의 SID를 알 수 없습니다')
  // 물려받은 권한을 버리는 것과 새 권한을 주는 것을 한 명령으로 한다. 나누면 그 사이에 아무도 열 수 없다.
  await run(system('icacls.exe'), [dir, '/inheritance:r', '/grant:r', ...[user, ...ALWAYS].map((sid) => `*${sid}:(OI)(CI)F`), '/Q'], options)
}
