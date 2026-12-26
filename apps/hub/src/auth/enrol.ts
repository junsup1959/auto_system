// create-user 명령의 일. 입력을 받는 것(Terminal)과 저장을 나눠 터미널 없이 시험한다.
import { existsSync, mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { hubPaths } from '../config.ts'
import { acquireLease, type Ctx, leaseHeld, releaseLease, renewLease } from '../db/lease.ts'
import { migrate } from '../db/migrate.ts'
import { openDb } from '../db/open.ts'
import { Refused } from '../errors.ts'
import { Auth, assertPassword, MIN_PASSWORD } from './auth.ts'
import { newEnrolment } from './totp.ts'

/** 명령이 꺼진 채 남긴 lease를 Hub가 기다리는 시간의 상한. 일하는 동안에는 갱신한다. */
const LEASE_MS = 10_000
const RENEW_MS = 3_000

export interface Terminal {
  /** 사용자가 Ctrl+C나 Ctrl+D를 누르면 Cancelled로 거부한다. */
  ask(question: string): Promise<string>
  /** 입력한 글자를 화면에 보이지 않는다. */
  askHidden(question: string): Promise<string>
  say(line: string): void
  /** 사용자가 취소하면 켜진다. 저장하기 전에 확인한다. */
  readonly cancelled: AbortSignal
  close(): void
}

export class Cancelled extends Error {
  override name = 'Cancelled'
}

export function openTerminal(input: NodeJS.ReadableStream, output: NodeJS.WritableStream): Terminal {
  // 기본은 숨김이다. 묻기 전에 미리 친 글자(붙여 넣은 비밀번호)도 화면에 보이지 않는다.
  let visible = false
  const echo = new Writable({
    write(chunk, _encoding, done) {
      if (visible) output.write(chunk)
      done()
    },
  })
  // historySize 0: 숨겨 받은 비밀번호를 위쪽 화살표로 다시 꺼낼 수 없게 한다.
  const rl = createInterface({ input, output: echo, terminal: true, historySize: 0 })
  const cancel = new AbortController()
  const stop = () => cancel.abort(new Cancelled('취소했습니다'))
  rl.on('SIGINT', stop)
  rl.on('close', stop)

  const question = async (text: string): Promise<string> => {
    try {
      return await rl.question(text, { signal: cancel.signal })
    } catch (error) {
      cancel.signal.throwIfAborted()
      throw error
    }
  }

  return {
    cancelled: cancel.signal,
    async ask(text) {
      visible = true
      try {
        return await question(text)
      } finally {
        visible = false
      }
    },
    async askHidden(text) {
      output.write(text)
      try {
        return await question('')
      } finally {
        output.write('\n')
      }
    },
    say: (line) => void output.write(`${line}\n`),
    close: () => rl.close(),
  }
}

async function enrol(auth: Auth, terminal: Terminal, mode: 'create' | 'reset'): Promise<void> {
  const name = (await terminal.ask('사용자 이름: ')).trim()
  auth.checkName(name, mode)
  const password = await terminal.askHidden(`비밀번호(${MIN_PASSWORD}자 이상): `)
  assertPassword(password)
  if ((await terminal.askHidden('비밀번호를 한 번 더: ')) !== password) throw new Refused('두 비밀번호가 다릅니다')

  const { secret, otpauthUrl } = newEnrolment(name)
  terminal.say('인증 앱에 아래 값을 넣으세요. 다시 보여 주지 않습니다.')
  terminal.say(`  키: ${secret}`)
  terminal.say(`  주소: ${otpauthUrl}`)
  const code = (await terminal.ask('인증 앱에 보이는 6자리 코드: ')).replace(/\s/g, '')

  if (mode === 'create') await auth.createUser(name, password, secret, code, terminal.cancelled)
  else await auth.resetUser(name, password, secret, code, terminal.cancelled)
  terminal.say(mode === 'create' ? `사용자를 만들었습니다: ${name}` : `비밀번호와 인증 앱 값을 다시 정하고 모든 로그인을 끊었습니다: ${name}`)
}

/**
 * Hub의 lease를 얻어 사용자를 저장하고, 어떻게 끝나든 바로 만료시킨다.
 * connect는 lease를 얻은 뒤에 부른다. onStop에는 신호를 받고 꺼지기 전에 할 일을 넘긴다.
 */
export async function runEnrolment(
  root: string,
  mode: 'create' | 'reset',
  connect: () => Terminal,
  onStop: (release: () => void) => void = () => {},
): Promise<void> {
  const paths = hubPaths(root)
  // 잘못 적은 폴더에 빈 DB를 만들지 않는다.
  if (mode === 'reset' && !existsSync(paths.db)) throw new Refused(`DB가 없습니다. 운영 폴더를 확인하세요: ${paths.db}`)
  mkdirSync(paths.dataDir, { recursive: true })
  const db = openDb(paths.db)
  try {
    const clock = { now: () => Date.now() }
    const busy = 'Hub가 이 운영 폴더를 쓰고 있습니다. Hub를 끄고 다시 실행하세요(방금 껐다면 잠시 뒤에 다시 하세요)'
    // 새 버전의 명령이 떠 있는 이전 Hub의 DB를 바꾼 뒤에 거절하면 안 된다.
    if (leaseHeld(db, clock.now())) throw new Refused(busy)
    migrate(db)
    const lease = acquireLease(db, `create-user-${process.pid}`, LEASE_MS, clock.now())
    if (!lease) throw new Refused(busy)
    let released = false
    const release = () => {
      if (released) return
      released = true
      releaseLease(db, lease, clock.now())
    }
    const renew = setInterval(() => {
      // 잃었으면 저장할 때 writeTx가 거절한다.
      try {
        renewLease(db, lease, LEASE_MS, clock.now())
      } catch {}
    }, RENEW_MS)
    try {
      onStop(release)
      const terminal = connect()
      try {
        const ctx: Ctx = { db, clock, lease }
        await enrol(new Auth(ctx), terminal, mode)
        terminal.say(`DB: ${paths.db}`)
      } finally {
        terminal.close()
      }
    } finally {
      clearInterval(renew)
      release()
    }
  } finally {
    db.close()
  }
}
