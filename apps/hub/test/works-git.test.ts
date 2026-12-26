import { execFileSync } from 'node:child_process'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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
  await env.works.settled()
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
