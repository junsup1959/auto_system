import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { eventsAfter } from '../src/db/events.ts'
import { commitAll } from '../src/works/git.ts'
import { files, id, setup, yaml } from './works-fixtures.ts'

// 실제 git을 쓰는 테스트만 모은다. 나머지는 느려지지 않게 stub을 쓴다.
let env: ReturnType<typeof setup>

/** git 프로세스를 여러 번 띄우므로 PC가 바쁘면 기본 제한(5초)을 넘는다. */
const GIT_LIMIT = 30_000

beforeEach(() => {
  env = setup()
})
afterEach(async () => {
  await env.works.stop()
  env.close()
})

const git = (...args: string[]) => execFileSync('git', args, { cwd: env.dirs.works, encoding: 'utf8' }).trim()
const gitFailed = () => eventsAfter(env.db, 0).filter((e) => e.type === 'works.git_failed')

test('저장은 hub 작성자로 커밋하고, 뺀 파일과 영구 삭제도 커밋한다', async () => {
  env.works.create(yaml(), files)
  await env.works.settled()
  expect(git('log', '--format=%an <%ae>')).toBe('hub <hub@localhost>')
  env.works.update(id, 1, yaml(), { 'scripts/collect.py': 'print(2)\n' })
  await env.works.settled()
  expect(git('status', '--porcelain')).toBe('')
  expect(git('ls-files')).toBe(`${id}/scripts/collect.py\n${id}/work.yaml`)
  env.works.setStatus(id, 'trashed')
  await env.works.purge(id)
  await env.works.settled()
  expect(git('status', '--porcelain')).toBe('')
  expect(git('ls-files')).toBe('')
}, GIT_LIMIT)

test('git 커밋에 실패해도 저장하고, 다음 저장 때 함께 커밋한다', async () => {
  env.works.create(yaml(), files)
  await env.works.settled()
  const head = join(env.dirs.works, '.git', 'HEAD')
  renameSync(head, `${head}.없음`)
  expect(env.works.update(id, 1, yaml({ name: '둘' }), files)).toBe(2)
  await env.works.settled()
  expect(gitFailed()).toHaveLength(1)
  renameSync(`${head}.없음`, head)
  env.works.create(yaml({ id: 'other' }), files)
  await env.works.settled()
  expect(git('status', '--porcelain')).toBe('')
  expect(git('show', `HEAD:${id}/work.yaml`)).toContain('name: 둘')
}, GIT_LIMIT)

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
  const path = lock(28)
  env.works.update(id, 1, yaml({ name: '둘' }), files)
  let settled = false
  const done = env.works.settled().then(() => { settled = true })
  // 잠금을 만난 뒤에도 저장은 바로 돌아온다.
  await setTimeout(1000)
  expect(env.works.update(id, 2, yaml({ name: '셋' }), files)).toBe(3)
  expect([settled, existsSync(path)]).toEqual([false, true])
  await done
  expect([gitFailed(), existsSync(path)]).toEqual([[], false])
  expect(git('show', `HEAD:${id}/work.yaml`)).toContain('name: 셋')
}, GIT_LIMIT)

test('기다리는 사이에 다른 git이 새로 만든 잠금은 지우지 않는다', async () => {
  env.works.create(yaml(), files)
  await env.works.settled()
  lock(29)
  env.works.update(id, 1, yaml({ name: '둘' }), files)
  await setTimeout(500)
  const path = lock(0)
  await env.works.settled()
  expect([gitFailed().length, existsSync(path)]).toEqual([1, true])
}, GIT_LIMIT)

test('stop은 잠금을 기다리지 않고, 잠금은 그대로 두고 실패를 남긴다', async () => {
  env.works.create(yaml(), files)
  await env.works.settled()
  const path = lock(0)
  env.works.update(id, 1, yaml({ name: '둘' }), files)
  await setTimeout(500)
  const at = Date.now()
  await env.works.stop()
  expect(Date.now() - at).toBeLessThan(5000)
  expect([gitFailed().length, existsSync(path)]).toEqual([1, true])
}, GIT_LIMIT)

test('works 저장소의 hook은 실행하지 않는다', async () => {
  env.works.create(yaml(), files)
  await env.works.settled()
  writeFileSync(join(env.dirs.works, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  env.works.update(id, 1, yaml({ name: '둘' }), files)
  await env.works.settled()
  expect(gitFailed()).toEqual([])
  expect(git('show', `HEAD:${id}/work.yaml`)).toContain('name: 둘')
}, GIT_LIMIT)

test('뺀 폴더는 커밋하지 않고 마지막 커밋의 내용을 남긴다', async () => {
  const dir = env.dirs.works
  for (const name of ['a', 'b']) {
    mkdirSync(join(dir, name), { recursive: true })
    writeFileSync(join(dir, name, 'f'), '1')
  }
  await commitAll(dir, '처음', [])
  writeFileSync(join(dir, 'a', 'f'), '일부')
  writeFileSync(join(dir, 'b', 'f'), '2')
  await commitAll(dir, '둘', ['a'])
  expect(git('show', 'HEAD:a/f')).toBe('1')
  expect(git('show', 'HEAD:b/f')).toBe('2')
  await commitAll(dir, '바뀐 것 없음', ['a'])
  expect(git('log', '--format=%s')).toBe('둘\n처음')
}, GIT_LIMIT)
