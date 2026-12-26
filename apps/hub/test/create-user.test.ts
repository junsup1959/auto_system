import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Cancelled, openTerminal, runEnrolment, type Terminal } from '../src/auth/enrol.ts'
import { base32Decode, stepAt, totpCode } from '../src/auth/totp.ts'
import { hubPaths } from '../src/config.ts'
import { acquireLease } from '../src/db/lease.ts'
import { openDb } from '../src/db/open.ts'

const SCRIPT = fileURLToPath(new URL('../src/auth/create-user.ts', import.meta.url))
const PASSWORD = 'correct horse battery'

let tmp: string
let root: string

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'hub 사용자 '))
  root = join(tmp, 'hub')
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

interface Script {
  name?: string
  passwords?: string[]
  /** 화면에 나온 비밀값을 받아 입력할 코드를 정한다. */
  code?: (secret: string) => string
}

const rightCode = (secret: string) => totpCode(base32Decode(secret), stepAt(Date.now()))

/** 정해 둔 답을 하는 터미널 */
function scripted({ name = 'me', passwords = [PASSWORD, PASSWORD], code = rightCode }: Script = {}) {
  const said: string[] = []
  const asked: string[] = []
  const left = [...passwords]
  let closed = false
  const terminal: Terminal = {
    cancelled: new AbortController().signal,
    async ask(q) {
      asked.push(q)
      if (q.startsWith('사용자')) return name
      return code(/키: ([A-Z2-7]+)/.exec(said.join('\n'))![1]!)
    },
    async askHidden(q) {
      asked.push(q)
      const next = left.shift()
      if (next === undefined) throw new Cancelled('취소했습니다')
      return next
    },
    say: (line) => void said.push(line),
    close: () => void (closed = true),
  }
  return { terminal, said, asked, get closed() { return closed } }
}

const run = (mode: 'create' | 'reset', script: Script = {}) => {
  const t = scripted(script)
  return Object.assign(t, { done: runEnrolment(root, mode, () => t.terminal) })
}

function inDb<T>(fn: (db: ReturnType<typeof openDb>) => T): T {
  const db = openDb(hubPaths(root).db)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}
const users = () => inDb((db) => db.prepare('SELECT name, password_hash FROM users').all() as { name: string; password_hash: string }[])
/** Hub가 바로 뜰 수 있는가 */
const hubCanStart = () => inDb((db) => acquireLease(db, 'hub', 60_000, Date.now()) !== null)

test('코드를 확인하면 저장하고, 끝나면 Hub가 바로 뜰 수 있다', async () => {
  const t = run('create')
  await t.done
  expect(users().map((u) => u.name)).toEqual(['me'])
  expect(t.closed).toBe(true)
  expect(t.said.join('\n')).not.toContain(PASSWORD)
  expect(t.said.filter((line) => line.includes('키:'))).toHaveLength(1)
  expect(hubCanStart()).toBe(true)
})

test('틀린 코드, 취소, 짧거나 다른 비밀번호는 저장하지 않고 lease를 만료시킨다', async () => {
  const wrong = (secret: string) =>
    ['000000', '111111', '222222', '333333'].find(
      (c) => ![-1, 0, 1].some((o) => totpCode(base32Decode(secret), stepAt(Date.now()) + o) === c),
    )!
  const cases: [Script, RegExp][] = [
    [{ code: wrong }, /코드/],
    [{ passwords: [] }, /취소/],
    [{ passwords: ['short pass!', 'short pass!'] }, /12자/],
    [{ passwords: ['x'.repeat(1025), 'x'.repeat(1025)] }, /1024자/],
    [{ passwords: [PASSWORD, `${PASSWORD}!`] }, /다릅니다/],
  ]
  for (const [script, message] of cases) {
    const t = run('create', script)
    await expect(t.done).rejects.toThrow(message)
    expect(t.closed).toBe(true)
    expect(users()).toEqual([])
    expect(inDb((db) => db.prepare('SELECT expires_at <= ? FROM leases').pluck().get(Date.now()))).toBe(1)
  }
})

test('있는 이름은 --reset 없이 바꾸지 않고, 비밀번호를 묻기 전에 알린다', async () => {
  await run('create').done
  const before = users()
  const again = run('create')
  await expect(again.done).rejects.toThrow(/--reset/)
  expect(again.asked).toHaveLength(1)
  expect(users()).toEqual(before)

  await expect(run('reset', { name: 'nobody' }).done).rejects.toThrow(/없는 사용자/)
  await run('reset', { passwords: ['another long password', 'another long password'] }).done
  expect(users()[0]!.password_hash).not.toBe(before[0]!.password_hash)
})

test('마지막 코드를 넣은 뒤 저장하기 전에 Ctrl+C를 누르면 저장하지 않는다', { timeout: 30_000 }, async () => {
  // 전체 시험이 함께 돌면 기본값 1초를 넘길 수 있다.
  const WAIT = { interval: 5, timeout: 20_000 }
  const tty = fakeTty()
  const done = runEnrolment(root, 'create', () => tty.terminal)
  const outcome = done.then(() => 'saved', (error: unknown) => error)
  const answer = async (prompt: string, text: string) => {
    await vi.waitFor(() => expect(tty.shown).toContain(prompt), WAIT)
    tty.input.write(text)
  }
  await answer('사용자 이름', 'me\r')
  await answer('비밀번호(', `${PASSWORD}\r`)
  await answer('한 번 더', `${PASSWORD}\r`)
  await vi.waitFor(() => expect(tty.shown).toContain('6자리'), WAIT)
  // 코드를 넣고 곧바로 누른다. 해시를 만드는 동안이다.
  tty.input.write(`${rightCode(/키: ([A-Z2-7]+)/.exec(tty.shown)![1]!)}\r\x03`)
  expect(await outcome).toBeInstanceOf(Cancelled)
  expect(users()).toEqual([])
  expect(hubCanStart()).toBe(true)
})

test('lease를 가진 Hub가 있으면 마이그레이션도 하지 않는다', async () => {
  // 이전 버전의 Hub가 쓰는 DB: lease 표는 있고 새 버전의 마이그레이션은 적용되지 않았다.
  mkdirSync(hubPaths(root).dataDir, { recursive: true })
  inDb((db) => {
    db.exec('CREATE TABLE leases (name TEXT PRIMARY KEY NOT NULL, holder TEXT NOT NULL, epoch INTEGER NOT NULL, expires_at INTEGER NOT NULL)')
    db.prepare("INSERT INTO leases VALUES ('hub', 'hub', 1, ?)").run(Date.now() + 60_000)
  })
  await expect(run('create').done).rejects.toThrow(/Hub를 끄고/)
  expect(inDb((db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all())).toEqual(['leases'])
})

test('DB가 없는 폴더의 --reset은 아무것도 만들지 않는다', async () => {
  await expect(run('reset').done).rejects.toThrow(/DB가 없습니다/)
  expect(existsSync(root)).toBe(false)
})

test('Hub가 lease를 가지고 있으면 터미널을 열기 전에 거절한다', async () => {
  await run('create').done
  expect(hubCanStart()).toBe(true)
  let connected = false
  await expect(runEnrolment(root, 'reset', () => {
    connected = true
    return scripted().terminal
  })).rejects.toThrow(/Hub/)
  expect(connected).toBe(false)
  // 거절이 Hub의 lease를 건드리지 않는다.
  expect(inDb((db) => db.prepare('SELECT holder FROM leases WHERE expires_at > ?').pluck().get(Date.now()))).toBe('hub')
})

/** 전체 시험이 함께 돌면 프로세스 하나가 몇 초 걸린다. */
const PROCESS = { timeout: 30_000 }

/** 표준 입력이 바로 끝나는 파이프인 명령 */
const command = (...args: string[]) =>
  new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(process.execPath, [SCRIPT, ...args], { timeout: 20_000 }, (error, stdout, stderr) => {
      resolve({ status: error ? Number(error.code ?? -1) : 0, stdout, stderr })
    })
    child.stdin!.end()
  })

test('명령: Hub가 떠 있으면 이유를 알리고 실패한다', PROCESS, async () => {
  await run('create').done
  expect(hubCanStart()).toBe(true)
  const result = await command(root, '--reset')
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Hub를 끄고')
})

test('명령: 비밀번호를 인자로 받지 않고 다시 보여 주지도 않는다', PROCESS, async () => {
  const tries = [[root, PASSWORD], [root, `--password=${PASSWORD}`], [`--password=${PASSWORD}`]]
  for (const result of await Promise.all(tries.map((args) => command(...args)))) {
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('인자로 받지 않습니다')
    expect(result.stdout + result.stderr).not.toContain(PASSWORD)
  }
  expect(existsSync(root)).toBe(false)
})

test('명령: 터미널이 아니면 기다리지 않고 알리며 lease를 남기지 않는다', PROCESS, async () => {
  const result = await command(root)
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('터미널')
  expect(users()).toEqual([])
  expect(hubCanStart()).toBe(true)
})

function fakeTty() {
  const input = new PassThrough()
  const output = new PassThrough()
  let shown = ''
  output.on('data', (chunk) => (shown += chunk))
  return { input, terminal: openTerminal(input, output), get shown() { return shown } }
}

test('숨겨 받는 입력은 화면에 보이지 않고 위쪽 화살표로도 나오지 않는다', async () => {
  const tty = fakeTty()
  const hidden = tty.terminal.askHidden('비밀번호: ')
  tty.input.write(`${PASSWORD}\r`)
  expect(await hidden).toBe(PASSWORD)
  const next = tty.terminal.ask('이름: ')
  tty.input.write('\x1b[A')
  tty.input.write('me\r')
  expect(await next).toBe('me')
  expect(tty.shown).toContain('비밀번호: ')
  expect(tty.shown).toContain('me')
  expect(tty.shown).not.toContain('horse')
  tty.terminal.close()
})

test.each([['Ctrl+C', '\x03'], ['Ctrl+D', '\x04']])('%s를 누르면 Cancelled다', async (_name, key) => {
  const tty = fakeTty()
  const hidden = tty.terminal.askHidden('비밀번호: ')
  tty.input.write(key)
  await expect(hidden).rejects.toThrow(Cancelled)
  await expect(tty.terminal.ask('이름: ')).rejects.toThrow(Cancelled)
  tty.terminal.close()
})
