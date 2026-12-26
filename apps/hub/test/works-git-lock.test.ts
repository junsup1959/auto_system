import { execFileSync } from 'node:child_process'
import { existsSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { eventsAfter } from '../src/db/events.ts'
import { files, id, setup, yaml } from './works-fixtures.ts'

/** 잠금이 오래되기를 기다리는 일. 시험이 끝낸다. */
const waits = vi.hoisted(() => [] as { ms: number; end: () => void }[])
vi.mock('node:timers/promises', async (original) => ({
  ...(await original<typeof import('node:timers/promises')>()),
  setTimeout: (ms: number, _: undefined, { signal }: { signal: AbortSignal }) =>
    new Promise<void>((end, stop) => {
      if (signal.aborted) return stop(signal.reason)
      signal.addEventListener('abort', () => stop(signal.reason))
      waits.push({ ms, end })
    }),
}))
const waiting = async () => { while (waits.length === 0) await setImmediate() }

// 실제 git으로 남은 잠금을 다룬다. 오래 걸려 works-git.test.ts와 파일을 나눈다.
let env: ReturnType<typeof setup>

/** git 프로세스를 여러 번 띄우므로 PC가 바쁘면 기본 제한(5초)을 넘는다. */
const GIT_LIMIT = 30_000

beforeEach(() => {
  waits.length = 0
  env = setup()
})
afterEach(async () => {
  await env.works.stop()
  env.close()
})

const git = (...args: string[]) => execFileSync('git', args, { cwd: env.dirs.works, encoding: 'utf8' }).trim()
const gitFailed = () => eventsAfter(env.db, 0).filter((e) => e.type === 'works.git_failed')

/** 커밋하다 죽은 git이 남긴 잠금. age초 전에 만들었다. */
function lock(age: number, name = 'index.lock'): string {
  const path = join(env.dirs.works, '.git', name)
  writeFileSync(path, '')
  const at = Date.now() / 1000 - age
  utimesSync(path, at, at)
  return path
}

test.each(['index.lock', 'HEAD.lock', 'refs/heads/master.lock'])('죽은 git이 남긴 오래된 %s는 지우고 커밋한다', async (name) => {
  env.works.create(yaml(), files)
  await env.works.settled()
  git('branch', '-m', 'master')
  const path = lock(31, name)
  env.works.update(id, 1, yaml({ name: '둘' }), files)
  await env.works.settled()
  expect(gitFailed()).toEqual([])
  expect(existsSync(path)).toBe(false)
  expect(git('show', `HEAD:${id}/work.yaml`)).toContain('name: 둘')
}, GIT_LIMIT)

test('Hub가 뜰 때의 맞추기도 남은 잠금을 지우고 커밋한다', async () => {
  env.works.create(yaml(), files)
  await env.works.settled()
  lock(31)
  writeFileSync(join(env.dirs.works, id, 'work.yaml'), '도중에 꺼졌다')
  await env.works.reconcile()
  expect(gitFailed()).toEqual([])
  expect(git('status', '--porcelain')).toBe('')
}, GIT_LIMIT)

test('새 잠금은 30초가 될 때까지 기다렸다 지우고, 그동안 저장을 막지 않는다', async () => {
  env.works.create(yaml(), files)
  await env.works.settled()
  const path = lock(10)
  env.works.update(id, 1, yaml({ name: '둘' }), files)
  await waiting()
  expect(waits[0]!.ms).toBeGreaterThan(0)
  expect(waits[0]!.ms).toBeLessThanOrEqual(20_000)
  expect(env.works.update(id, 2, yaml({ name: '셋' }), files)).toBe(3)
  expect(existsSync(path)).toBe(true)
  waits[0]!.end()
  await env.works.settled()
  expect([gitFailed(), existsSync(path), waits.length]).toEqual([[], false, 1])
  expect(git('show', `HEAD:${id}/work.yaml`)).toContain('name: 셋')
}, GIT_LIMIT)

test('기다리는 사이에 다른 git이 새로 만든 잠금은 지우지 않는다', async () => {
  env.works.create(yaml(), files)
  await env.works.settled()
  const path = lock(10)
  env.works.update(id, 1, yaml({ name: '둘' }), files)
  await waiting()
  lock(0)
  waits[0]!.end()
  await env.works.settled()
  expect([gitFailed().length, existsSync(path)]).toEqual([1, true])
}, GIT_LIMIT)

test('stop은 잠금을 기다리지 않고, 잠금은 그대로 두고 실패를 남긴다', async () => {
  env.works.create(yaml(), files)
  await env.works.settled()
  const path = lock(0)
  env.works.update(id, 1, yaml({ name: '둘' }), files)
  await waiting()
  await env.works.stop()
  expect([gitFailed().length, existsSync(path)]).toEqual([1, true])
}, GIT_LIMIT)
