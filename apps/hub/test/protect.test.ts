import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { protectFolder } from '../src/session/protect.ts'

let tmp: string
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'hub 권한 '))
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

/** 권한 하나가 한 줄이다. 계정의 이름은 Windows의 언어에 따라 다르다. */
const rights = (path: string): string[] =>
  [...execFileSync('icacls.exe', [path], { encoding: 'latin1' }).matchAll(/:((?:\([A-Z,]+\))+)/g)].map(([, right]) => right!)

test('폴더를 세 계정만 열 수 있게 하고, 이미 있던 파일과 새 파일에도 적용된다. 다시 해도 같다', async () => {
  const dir = join(tmp, '.run')
  mkdirSync(join(dir, 'w'), { recursive: true })
  const old = join(dir, 'w', 'old.token')
  writeFileSync(old, 'old')
  execFileSync('icacls.exe', [tmp, '/grant', '*S-1-5-32-545:(OI)(CI)R'])
  expect(rights(old).length).toBeGreaterThan(3)
  for (let i = 0; i < 2; i++) {
    await protectFolder(dir)
    expect(rights(dir)).toEqual(Array(3).fill('(OI)(CI)(F)'))
    expect(rights(old)).toEqual(Array(3).fill('(I)(F)'))
  }
  const added = join(dir, 'w', 'new.token')
  writeFileSync(added, 'new')
  expect(rights(added)).toEqual(Array(3).fill('(I)(F)'))
  expect([readFileSync(old, 'utf8'), readFileSync(added, 'utf8')]).toEqual(['old', 'new'])
})

test('없는 폴더는 만들고, 링크면 다른 곳의 권한을 바꾸지 않고 거절한다', async () => {
  await protectFolder(join(tmp, 'new', '.run'))
  expect(rights(join(tmp, 'new', '.run'))).toHaveLength(3)
  const other = join(tmp, 'other')
  mkdirSync(other)
  const before = rights(other)
  symlinkSync(other, join(tmp, 'link'), 'junction')
  await expect(protectFolder(join(tmp, 'link'))).rejects.toThrow('링크')
  expect(rights(other)).toEqual(before)
})
