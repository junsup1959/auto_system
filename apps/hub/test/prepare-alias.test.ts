import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { type Hub, setupHub } from './fakes.ts'

// realpath가 풀지 못하는 다른 이름(\\localhost\C$ 등)을 흉내 낸다. 겹침 검사가 작업 공간을 알아보지 못한다.
let calls = 0
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  realpath: async () => `C:/이름-${calls++}`,
}))

let h: Hub
beforeEach(() => { h = setupHub() })
afterEach(() => h.close())

test('겹침 검사가 알아보지 못한 작업 공간을 입력으로 써도 복사가 끝난다', async () => {
  const own = join(h.dirs.workspaces, 'w')
  mkdirSync(join(own, '빈 폴더'), { recursive: true })
  writeFileSync(join(own, '자료.txt'), '1')
  h.start(`id: w
name: 시험
project: p
type: document
lifetime: once
dataPolicy: external_ok
inputs: [{ id: all, kind: folder, path: '${h.dirs.workspaces}', mode: read }]
steps:
  - { id: a, kind: script, run: a.py }
`)
  await h.tick()
  expect(calls).toBeGreaterThan(0)
  expect(h.run()).toBe('running')
  // 복사를 시작하기 전에 있던 것만 들어간다.
  const copied = readdirSync(join(h.runDir('w'), 'in', 'all'), { recursive: true }).sort()
  expect(copied).toEqual(['w', join('w', 'runs'), join('w', '빈 폴더'), join('w', '자료.txt')].sort())
  expect(h.events('runs.prepared')[0].inputs[0].files).toMatchObject([{ path: 'w/자료.txt' }])
}, 3000)
