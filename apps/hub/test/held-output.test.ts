// 다른 프로그램이 삭제 공유 없이 연 이전 산출물. Node는 그렇게 열 수 없어 PowerShell로 연다.
import { type ChildProcess, spawn } from 'node:child_process'
import type * as Fs from 'node:fs'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { type Hub, setupHub } from './fakes.ts'
import { until } from './processes.ts'

/** 지우지 못한 오류마다 부른다. */
const disk = vi.hoisted(() => ({ refused: undefined as ((path: string, code: string) => void) | undefined }))
vi.mock('node:fs', async (original) => {
  const real = await original<typeof Fs>()
  const rmSync: typeof real.rmSync = (path, options) => {
    try {
      real.rmSync(path, options)
    } catch (error) {
      disk.refused?.(String(path), (error as NodeJS.ErrnoException).code!)
      throw error
    }
  }
  return { ...real, rmSync }
})

let h: Hub
let holder: ChildProcess | undefined
beforeEach(() => { h = setupHub() })
afterEach(async () => {
  disk.refused = undefined
  if (holder && holder.exitCode === null) {
    const closed = new Promise((resolve) => holder!.once('close', resolve))
    holder.kill()
    await closed
  }
  holder = undefined
  h.close()
})

/** 파일을 열어 두고, 지우기가 한 번 거부되면 닫는다. 거부된 오류의 코드를 모아 돌려준다. */
async function hold(file: string): Promise<string[]> {
  const [held, release, released] = ['held', 'release', 'released'].map((name) => join(h.tmp, name)) as [string, string, string]
  const script = `$f = [IO.File]::Open($env:HELD_FILE, 'Open', 'Read', 'ReadWrite')
    [IO.File]::WriteAllText($env:HELD, '')
    while (-not [IO.File]::Exists($env:RELEASE)) { Start-Sleep -Milliseconds 10 }
    $f.Close(); [IO.File]::WriteAllText($env:RELEASED, '')`
  holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, HELD_FILE: file, HELD: held, RELEASE: release, RELEASED: released }, stdio: 'ignore', windowsHide: true,
  })
  await until('다른 프로그램이 파일을 연 것', () => existsSync(held))
  const codes: string[] = []
  disk.refused = (path, code) => {
    if (path !== file) return
    codes.push(code)
    writeFileSync(release, '')
    // 여기는 동기라서, 닫힌 것을 보고 나서 돌아가야 다시 할 때의 결과가 정해진다.
    const end = Date.now() + 20_000
    while (!existsSync(released) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
  return codes
}
const work = (step: string, more = '') => `id: w
name: 시험
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
steps:
  - { id: a, ${step}, output: a.txt, onFail: { retryStep: a, max: 1 } }${more}
`
const out = () => join(h.runDir('w'), 'out', 'a.txt')

test('script: 이전 산출물이 잠깐 열려 있어도 다음 시도를 시작한다', async () => {
  h.start(work('kind: script, run: a.py'))
  await h.tick()
  writeFileSync(out(), '지난 것')
  const codes = await hold(out())
  h.runner.finish(1)
  await h.tick()
  expect([h.run(), h.step('a'), h.attempts('a'), codes, existsSync(out())]).toEqual(['running', 'running', 2, ['EPERM'], false])
}, 30_000)

test('agent: 받은 산출물이 잠깐 열려 있어도, 검사가 실패해 다시 쓰는 시도의 지시를 보낸다', async () => {
  h.start(work('kind: agent, goal: 쓴다', '\n  - { id: b, kind: check, needs: [a], run: b.py, onFail: { retryStep: a, max: 1 } }'))
  await h.tick()
  writeFileSync(out(), '받은 것')
  const { id, run_id } = h.stepRow('a')
  expect(h.engine.completeStep('w', { runId: run_id, stepId: id, outputs: [], summary: '끝' })).toEqual({ ok: true })
  await h.tick()
  const codes = await hold(out())
  h.runner.finish(1)
  await h.tick()
  expect([h.run(), h.step('a'), h.attempts('a'), codes, existsSync(out())]).toEqual(['running', 'running', 2, ['EPERM'], false])
  expect(readFileSync(join(h.runDir('w'), 'in', 'previous', 'a.txt'), 'utf8')).toBe('받은 것')
}, 30_000)
