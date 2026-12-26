import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

// PC의 git 설정(작성자, hook, 서명, 줄 끝, 전역 무시 목록)에 기대지 않는다.
const CONFIG = [
  'user.name=hub',
  'user.email=hub@localhost',
  'core.hooksPath=/dev/null',
  'core.excludesFile=/dev/null',
  'core.autocrlf=false',
  'core.longpaths=true',
  'commit.gpgsign=false',
].flatMap((value) => ['-c', value])

/** dir의 변경을 exclude의 폴더만 빼고 커밋한다. 저장소가 아니면 만든다. */
export async function commitAll(dir: string, message: string, exclude: string[]): Promise<void> {
  await mkdir(dir, { recursive: true })
  // GIT_DIR 같은 환경 변수가 있으면 다른 저장소에 커밋할 수 있다.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  const git = async (...args: string[]) =>
    (await run('git', [...CONFIG, ...args], { cwd: dir, env, encoding: 'utf8', windowsHide: true, timeout: 30_000 })).stdout
  if (!existsSync(join(dir, '.git'))) await git('init', '--quiet')
  // 위치를 지정해야 .git이 망가졌을 때 상위 저장소를 건드리지 않는다.
  const inRepo = (...args: string[]) => git('--git-dir=.git', '--work-tree=.', ...args)
  await inRepo('add', '--all', '--', '.', ...exclude.map((path) => `:(exclude)${path}`))
  if ((await inRepo('diff', '--cached', '--name-only')) !== '') await inRepo('commit', '--quiet', '-m', message)
}
