// 업무 토큰이 든 .run 폴더의 권한. Windows에서는 파일을 0600으로 만들어도 권한이 바뀌지 않고, C:\ 아래의 새 폴더는 이 PC의 다른 계정도 읽을 수 있다.
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { assertNotLink } from '../artifacts/store.ts'
import { Refused } from '../errors.ts'

const run = promisify(execFile)
const TIMEOUT_MS = 10_000
/** SYSTEM과 Administrators. 이름은 Windows의 언어에 따라 달라 SID로 적는다. */
const ALWAYS = ['S-1-5-18', 'S-1-5-32-544']
/** icacls /save가 SID 대신 적는 이름. LA는 이 PC의 기본 관리자 계정(끝이 -500)이다. */
const SYSTEM = 'SY'
const ADMINISTRATORS = 'BA'
const LOCAL_ADMIN = 'LA'
/** 오류에 적는 경로의 수 */
const SHOWN = 5

const system = (name: string, args: string[]) =>
  run(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name), args, { windowsHide: true, timeout: TIMEOUT_MS })

/**
 * 이 계정, SYSTEM, Administrators만 열 수 있게 하고 그렇게 됐는지 확인한다. 위 폴더에서 물려받은 권한을 버리며 안의 파일에도 적용된다.
 * 다른 계정에게 따로 준 권한은 지우지 않고 고치는 명령을 알린다. 여러 번 해도 같다. 되돌리기: icacls <폴더> /reset
 */
export async function protectFolder(path: string): Promise<void> {
  const dir = resolve(path)
  assertNotLink(dir)
  mkdirSync(dir, { recursive: true })
  // icacls는 junction 너머까지 바꾸고 읽는다.
  const link = readdirSync(dir, { recursive: true, withFileTypes: true }).find((entry) => entry.isSymbolicLink())
  if (link) throw new Refused(`링크가 있어 권한을 바꾸지 않았습니다. 링크를 지우고 Hub를 다시 켜세요: ${join(link.parentPath, link.name)}`)

  const { stdout } = await system('whoami.exe', ['/user', '/fo', 'csv', '/nh'])
  const user = /S-1-[\d-]+/.exec(stdout)?.[0]
  // 이 계정을 모르고 바꾸면 Hub도 토큰을 읽지 못한다.
  if (!user) throw new Error('이 계정의 SID를 알 수 없습니다')
  // 물려받은 권한을 버리는 것과 새 권한을 주는 것을 한 명령으로 한다. 나누면 그 사이에 아무도 열 수 없다.
  await system('icacls.exe', [dir, '/inheritance:r', '/grant:r', ...[user, ...ALWAYS].map((sid) => `*${sid}:(OI)(CI)F`), '/Q'])

  const open = await openToOthers(dir, new Set([user, ...ALWAYS, SYSTEM, ADMINISTRATORS, ...(user.endsWith('-500') ? [LOCAL_ADMIN] : [])]))
  if (open.length > 0) {
    const commands = open.slice(0, SHOWN).map((at) => `icacls "${at}" /reset`).join(' 그리고 ')
    throw new Refused(`다른 계정에게 따로 준 권한이 ${open.length}곳에 남아 있습니다. 다음을 실행하고 Hub를 다시 켜세요: ${commands}`)
  }
}

/** 폴더와 그 안에서 allowed가 아닌 계정에게 허용한 것이 있는 경로 */
async function openToOthers(dir: string, allowed: ReadonlySet<string>): Promise<string[]> {
  const temp = mkdtempSync(join(tmpdir(), 'hub-acl-'))
  try {
    const file = join(temp, 'acl')
    await system('icacls.exe', [dir, '/save', file, '/T', '/Q'])
    // 경로 한 줄과 권한(SDDL) 한 줄이 되풀이된다. 경로는 dir의 위 폴더에서 시작한다.
    const lines = readFileSync(file, 'utf16le').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean)
    const open: string[] = []
    for (let i = 0; i < lines.length; i += 2) {
      const path = join(dirname(dir), lines[i]!)
      const acl = lines[i + 1] ?? ''
      // 모르는 모양을 안전하다고 보지 않는다. 권한 목록이 아예 없으면 누구나 열 수 있다.
      if (!/^D:[A-Z]*(\([^()]*\))+$/.test(acl)) throw new Error(`권한을 읽을 수 없습니다: ${path}`)
      const others = [...acl.matchAll(/\(([^()]*)\)/g)].map(([, ace]) => ace!.split(';')).some(([type, , , , , sid]) => type !== 'D' && !allowed.has(sid!))
      if (others) open.push(path)
    }
    if (lines.length === 0) throw new Error(`권한을 읽을 수 없습니다: ${dir}`)
    return open
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
