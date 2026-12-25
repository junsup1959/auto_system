import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ArtifactStore, resolveInside } from '../src/artifacts/store.ts'

// 2 GiB가 넘는 파일을 통째로 읽으면 나는 오류를 1 MiB에서 낸다.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  const readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    if (fs.statSync(args[0] as string).size > 1024 * 1024) throw Object.assign(new RangeError('File size is greater than 2 GiB'), { code: 'ERR_FS_FILE_TOO_LARGE' })
    return fs.readFileSync(...args)
  }) as typeof fs.readFileSync
  return { ...fs, readFileSync }
})

let tmp: string
let dir: string
let store: ArtifactStore

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'hub 산출물 '))
  dir = join(tmp, '원본 폴더')
  mkdirSync(dir)
  store = new ArtifactStore(join(tmp, '보관 함'))
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function file(name: string, content: string): string {
  writeFileSync(join(dir, name), content)
  return join(dir, name)
}

test('같은 내용은 한 번만 보관하고 한글과 공백 경로를 받는다', () => {
  const a = store.put(file('주간 보고서 1.md', '본문'))
  const b = store.put(file('복사본.md', '본문'))
  expect(b).toEqual(a)
  expect(a.sha256).toMatch(/^[0-9a-f]{64}$/)
  expect(a.size).toBe(Buffer.byteLength('본문'))
  expect(readFileSync(a.path, 'utf8')).toBe('본문')
  expect(readdirSync(join(tmp, '보관 함'))).toEqual([a.sha256])
})

test('보관한 뒤 원본이 바뀌어도 사본은 그대로다', () => {
  const f = file('a.md', '처음')
  const a = store.put(f)
  writeFileSync(f, 'x')
  expect(store.verify(a.sha256)).toBe(true)
  expect(readFileSync(a.path, 'utf8')).toBe('처음')
})

test('사본이 바뀌었거나 없으면 verify가 실패하고, 다시 넣으면 고친다', () => {
  const f = file('a.md', '처음')
  const a = store.put(f)
  writeFileSync(a.path, '망가짐')
  expect(store.verify(a.sha256)).toBe(false)
  store.put(f)
  expect(store.verify(a.sha256)).toBe(true)
  store.remove(a.sha256)
  expect(store.verify(a.sha256)).toBe(false)
  store.remove(a.sha256)
})

test('큰 파일도 메모리에 모두 올리지 않고 보관하고 확인한다', () => {
  const content = Buffer.alloc(2_500_000, 'abcdefg')
  const f = join(dir, 'big')
  writeFileSync(f, content)
  const a = store.put(f)
  expect(a).toMatchObject({ size: content.length, sha256: createHash('sha256').update(content).digest('hex') })
  expect(store.verify(a.sha256)).toBe(true)
  // 마지막 조각만 달라도 알아낸다.
  content[content.length - 1] = 0
  writeFileSync(a.path, content)
  expect(store.verify(a.sha256)).toBe(false)
})

test('원본이 없으면 오류이고 임시 파일이 남지 않는다', () => {
  expect(() => store.put(join(dir, '없음'))).toThrow()
  expect(readdirSync(join(tmp, '보관 함'))).toEqual([])
})

test('해시가 아닌 이름은 지우지 않는다', () => {
  const f = file('a.md', 'x')
  expect(() => store.remove('../원본 폴더/a.md')).toThrow()
  expect(store.verify('../원본 폴더/a.md')).toBe(false)
  expect(readFileSync(f, 'utf8')).toBe('x')
})

test.each(['../a', 'C:/a', 'C:a', '/a', '\\\\srv\\a', 'a/../../b', 'CON', 'a.txt:s', 'a.', ''])(
  '폴더 밖이나 특수 경로 %s 거부',
  (p) => expect(() => resolveInside(dir, p)).toThrow(),
)

test('안쪽 상대 경로는 절대 경로로 돌려준다', () => {
  expect(resolveInside(dir, 'scripts/수집 1.py')).toBe(join(dir, 'scripts', '수집 1.py'))
})

test('junction으로 빠져나가는 경로 거부', () => {
  const outside = join(tmp, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(dir, 'j'), 'junction')
  expect(() => resolveInside(dir, 'j/x')).toThrow()
  expect(() => resolveInside(dir, 'j')).toThrow()
})

test('안쪽을 가리키는 junction은 받고, 끊어진 junction은 거부한다', () => {
  mkdirSync(join(dir, 'real'))
  symlinkSync(join(dir, 'real'), join(dir, 'in'), 'junction')
  expect(resolveInside(dir, 'in/x')).toBe(join(dir, 'in', 'x'))
  symlinkSync(join(tmp, 'gone'), join(dir, 'dead'), 'junction')
  expect(() => resolveInside(dir, 'dead/x')).toThrow()
})
