import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** git 명령 하나의 제한 시간. 이보다 오래된 잠금의 주인은 끝났거나 끝냈다. */
const TIMEOUT_MS = 30_000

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

/** 커밋을 막을 수 있는 잠금 파일과 만든 시각 */
async function locks(dir: string): Promise<Map<string, number>> {
  const found = new Map<string, number>()
  const heads = join(dir, '.git', 'refs', 'heads')
  const branches = await readdir(heads).catch(() => [])
  const paths = ['index.lock', 'HEAD.lock'].map((name) => join(dir, '.git', name))
  for (const path of [...paths, ...branches.filter((name) => name.endsWith('.lock')).map((name) => join(heads, name))]) {
    const made = await stat(path).then((s) => s.mtimeMs, () => undefined)
    if (made !== undefined) found.set(path, made)
  }
  return found
}

/**
 * dir의 변경을 exclude의 폴더만 빼고 커밋한다. 저장소가 아니면 만든다.
 * 커밋하다 죽은 git의 잠금은 스스로 없어지지 않아 뒤의 커밋을 모두 막는다. 제한 시간이 지난 잠금만 지우고 한 번 더 한다.
 * 그때까지 기다리는 것은 signal로 그만둔다.
 */
export async function commitAll(dir: string, message: string, exclude: string[], signal?: AbortSignal): Promise<void> {
  try {
    await commitOnce(dir, message, exclude)
  } catch (error) {
    const held = await locks(dir)
    if (held.size === 0) throw error
    const age = Date.now() - Math.max(...held.values())
    // PC의 시각이 바뀌어 잠금이 미래의 것이어도 제한 시간보다 오래 기다리지 않는다.
    const wait = Math.min(TIMEOUT_MS - age, TIMEOUT_MS)
    try {
      if (wait > 0) await setTimeout(wait, undefined, { signal })
      const now = await locks(dir)
      // 그사이 다른 git이 새로 만든 것은 남긴다.
      for (const [path, made] of held) if (now.get(path) === made) await rm(path)
    } catch {
      throw error
    }
    await commitOnce(dir, message, exclude)
  }
}

async function commitOnce(dir: string, message: string, exclude: string[]): Promise<void> {
  await mkdir(dir, { recursive: true })
  // GIT_DIR 같은 환경 변수가 있으면 다른 저장소에 커밋할 수 있다.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  const git = async (...args: string[]) =>
    (await run('git', [...CONFIG, ...args], { cwd: dir, env, encoding: 'utf8', windowsHide: true, timeout: TIMEOUT_MS })).stdout
  if (!existsSync(join(dir, '.git'))) await git('init', '--quiet')
  // 위치를 지정해야 .git이 망가졌을 때 상위 저장소를 건드리지 않는다.
  const inRepo = (...args: string[]) => git('--git-dir=.git', '--work-tree=.', ...args)
  await inRepo('add', '--all', '--', '.', ...exclude.map((path) => `:(exclude)${path}`))
  if ((await inRepo('diff', '--cached', '--name-only')) !== '') await inRepo('commit', '--quiet', '-m', message)
}
