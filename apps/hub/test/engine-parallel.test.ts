import type * as FsSync from 'node:fs'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import type * as Fs from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { LeaseLostError } from '../src/db/lease.ts'
import { removeLeftovers } from '../src/engine/prepare.ts'
import { type Hub, type HubOptions, setupHub } from './fakes.ts'

// 원본을 여는 순간에 붙잡거나 오류를 낸다. 경로에 이 이름이 든 원본만이다.
const disk = vi.hoisted(() => ({
  opened: [] as string[],
  held: new Map<string, Promise<void>>(),
  noSpace: new Set<string>(),
  /** 남은 임시 폴더를 지우는 데 더 걸리는 시간(ms) */
  slowCleanup: 0,
  /** 있는 것을 지우기 시작한 횟수 */
  removing: 0,
  /** 이름에 이 글이 든 것은 지우지 못한다. */
  stuck: undefined as string | undefined,
  /** 실행 폴더의 이름을 바꾸려 한 횟수와, 있으면 그때 내는 오류 */
  renames: 0,
  renameError: undefined as string | undefined,
}))
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof Fs>()
  const open = async (path: string, flags: string) => {
    if (flags === 'r') {
      disk.opened.push(path)
      for (const [name, until] of disk.held) if (path.includes(name)) await until
    } else {
      for (const name of disk.noSpace) if (path.includes(name)) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
    }
    return real.open(path, flags)
  }
  const rm: typeof real.rm = async (path, options) => {
    if (disk.stuck && String(path).includes(disk.stuck) && existsSync(path)) throw new Error(`EBUSY ${disk.stuck}`)
    if (existsSync(path)) disk.removing++
    if (disk.slowCleanup > 0 && String(path).includes('.tmp-') && existsSync(path)) await setTimeout(disk.slowCleanup)
    return real.rm(path, options)
  }
  return { ...real, open, rm }
})
vi.mock('node:fs', async (original) => {
  const real = await original<typeof FsSync>()
  const renameSync: typeof real.renameSync = (from, to) => {
    if (/[\\/]runs[\\/]\.tmp-/.test(String(from))) {
      disk.renames++
      if (disk.renameError) throw Object.assign(new Error(disk.renameError), { code: disk.renameError, syscall: 'rename' })
    }
    real.renameSync(from, to)
  }
  return { ...real, renameSync }
})

/** 끝나지 않는 읽기를 기다리는 시간의 상한. 정리가 끝난 것을 보는 시험에 쓰면, PC가 바쁠 때 지우기 전에 보게 된다. */
const STOP_MS = 50

let h: Hub
/** 실행마다 난 오류를 받은 순서대로. 받는 곳을 정한 시험에서만 쓴다. */
let reported: [string | undefined, string][]
/** 붙잡은 복사를 모두 놓는다. */
let releases: (() => void)[]
beforeEach(() => {
  h = setupHub()
  reported = []
  releases = []
  disk.opened = []
  disk.renames = 0
  disk.removing = 0
})
afterEach(async () => {
  for (const release of releases) release()
  disk.held.clear()
  disk.noSpace.clear()
  disk.slowCleanup = 0
  disk.stuck = undefined
  disk.renameError = undefined
  await h.tick().catch(() => {})
  await h.works.settled()
  h.close()
})

function hold(name: string): () => void {
  const { promise, resolve } = Promise.withResolvers<void>()
  disk.held.set(name, promise)
  releases.push(resolve)
  return resolve
}

const work = (id: string, inputs: string[] = []) => `id: ${id}
name: 시험
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
inputs: [${inputs.map((path, i) => `{ id: in${i}, kind: folder, path: '${path}', mode: read }`).join(', ')}]
steps:
  - { id: a, kind: script, run: a.py }
`
/** 파일이 하나 든 원본 폴더 */
function source(name: string): string {
  const dir = join(h.tmp, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${name}.txt`), name)
  return dir
}
const until = async (ok: () => boolean) => { while (!ok()) await setImmediate() }
const opens = (name: string) => disk.opened.filter((path) => path.endsWith(`${name}.txt`)).length
const runsOf = (workId: string) => join(h.dirs.workspaces, workId, 'runs')
function reopen(options: HubOptions): void {
  h.close()
  h = setupHub(options)
}
/** 실행의 오류를 바로 받는다. */
const reporting: HubOptions = { onRunError: (id, error) => void reported.push([id, String(error)]) }
const loseLease = () => h.db.prepare("UPDATE leases SET holder = 'other', epoch = epoch + 1").run()

test('한 업무의 입력 복사가 끝나지 않아도 다른 업무의 스크립트가 시작되고 끝난다', async () => {
  const release = hold('slow')
  const slow = h.start(work('slow', [source('slow')]))
  const quick = h.start(work('quick', [source('fast')]))
  let ended = false
  const tick = h.tick().then(() => { ended = true })
  await until(() => h.runner.started.length === 1)
  expect([h.run(slow), h.run(quick)]).toEqual(['queued', 'running'])

  h.runner.finish(0)
  void h.tick()
  await until(() => h.run(quick) === 'succeeded')

  // 복사 중에 새로 생긴 일도 바로 한다. 같은 복사를 또 시작하지는 않는다.
  const late = h.start(work('late'))
  void h.tick()
  await until(() => h.run(late) === 'running')
  expect([h.run(slow), opens('slow'), ended]).toEqual(['queued', 1, false])

  release()
  await tick
  expect(h.run(slow)).toBe('running')
  expect(readFileSync(join(h.runDir('slow', slow), 'in', 'in0', 'slow.txt'), 'utf8')).toBe('slow')
  expect(opens('slow')).toBe(1)
})

test('같은 업무의 다음 실행은 앞 실행의 복사를 기다린다', async () => {
  const release = hold('slow')
  const first = h.start(work('w', [source('slow')]))
  const tick = h.tick()
  await until(() => opens('slow') === 1)
  // 시계가 뒤로 가 나중에 만든 실행이 먼저로 보여도 둘을 함께 준비하지 않는다.
  const second = h.startRun('w')
  h.db.prepare('UPDATE runs SET created_at = created_at - 1 WHERE id = ?').run(second)
  const other = h.start(work('other'))
  void h.tick()
  await until(() => h.run(other) === 'running')
  expect(opens('slow')).toBe(1)
  release()
  await tick
  expect([h.run(first), h.run(second)]).toEqual(['running', 'queued'])
})

test('복사 중에 취소하면 남은 파일을 복사하지 않고 임시 폴더도 남기지 않는다', async () => {
  const release = hold('slow')
  const run = h.start(work('w', [source('slow'), source('next')]))
  const tick = h.tick()
  await until(() => opens('slow') === 1)
  expect(readdirSync(runsOf('w'))).toHaveLength(1)
  await h.engine.cancelRun(run, '그만')
  release()
  await tick
  expect([h.run(run), opens('next')]).toEqual(['cancelled', 0])
  expect(readdirSync(runsOf('w'))).toEqual([])
  expect(h.events('runs.prepared')).toEqual([])
})

test('취소한 실행의 복사가 늦게 끝나도 영구 삭제한 폴더를 다시 만들지 않는다', async () => {
  const release = hold('slow')
  const run = h.start(work('w', [source('slow'), source('next')]))
  const tick = h.tick()
  await until(() => opens('slow') === 1)
  await h.engine.cancelRun(run, '그만')
  h.works.setStatus('w', 'archived')
  h.works.setStatus('w', 'trashed')
  expect(await h.works.purge('w')).toEqual({ remaining: [] })
  release()
  await tick
  expect(existsSync(join(h.dirs.workspaces, 'w'))).toBe(false)
})

test('복사를 멈춘 사이에 일시정지했다 다시 켜면 처음부터 다시 복사한다', async () => {
  const release = hold('slow')
  const run = h.start(work('w', [source('slow'), source('next')]))
  const tick = h.tick()
  await until(() => opens('slow') === 1)
  h.works.setStatus('w', 'paused')
  release()
  await tick
  expect([h.run(run), opens('next'), readdirSync(runsOf('w'))]).toEqual(['queued', 0, []])
  h.works.setStatus('w', 'active')
  await h.tick()
  expect([h.run(run), opens('slow'), opens('next')]).toEqual(['running', 2, 1])
})

test('한 복사의 오류는 다른 실행을 막지 않고, 다음 tick이 다시 복사한다', async () => {
  const release = hold('slow')
  disk.noSpace.add('full.txt')
  const bad = h.start(work('bad', [source('full')]))
  const slow = h.start(work('slow', [source('slow')]))
  const tick = h.tick()
  const failed = expect(tick).rejects.toThrow('ENOSPC')
  await until(() => opens('full') === 1 && opens('slow') === 1)
  release()
  await failed
  // 다른 복사가 끝나서 다시 볼 때는 실패한 복사를 되풀이하지 않는다.
  expect([h.run(bad), h.run(slow), opens('full')]).toEqual(['queued', 'running', 1])

  disk.noSpace.clear()
  await h.tick()
  expect([h.run(bad), opens('full')]).toEqual(['running', 2])
})

test('복사하는 동안 lease를 잃으면 남은 복사를 멈추고 LeaseLostError로 끝난다', async () => {
  disk.slowCleanup = STOP_MS * 2
  const release = hold('slow')
  const run = h.start(work('w', [source('slow'), source('next')]))
  const tick = expect(h.tick()).rejects.toThrow(LeaseLostError)
  await until(() => opens('slow') === 1)
  loseLease()
  // 새 tick이 먼저 알아채도, 하던 복사를 정리한 뒤에 끝난다.
  void h.tick().catch(() => {})
  release()
  await tick
  expect([h.run(run), opens('next'), readdirSync(runsOf('w'))]).toEqual(['queued', 0, []])
})

test('준비하지 않고 이어 간 실행의 복사도 다른 업무를 막지 않고 한 번만 한다', async () => {
  const release = hold('slow')
  const run = h.start(work('w', [source('slow')]))
  const definition = h.db.prepare("SELECT definition FROM work_versions WHERE work_id = 'w'").pluck().get()
  h.db.prepare("UPDATE work_versions SET definition = 'x: ['").run()
  await h.tick()
  expect(h.run(run)).toBe('needs_check')
  h.db.prepare('UPDATE work_versions SET definition = ?').run(definition)
  h.engine.resumeRun(run)

  const tick = h.tick()
  await until(() => opens('slow') === 1)
  const other = h.start(work('other'))
  void h.tick()
  await until(() => h.run(other) === 'running')
  expect(h.step('a', run)).toBe('pending')
  release()
  await tick
  expect([h.step('a', run), opens('slow')]).toEqual(['running', 1])
})

test('새 tick이 없어도 하던 복사가 lease를 잃은 것을 알아채고 멈춘다', async () => {
  const release = hold('slow')
  const run = h.start(work('w', [source('slow'), source('next')]))
  const tick = expect(h.tick()).rejects.toThrow(LeaseLostError)
  await until(() => opens('slow') === 1)
  loseLease()
  release()
  await tick
  expect([h.run(run), opens('next'), readdirSync(runsOf('w'))]).toEqual(['queued', 0, []])
})

test('입력 복사는 한 번에 2개까지 하고, 하나가 끝나면 다음 것을 시작한다', async () => {
  const names = ['s1', 's2', 's3', 's4']
  const free = names.map(hold)
  const runs = names.map((name) => h.start(work(name, [source(name)])))
  const tick = h.tick()
  await until(() => opens('s2') === 1)
  // 입력이 없는 업무는 자리를 쓰지 않는다.
  const other = h.start(work('other'))
  void h.tick()
  await until(() => h.run(other) === 'running')
  expect(names.map(opens)).toEqual([1, 1, 0, 0])
  free[1]!()
  await until(() => opens('s3') === 1)
  expect(names.map(opens)).toEqual([1, 1, 1, 0])
  for (const release of free) release()
  await tick
  expect(runs.map((id) => h.run(id))).toEqual(names.map(() => 'running'))
  expect(names.map(opens)).toEqual([1, 1, 1, 1])
})

test('한 실행의 오류는 다른 복사가 끝나지 않아도 바로 알리고 tick은 거부하지 않는다', async () => {
  reopen(reporting)
  const release = hold('slow')
  disk.noSpace.add('full.txt')
  h.start(work('slow', [source('slow')]))
  const bad = h.start(work('bad', [source('full')]))
  const broken = h.start(work('broken'))
  // 실행 폴더를 만들 자리에 파일이 있다.
  mkdirSync(h.dirs.workspaces, { recursive: true })
  writeFileSync(join(h.dirs.workspaces, 'broken'), '')
  const tick = h.tick()
  await until(() => reported.length === 2)
  expect(reported.map(([id]) => id).sort()).toEqual([bad, broken].sort())
  expect(reported.find(([id]) => id === bad)![1]).toContain('ENOSPC')
  release()
  await tick
})

test('stop은 하던 복사를 멈추고, 그 뒤의 tick은 아무것도 시작하지 않는다', async () => {
  disk.slowCleanup = STOP_MS * 2
  const release = hold('slow')
  const run = h.start(work('w', [source('slow'), source('next')]))
  const tick = h.tick()
  await until(() => opens('slow') === 1)
  const stopped = h.engine.stop()
  release()
  await stopped
  await tick
  expect([h.run(run), opens('next'), readdirSync(runsOf('w'))]).toEqual(['queued', 0, []])
  expect(await stopped).toEqual([])

  const later = h.start(work('later'))
  await h.tick()
  expect([h.run(later), h.runner.started]).toEqual(['queued', []])
})

test('stop은 끝나지 않는 읽기를 끝없이 기다리지 않고, 늦게 끝난 읽기는 닫은 DB를 쓰지 않는다', async () => {
  reopen({ ...reporting, stopMs: STOP_MS })
  const release = hold('slow')
  const run = h.start(work('w', [source('slow'), source('next')]))
  let ended = false
  void h.tick().then(() => { ended = true })
  await until(() => opens('slow') === 1)
  expect(await h.engine.stop()).toEqual([{ runId: run, doing: '입력 복사' }])
  h.db.close()
  release()
  await until(() => ended && readdirSync(runsOf('w')).length === 0)
  expect([opens('next'), reported]).toEqual([0, []])
})

test('stop은 진행 중인 단계만 마치고 다음 단계와 다른 실행을 시작하지 않는다', async () => {
  const first = h.start(work('first'))
  const second = h.start(work('second'))
  const { promise, resolve } = Promise.withResolvers<void>()
  const start = h.runner.start.bind(h.runner)
  let asked = 0
  h.runner.start = async (spec) => {
    asked++
    await promise
    await start(spec)
  }
  const tick = h.tick()
  await until(() => asked === 1)
  const stopped = h.engine.stop()
  resolve()
  await Promise.all([stopped, tick])
  expect([asked, h.run(first), h.run(second)]).toEqual([1, 'running', 'queued'])
})

test('엔진의 오류는 하던 복사를 모두 기다리지 않고 멈춘 뒤 알리고, 다음 tick이 처음부터 다시 한다', async () => {
  reopen({ stopMs: STOP_MS })
  const release = hold('slow')
  const run = h.start(work('w', [source('slow'), source('next')]))
  const tick = h.tick()
  await until(() => opens('slow') === 1)
  h.db.exec('ALTER TABLE effects RENAME TO effects_away')
  const failed = expect(h.tick()).rejects.toThrow('effects')
  void tick.catch(() => {})
  // 읽기가 끝나지 않아도 알린다.
  await failed
  release()
  await until(() => readdirSync(runsOf('w')).length === 0)
  expect(opens('next')).toBe(0)

  h.db.exec('ALTER TABLE effects_away RENAME TO effects')
  await h.tick()
  expect([h.run(run), opens('next')]).toEqual(['running', 1])
})

test('stop이 기다리다 만 단계의 실행과 종류를 알린다', async () => {
  reopen({ stopMs: STOP_MS })
  const run = h.start(work('w'))
  const { promise, resolve } = Promise.withResolvers<void>()
  let asked = false
  h.runner.start = async () => {
    asked = true
    await promise
  }
  const tick = h.tick()
  await until(() => asked)
  expect(await h.engine.stop()).toEqual([{ runId: run, doing: 'script' }])
  resolve()
  await tick
})

/** 다 복사한 임시 폴더의 파일을 다른 프로그램처럼 열어 둔다. Windows는 그동안 폴더의 이름을 바꾸지 못한다. */
async function lockPrepared(): Promise<{ run: string; tick: Promise<void>; unlock: () => void }> {
  const release = hold('next')
  const run = h.start(work('w', [source('slow'), source('next')]))
  const tick = h.tick()
  tick.catch(() => {})
  await until(() => opens('next') === 1)
  const [temp] = readdirSync(runsOf('w'))
  const fd = openSync(join(runsOf('w'), temp!, 'in', 'in0', 'slow.txt'), 'r')
  release()
  await until(() => disk.renames > 0)
  return { run, tick, unlock: () => closeSync(fd) }
}

test('다른 프로그램이 잠깐 연 실행 폴더는 다시 복사하지 않고 풀린 뒤에 준비를 마친다', async () => {
  const { run, tick, unlock } = await lockPrepared()
  expect([h.run(run), h.events('runs.prepared')]).toEqual(['queued', []])
  unlock()
  await tick
  expect([h.run(run), opens('slow'), h.events('runs.prepared').length, readdirSync(runsOf('w'))]).toEqual(['running', 1, 1, [run]])
})

test('폴더가 풀리기를 기다리는 사이에 lease를 잃거나 취소하면 이름을 바꾸지 않는다', async () => {
  const cancelled = await lockPrepared()
  await h.engine.cancelRun(cancelled.run, '그만')
  cancelled.unlock()
  await cancelled.tick
  expect([h.run(cancelled.run), readdirSync(runsOf('w'))]).toEqual(['cancelled', []])

  reopen({})
  disk.opened = []
  disk.renames = 0
  const lost = await lockPrepared()
  loseLease()
  lost.unlock()
  await expect(lost.tick).rejects.toThrow(LeaseLostError)
  expect([h.run(lost.run), readdirSync(runsOf('w')), h.events('runs.prepared')]).toEqual(['queued', [], []])
})

test('계속 잠긴 폴더는 정한 횟수만 다시 하고 오류로 알리며, 실행은 queued로 남아 다음 tick이 다시 한다', async () => {
  disk.renameError = 'EPERM'
  const run = h.start(work('w', [source('slow')]))
  await expect(h.tick()).rejects.toThrow('EPERM')
  expect([h.run(run), disk.renames, h.events('runs.prepared'), readdirSync(runsOf('w'))]).toEqual(['queued', 11, [], []])
  disk.renameError = undefined
  await h.tick()
  expect(h.run(run)).toBe('running')
})

test('잠긴 것이 아닌 이름 바꾸기 오류는 되풀이하지 않는다', async () => {
  disk.renameError = 'ENOSPC'
  const run = h.start(work('w', [source('slow')]))
  await expect(h.tick()).rejects.toThrow('ENOSPC')
  expect([h.run(run), disk.renames]).toEqual(['queued', 1])
})

/** 앞의 Hub가 복사하다 꺼져 남긴 폴더 */
function leave(workId: string, runId: string, epoch = 1): string {
  const name = `.tmp-${runId}-${epoch}`
  mkdirSync(join(runsOf(workId), name, 'in'), { recursive: true })
  writeFileSync(join(runsOf(workId), name, 'in', 'a.txt'), '1')
  return name
}
const clean = (stop = new AbortController().signal) => removeLeftovers(h.ctx, h.dirs.workspaces, stop)

test('복사하다 꺼진 뒤 취소한 실행의 임시 폴더를 지우고, 끝나지 않은 실행의 것과 다른 이름은 둔다', async () => {
  const run = h.start(work('w'))
  const live = h.start(work('live'))
  leave('w', run)
  const kept = [leave('live', live), leave('live', run)].sort()
  for (const name of ['.tmp-메모', `.tmp-${run}-`, `.tmp-${run}-x`, run]) mkdirSync(join(runsOf('w'), name))
  h.restart()
  await h.engine.cancelRun(run, '그만')
  await clean()
  expect(readdirSync(runsOf('w')).sort()).toEqual(['.tmp-메모', `.tmp-${run}-`, `.tmp-${run}-x`, run].sort())
  expect(readdirSync(runsOf('live')).sort()).toEqual(kept)
})

test('취소했어도 아직 멈추지 않은 복사의 임시 폴더는 건드리지 않는다', async () => {
  const release = hold('slow')
  const run = h.start(work('w', [source('slow'), source('next')]))
  const tick = h.tick()
  await until(() => opens('slow') === 1)
  await h.engine.cancelRun(run, '그만')
  await clean()
  expect(readdirSync(runsOf('w'))).toEqual([`.tmp-${run}-1`])
  release()
  await tick
  expect(readdirSync(runsOf('w'))).toEqual([])
})

test('링크인 임시 폴더와 실행 폴더는 따라가지 않는다', async () => {
  const a = h.start(work('a'))
  const b = h.start(work('b'))
  const outside = source('밖')
  mkdirSync(runsOf('a'), { recursive: true })
  symlinkSync(outside, join(runsOf('a'), `.tmp-${a}-1`), 'junction')
  mkdirSync(join(outside, `.tmp-${b}-1`))
  mkdirSync(join(h.dirs.workspaces, 'b'), { recursive: true })
  symlinkSync(outside, runsOf('b'), 'junction')
  h.restart()
  for (const run of [a, b]) await h.engine.cancelRun(run, '그만')
  await clean()
  expect(readdirSync(outside).sort()).toEqual([`.tmp-${b}-1`, '밖.txt'].sort())
  expect(readdirSync(runsOf('a'))).toEqual([`.tmp-${a}-1`])
})

test('하나를 지우지 못해도 나머지를 지운 뒤 알리고, lease를 잃었으면 지우지 않는다', async () => {
  const runs = ['a', 'b', 'c'].map((id) => h.start(work(id)))
  const names = ['a', 'b', 'c'].map((id, i) => leave(id, runs[i]!))
  h.restart()
  for (const run of runs) await h.engine.cancelRun(run, '그만')
  disk.stuck = names[0]
  await expect(clean()).rejects.toThrow('EBUSY')
  expect(['a', 'b', 'c'].map((id) => readdirSync(runsOf(id)).length)).toEqual([1, 0, 0])
  disk.stuck = undefined
  loseLease()
  await expect(clean()).rejects.toThrow(LeaseLostError)
  expect(readdirSync(runsOf('a'))).toEqual([names[0]])
})

test('Hub를 닫으면 하던 삭제만 마치고 다음 폴더로 넘어가지 않는다', async () => {
  const runs = ['a', 'b'].map((id) => h.start(work(id)))
  ;['a', 'b'].forEach((id, i) => leave(id, runs[i]!))
  h.restart()
  for (const run of runs) await h.engine.cancelRun(run, '그만')
  disk.slowCleanup = 1
  const stop = new AbortController()
  const cleaning = clean(stop.signal)
  await until(() => disk.removing > 0)
  stop.abort()
  await cleaning
  expect(['a', 'b'].map((id) => readdirSync(runsOf(id)).length)).toEqual([0, 1])
})

test('임시 폴더까지 지우지 못해도 준비하지 못한 이유를 알리고, 지우지 못한 것은 기록한다', async () => {
  const logged: unknown[] = []
  h.ctx.log = (what, error) => void logged.push([what, String(error)])
  const run = h.start(work('w', [source('slow')]))
  disk.renameError = 'EPERM'
  disk.stuck = '.tmp-'
  await expect(h.tick()).rejects.toThrow('EPERM')
  expect(logged).toEqual([[expect.stringContaining(run), 'Error: EBUSY .tmp-']])
})
