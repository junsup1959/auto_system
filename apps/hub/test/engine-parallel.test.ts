import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import type * as Fs from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { LeaseLostError } from '../src/db/lease.ts'
import { type Hub, setupHub } from './fakes.ts'

// 원본을 여는 순간에 붙잡거나 오류를 낸다. 경로에 이 이름이 든 원본만이다.
const disk = vi.hoisted(() => ({
  opened: [] as string[],
  held: new Map<string, Promise<void>>(),
  noSpace: new Set<string>(),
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
  return { ...real, open }
})

let h: Hub
/** 붙잡은 복사를 모두 놓는다. */
let releases: (() => void)[]
beforeEach(() => {
  h = setupHub()
  releases = []
  disk.opened = []
})
afterEach(async () => {
  for (const release of releases) release()
  disk.held.clear()
  disk.noSpace.clear()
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
