import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { eventsAfter } from '../src/db/events.ts'
import { LeaseLostError, writeTx } from '../src/db/lease.ts'
import { Refused } from '../src/errors.ts'
import { type TokenKind, WorkTokens } from '../src/session/tokens.ts'
import { InvalidDefinition, VersionConflict } from '../src/works/works.ts'
import { forceStored, id, setup } from './works-fixtures.ts'

/** 파일을 다루기 직전에 부른다. 던지면 그 일에 실패한 것이다. */
const disk = vi.hoisted(() => ({ reading: undefined as ((path: string) => void) | undefined, renaming: undefined as ((to: string) => void) | undefined, removing: undefined as ((path: string) => void) | undefined }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    readFileSync: ((path: string, options: BufferEncoding) => {
      disk.reading?.(String(path))
      return fs.readFileSync(path, options)
    }) as typeof fs.readFileSync,
    renameSync: (from: string, to: string) => {
      disk.renaming?.(to)
      fs.renameSync(from, to)
    },
    rmSync: (path: string, options?: import('node:fs').RmOptions) => {
      disk.removing?.(path)
      fs.rmSync(path, options)
    },
  }
})

const AGENT = '  - { id: write, kind: agent, goal: 쓴다, output: a.md }\n'
const SCRIPT = '  - { id: collect, kind: script, run: collect.py, output: a.md }\n'
const files = { 'scripts/collect.py': '1' }
const def = (steps = AGENT, workId = id) =>
  `id: ${workId}\nname: 보고서\nproject: p\ntype: document\nlifetime: recurring\ndataPolicy: external_ok\nsteps:\n${steps}`

let env: ReturnType<typeof setup>
let printed: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  printed = vi.spyOn(console, 'error').mockImplementation(() => {})
  env = setup(async () => {})
})
afterEach(async () => {
  Object.assign(disk, { reading: undefined, renaming: undefined, removing: undefined })
  await env.works.settled()
  env.close()
  printed.mockRestore()
})

const KINDS: TokenKind[] = ['bridge', 'hook']
const folder = (workId = id) => join(env.tmp, '.run', workId)
const file = (kind: TokenKind, workId = id) => join(folder(workId), `${kind}.token`)
const token = (kind: TokenKind, workId = id) => readFileSync(file(kind, workId), 'utf8')
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const live = () => env.db.prepare('SELECT token_hash FROM work_tokens WHERE revoked_at IS NULL ORDER BY kind').pluck().all() as string[]
const owners = () => KINDS.map((kind) => (existsSync(file(kind)) ? env.tokens.check(token(kind), kind) : null))
const statusOf = () => env.db.prepare('SELECT status FROM works WHERE id = ?').pluck().get(id)
const update = (steps: string) => {
  const version = env.db.prepare('SELECT current_version FROM works WHERE id = ?').pluck().get(id) as number
  return env.works.update(id, version, def(steps), files)
}
/** 저장된 hash가 모두 지금 파일의 것인가. 아무도 읽을 수 없는 토큰이 통하면 안 된다. */
const readable = () => live().every((hash) => KINDS.some((kind) => existsSync(file(kind)) && sha256(token(kind)) === hash))

function active(steps = AGENT, workId = id): void {
  env.works.create(def(steps, workId), files)
  env.works.setStatus(workId, 'active')
}
const failOn = (name: string) => {
  disk.renaming = (to) => {
    if (to.endsWith(name)) throw Object.assign(new Error('secret-detail'), { code: 'ENOSPC' })
  }
}

const lock = (name: string) => {
  disk.reading = (path) => {
    if (path.endsWith(name)) throw Object.assign(new Error('x'), { code: 'EBUSY' })
  }
}

describe('발급', () => {
  test('활성화하면 종류마다 하나씩 만들고 DB에는 해시만 둔다', () => {
    env.works.create(def(), files)
    expect([existsSync(folder()), live()]).toEqual([false, []])
    env.works.setStatus(id, 'active')
    const tokens = KINDS.map((kind) => token(kind))
    for (const each of tokens) expect(each).toMatch(/^[0-9a-f]{64}$/)
    expect(tokens[0]).not.toBe(tokens[1])
    expect(live()).toEqual(tokens.map(sha256))
    expect(readdirSync(folder()).sort()).toEqual(['bridge.token', 'hook.token'])
    const stored = KINDS.map((k) => JSON.stringify(env.db.prepare('SELECT * FROM work_tokens WHERE kind = ?').all(k))).join() + JSON.stringify(eventsAfter(env.db, 0))
    for (const each of tokens) expect(stored).not.toContain(each)
  })

  test('종류가 다르거나 모르는 토큰은 받지 않는다', () => {
    active()
    active(AGENT, 'other')
    expect(env.tokens.check(token('bridge'), 'bridge')).toBe(id)
    expect(env.tokens.check(token('hook', 'other'), 'hook')).toBe('other')
    expect(env.tokens.check(token('bridge'), 'hook')).toBeUndefined()
    expect(env.tokens.check(token('hook'), 'bridge')).toBeUndefined()
    for (const wrong of ['', 'x', '0'.repeat(64), sha256(token('bridge')), token('bridge').toUpperCase() + ' ']) {
      expect(env.tokens.check(wrong, 'bridge')).toBeUndefined()
    }
  })

  test('고치거나 일시정지했다 켜거나 Hub가 다시 떠도 같은 토큰이다', () => {
    active()
    const before = token('bridge')
    update(AGENT.replace('쓴다', '고친다'))
    env.works.setStatus(id, 'paused')
    expect(owners()).toEqual([id, id])
    env.works.resume(id)
    const next = new WorkTokens(env.ctx, join(env.tmp, '.run'))
    next.ensureAll()
    expect(token('bridge')).toBe(before)
    expect(next.check(before, 'bridge')).toBe(id)
    expect(env.db.prepare('SELECT COUNT(*) FROM work_tokens').pluck().get()).toBe(2)
  })

  test('agent 단계가 없으면 만들지 않고, 고쳐서 생기면 만든다', () => {
    active(SCRIPT)
    expect([existsSync(folder()), live()]).toEqual([false, []])
    update(AGENT)
    expect(owners()).toEqual([id, id])
  })

  test.each(['active', 'paused'] as const)('%s: agent 단계를 모두 없애도 앞 버전의 실행이 쓰도록 남고, Hub가 뜰 때 고치며, 보관하면 끝난다', (state) => {
    active()
    if (state === 'paused') env.works.setStatus(id, 'paused')
    const [bridge, hook] = [token('bridge'), token('hook')]
    update(SCRIPT)
    expect([token('bridge'), token('hook'), owners()]).toEqual([bridge, hook, [id, id]])

    rmSync(file('hook'))
    env.tokens.ensureAll()
    expect([token('bridge'), owners(), env.tokens.check(hook, 'hook')]).toEqual([bridge, [id, id], undefined])

    env.works.setStatus(id, 'archived')
    expect([readdirSync(folder()), live()]).toEqual([[], []])
    env.works.restore(id)
    expect([readdirSync(folder()), live()]).toEqual([[], []])
  })

  test('agent 단계가 있었던 적이 없으면 Hub가 떠도 만들지 않는다', () => {
    active(SCRIPT)
    env.tokens.ensureAll()
    env.works.setStatus(id, 'paused')
    env.tokens.ensureAll()
    expect([existsSync(folder()), live()]).toEqual([false, []])
  })

  test.each(['archived', 'trashed'] as const)('%s이면 바로 통하지 않고 파일도 없으며, 다시 켜면 새 토큰이다', (to) => {
    active()
    const old = token('bridge')
    env.works.setStatus(id, 'archived')
    if (to === 'trashed') env.works.setStatus(id, 'trashed')
    expect([env.tokens.check(old, 'bridge'), readdirSync(folder()), live()]).toEqual([undefined, [], []])
    if (to === 'trashed') {
      env.works.restore(id)
      expect(existsSync(file('bridge'))).toBe(false)
    }
    env.works.restore(id)
    expect(owners()).toEqual([id, id])
    expect(token('bridge')).not.toBe(old)
  })

  test('영구 삭제하면 폴더와 해시까지 지운다', async () => {
    active()
    writeFileSync(join(folder(), 'settings.json'), '{}')
    env.works.setStatus(id, 'archived')
    env.works.setStatus(id, 'trashed')
    expect((await env.works.purge(id)).remaining).toEqual([])
    expect([existsSync(folder()), env.db.prepare('SELECT COUNT(*) FROM work_tokens').pluck().get()]).toEqual([false, 0])
  })
})

describe('어긋난 것 맞추기', () => {
  test.each<[string, () => void]>([
    ['파일이 없음', () => rmSync(file('hook'))],
    ['파일이 바뀜', () => writeFileSync(file('hook'), 'f'.repeat(64))],
    ['다른 업무의 토큰', () => { active(AGENT, 'other'); writeFileSync(file('hook'), token('hook', 'other')) }],
  ])('%s: 그 종류만 새로 만들고 옛것은 폐기한다', (_name, damage) => {
    active()
    const [bridge, hook] = [token('bridge'), token('hook')]
    damage()
    env.tokens.ensure(id)
    expect(token('bridge')).toBe(bridge)
    expect(env.tokens.check(hook, 'hook')).toBeUndefined()
    expect(owners()).toEqual([id, id])
  })

  test('이름을 바꾸고 커밋하기 전에 꺼졌으면 Hub가 뜰 때 다시 만든다', () => {
    active()
    const old = token('bridge')
    // 파일은 새것이고 DB는 옛것이다.
    writeFileSync(file('bridge'), 'a'.repeat(64))
    env.tokens.ensureAll()
    expect(env.tokens.check('a'.repeat(64), 'bridge')).toBeUndefined()
    expect(env.tokens.check(old, 'bridge')).toBeUndefined()
    expect(owners()).toEqual([id, id])
  })

  test('임시 파일을 쓰다 꺼졌으면 남은 것을 덮고, 폐기한 뒤 지우기 전에 꺼졌으면 뜰 때 지운다', () => {
    active()
    rmSync(file('hook'))
    writeFileSync(`${file('hook')}.tmp`, '반쯤')
    env.tokens.ensureAll()
    expect(readdirSync(folder()).sort()).toEqual(['bridge.token', 'hook.token'])

    disk.removing = (path) => {
      if (path.includes('.token')) throw new Error('EBUSY')
    }
    env.works.setStatus(id, 'archived')
    expect([statusOf(), live(), existsSync(file('bridge'))]).toEqual(['archived', [], true])
    expect(printed).toHaveBeenCalled()
    disk.removing = undefined
    env.tokens.ensureAll()
    expect(readdirSync(folder())).toEqual([])
  })

  test('해석할 수 없는 정의면 있는 토큰을 그대로 둔다', () => {
    active()
    forceStored(env, 'a: [', files)
    env.db.prepare("UPDATE work_versions SET definition = 'a: ['").run()
    env.tokens.ensureAll()
    expect(owners()).toEqual([id, id])
  })
})

describe('파일을 저장하지 못함', () => {
  test('버전 폴더나 토큰 파일이 잠깐 잠겨 있어도 저장과 활성화가 된다', () => {
    const tried = new Map<string, number>()
    disk.renaming = (to) => {
      const n = (tried.get(to) ?? 0) + 1
      tried.set(to, n)
      if (n === 1) throw Object.assign(new Error('잠김'), { code: 'EPERM', syscall: 'rename' })
    }
    active()
    expect([statusOf(), owners()]).toEqual(['active', [id, id]])
    // 버전 폴더와 토큰 파일 2개
    expect([...tried.values()]).toEqual([2, 2, 2])
  })

  test.each(['bridge.token', 'hook.token'])('활성화: %s을 못 쓰면 켜지 않고 이유를 알리며, 다시 하면 된다', (name) => {
    env.works.create(def(), files)
    failOn(name)
    let error: unknown
    try {
      env.works.setStatus(id, 'active')
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(Refused)
    expect(String(error)).toMatch(/토큰.*ENOSPC/)
    expect(String(error)).not.toContain('secret')
    expect([statusOf(), live(), readdirSync(folder())]).toEqual(['draft', [], []])
    disk.renaming = undefined
    env.works.setStatus(id, 'active')
    expect(owners()).toEqual([id, id])
  })

  test('고치기: 저장하지 않고, 읽을 수 없게 된 토큰은 통하지 않는다', () => {
    active()
    const [bridge, hook] = [token('bridge'), token('hook')]
    rmSync(file('hook'))
    failOn('hook.token')
    expect(() => update(AGENT.replace('쓴다', '고친다'))).toThrow(Refused)
    expect(env.db.prepare('SELECT current_version FROM works').pluck().get()).toBe(1)
    expect([env.tokens.check(bridge, 'bridge'), env.tokens.check(hook, 'hook')]).toEqual([id, undefined])
    expect(readable()).toBe(true)
    disk.renaming = undefined
    update(AGENT.replace('쓴다', '고친다'))
    expect(owners()).toEqual([id, id])
  })

  test('파일을 바꾼 뒤 커밋하지 못하면 옛 토큰도 새 토큰도 통하지 않고, 다음에 맞춘다', () => {
    active()
    const old = token('bridge')
    rmSync(file('bridge'))
    env.db.exec("CREATE TRIGGER broken BEFORE INSERT ON work_tokens BEGIN SELECT RAISE(ABORT, 'SQLITE_FULL'); END")
    expect(() => env.tokens.ensure(id)).toThrow('SQLITE_FULL')
    expect([owners(), env.tokens.check(old, 'bridge'), readable()]).toEqual([[undefined, id], undefined, true])
    env.db.exec('DROP TRIGGER broken')
    env.tokens.ensure(id)
    expect(owners()).toEqual([id, id])
  })

  test('Hub가 뜰 때: 이벤트로 알리고 다른 업무는 만든다', () => {
    active()
    active(AGENT, 'zeta')
    for (const workId of [id, 'zeta']) rmSync(file('bridge', workId))
    disk.renaming = (to) => {
      if (to.includes(id)) throw Object.assign(new Error('x'), { code: 'EPERM' })
    }
    env.tokens.ensureAll()
    expect(env.tokens.check(token('bridge', 'zeta'), 'bridge')).toBe('zeta')
    const failed = eventsAfter(env.db, 0).filter((e) => e.type === 'works.token_failed')
    expect(failed.map((e) => [e.work_id, e.payload])).toEqual([[id, expect.stringContaining('EPERM')]])
    expect(printed).toHaveBeenCalledTimes(1)
  })

  test('agent 단계를 없앤 업무가 두 파일을 잃고 다시 쓰지도 못했어도, 막던 것이 풀리면 다시 만든다', () => {
    active()
    update(SCRIPT)
    for (const kind of KINDS) rmSync(file(kind))
    failOn('.token')
    env.tokens.ensureAll()
    expect(live()).toEqual([])
    disk.renaming = undefined
    env.tokens.ensureAll()
    expect(owners()).toEqual([id, id])
  })

  test('한 파일을 읽지 못해도 없어진 다른 파일의 토큰은 통하지 않는다', () => {
    active()
    const [bridge, hook] = [token('bridge'), token('hook')]
    rmSync(file('hook'))
    lock('bridge.token')
    expect(() => env.tokens.ensure(id)).toThrow(/읽을 수 없습니다.*EBUSY/)
    // 잠긴 것은 잠깐일 수 있어 그대로 둔다.
    expect([env.tokens.check(bridge, 'bridge'), env.tokens.check(hook, 'hook')]).toEqual([id, undefined])
  })

  test('Hub가 뜰 때: 실패를 이벤트로 남기지 못해도 다른 업무는 하고, lease를 잃었으면 멈춘다', () => {
    active()
    active(AGENT, 'zeta')
    for (const workId of [id, 'zeta']) rmSync(file('bridge', workId))
    disk.renaming = (to) => {
      if (to.includes(id)) throw new Error('x')
    }
    env.db.exec("CREATE TRIGGER broken BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'SQLITE_FULL'); END")
    env.tokens.ensureAll()
    expect(env.tokens.check(token('bridge', 'zeta'), 'bridge')).toBe('zeta')
    expect(printed.mock.calls.map((call: unknown[]) => String(call[1])).join()).toContain('SQLITE_FULL')

    env.db.exec('DROP TRIGGER broken')
    // 마지막 업무라 뒤의 업무가 대신 알아채지 못한다.
    rmSync(file('bridge', 'zeta'))
    disk.renaming = (to) => {
      if (to.includes('zeta')) throw new Error('x')
    }
    // 실패를 로그에 남긴 뒤 이벤트로 남기기 전에 다른 Hub가 이어받았다.
    env.ctx.log = () => void env.db.prepare("UPDATE leases SET holder = 'other'").run()
    expect(() => env.tokens.ensureAll()).toThrow(LeaseLostError)
  })

  /** 토큰이 든 업무 폴더를 쓸 수 없게 만든다. */
  const obstacles: [string, () => void][] = [
    ['파일이 없고 쓸 수도 없음', () => { rmSync(file('hook')); failOn('.token') }],
    ['파일을 읽을 수 없음', () => lock('.token')],
    ['폴더가 링크임', () => { renameSync(folder(), join(env.tmp, 'moved')); symlinkSync(join(env.tmp, 'moved'), folder(), 'junction') }],
  ]

  test.each(obstacles)('일시정지는 토큰 때문에 거절되지 않고 토큰도 그대로다: %s', (_name, block) => {
    active()
    const tokens = KINDS.map((kind) => token(kind))
    block()
    env.works.setStatus(id, 'paused')
    expect(statusOf()).toBe('paused')
    expect(KINDS.map((kind, i) => env.tokens.check(tokens[i]!, kind))).toEqual([id, id])
  })

  test.each([...obstacles, ['파일을 지울 수 없음', () => {}] as [string, () => void]])('보관과 삭제는 파일을 읽거나 지우지 못해도 되고, 남은 토큰은 통하지 않는다: %s', (_name, block) => {
    active()
    const tokens = KINDS.map((kind) => token(kind))
    block()
    disk.removing = (path) => {
      if (path.includes('.token')) throw new Error('EBUSY')
    }
    env.works.setStatus(id, 'archived')
    expect(printed).toHaveBeenCalled()
    env.works.setStatus(id, 'trashed')
    expect([statusOf(), live()]).toEqual(['trashed', []])
    expect(KINDS.map((kind, i) => env.tokens.check(tokens[i]!, kind))).toEqual([undefined, undefined])
  })

  test('다른 이유로 거절한 저장은 토큰을 건드리지 않는다', () => {
    active()
    const hook = token('hook')
    rmSync(file('hook'))
    expect(() => env.works.update(id, 9, def(), files)).toThrow(VersionConflict)
    expect(() => env.tokens.during(id, () => { throw new Error('다른 이유') })).toThrow('다른 이유')
    expect(env.tokens.check(hook, 'hook')).toBe(id)
  })
})

describe('폴더', () => {
  test('.run이 링크면 그 너머에 토큰을 쓰지 않는다', () => {
    env.works.create(def(), files)
    const outside = join(env.tmp, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(env.tmp, '.run'), 'junction')
    expect(() => env.works.setStatus(id, 'active')).toThrow(Refused)
    env.db.prepare(`UPDATE works SET status = 'active' WHERE id = ?`).run(id)
    env.tokens.ensureAll()
    expect(readdirSync(outside)).toEqual([])
  })

  test('토큰이 없거나 맞지 않는 활성 agent 업무를 안다', () => {
    active(AGENT)
    active(AGENT, 'other')
    active(SCRIPT, 'script')
    expect(env.tokens.missing()).toEqual([])
    rmSync(file('hook'))
    writeFileSync(file('bridge', 'other'), 'x')
    expect(env.tokens.missing()).toEqual([id, 'other'].sort())
    env.works.setStatus('other', 'paused')
    expect(env.tokens.missing()).toEqual([id])
    env.tokens.ensureAll()
    expect(env.tokens.missing()).toEqual([])
  })

  test('.run의 업무 폴더가 링크면 쓰지도 지우지도 않는다', () => {
    env.works.create(def(), files)
    const outside = join(env.tmp, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'bridge.token'), '남의 것')
    mkdirSync(join(env.tmp, '.run'))
    symlinkSync(outside, folder(), 'junction')
    expect(() => env.works.setStatus(id, 'active')).toThrow(Refused)
    expect(statusOf()).toBe('draft')
    env.tokens.ensureAll()
    expect(readdirSync(outside)).toEqual(['bridge.token'])
    expect(readFileSync(join(outside, 'bridge.token'), 'utf8')).toBe('남의 것')
  })

  test('업무 폴더가 다른 업무의 폴더로 가는 링크면 그 업무의 토큰을 바꾸지 않는다', () => {
    active(AGENT, 'other')
    const [bridge, hook] = [token('bridge', 'other'), token('hook', 'other')]
    env.works.create(def(), files)
    symlinkSync(folder('other'), folder(), 'junction')
    expect(() => env.works.setStatus(id, 'active')).toThrow(Refused)
    env.tokens.ensureAll()
    expect([env.tokens.check(token('bridge', 'other'), 'bridge'), token('bridge', 'other'), token('hook', 'other')]).toEqual(['other', bridge, hook])
  })

  test('받는 업무 ID는 모두 자기 폴더를 가진다. Windows에서 다른 업무의 폴더나 밖이 되는 ID는 만들 수 없다', () => {
    for (const workId of ['a', '0-1', 'x'.repeat(100)]) {
      active(AGENT, workId)
      expect(env.tokens.check(token('hook', workId), 'hook')).toBe(workId)
    }
    expect(readdirSync(join(env.tmp, '.run'))).toHaveLength(3)
    for (const workId of ['A', '..', '../a', 'a.', 'a/b', 'nul', 'com1', 'x'.repeat(101)]) {
      expect(() => env.works.create(def(AGENT, workId), files), workId).toThrow(InvalidDefinition)
    }
  })

  test('활성이 아닌 업무의 토큰은 폐기 표시가 없어도 통하지 않는다', () => {
    active()
    const old = token('bridge')
    writeTx(env.ctx, () => env.db.prepare("UPDATE works SET status = 'trashed'").run())
    expect(env.tokens.check(old, 'bridge')).toBeUndefined()
  })
})
