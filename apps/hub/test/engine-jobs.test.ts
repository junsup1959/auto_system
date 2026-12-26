import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { LeaseLostError, writeTx } from '../src/db/lease.ts'
import { Refused } from '../src/errors.ts'
import { type Hub, setupHub } from './fakes.ts'

let h: Hub
beforeEach(() => { h = setupHub() })
afterEach(() => h.close())

const work = (steps: string[], more = '', id = 'w') => `id: ${id}
name: 시험
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
${more}
steps:
${steps.map((s) => `  - { ${s} }`).join('\n')}
`
const input = (path: string) => `inputs: [{ id: logs, kind: folder, path: '${path}', mode: read }]`
const A = 'id: a, kind: script, run: a.py, output: a.txt'
const B = 'id: b, kind: check, needs: [a], run: sub/b.mjs'
const scriptOnly = work([A, B])
const single = (more = '') => work([`id: a, kind: script, run: a.py${more}`])

const jobRow = (id: string) => h.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as Record<string, unknown>
const artifacts = () => h.db.prepare('SELECT * FROM artifacts').all() as { step_id: string; sha256: string; path: string }[]
const runReason = (runId: string) =>
  h.events('run.status').findLast((e: { id: string }) => e.id === runId).reason as string
const last = () => h.runner.started.at(-1)!
/** 실행 중인 작업을 끝내고 다음으로 진행한다. */
async function done(...args: Parameters<Hub['runner']['finish']>) {
  h.runner.finish(...args)
  await h.tick()
}

test('스크립트가 순서대로 돌고 산출물이 보관된다', async () => {
  const run = h.start(scriptOnly)
  await h.tick()
  expect(h.runner.started).toHaveLength(1)
  expect([h.run(), h.step('a'), h.step('b')]).toEqual(['running', 'running', 'pending'])

  await done(0, { 'a.txt': '가' }, { tail: '끝' })
  const { id, status, result } = h.stepRow('a')
  expect(status).toBe('succeeded')
  expect(JSON.parse(result!)).toEqual({ exitCode: 0, timedOut: false, outputExceeded: false, outputTail: '끝' })
  expect(artifacts()).toMatchObject([{ step_id: id, sha256: createHash('sha256').update('가').digest('hex') }])
  expect(readFileSync(artifacts()[0]!.path, 'utf8')).toBe('가')
  expect(jobRow(id)).toMatchObject({ state: 'exited', exit_code: 0, log_path: `C:/logs/${id}.log` })
  expect(h.runner.started).toHaveLength(2)
  expect([h.run(), h.step('b')]).toEqual(['running', 'running'])

  await done(0)
  expect([h.run(run), h.step('b')]).toEqual(['succeeded', 'succeeded'])
})

test('명령, 작업 폴더, 환경 변수를 정해진 대로 넘긴다', async () => {
  h.start(work([A, B, 'id: c, kind: script, needs: [b], run: C.PS1, timeoutSec: 5, maxOutputBytes: 9']), { 'templates/양식.md': '양식' })
  const dir = h.runDir('w')
  const script = (name: string) => join(h.works.versionDir('w', 1), 'scripts', name)
  await h.tick()
  expect(last()).toEqual({
    jobId: h.stepRow('a').id,
    command: ['python', '-X', 'utf8', script('a.py')],
    cwd: dir,
    env: { HUB_IN: join(dir, 'in'), HUB_OUT: join(dir, 'out'), HUB_TEMPLATES: join(dir, 'templates') },
    timeoutSec: 600,
    maxOutputBytes: 10 * 1024 * 1024,
  })
  expect(readFileSync(join(dir, 'templates', '양식.md'), 'utf8')).toBe('양식')
  await done(0, { 'a.txt': '1' })
  expect(last().command).toEqual([process.execPath, script(join('sub', 'b.mjs'))])
  await done(0)
  expect(last()).toMatchObject({
    command: ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script('C.PS1')], timeoutSec: 5, maxOutputBytes: 9,
  })
})

test('등록하지 않은 확장자는 실행하지 않고 이유를 남긴다', async () => {
  h.start(work(['id: a, kind: script, run: a.exe']))
  await h.tick()
  expect(h.runner.started).toHaveLength(0)
  expect([h.run(), h.step('a')]).toEqual(['failed', 'failed'])
  expect(h.events('step.status').at(-1).reason).toContain('.exe')
})

test('나란히 할 수 있는 단계도 정의 순서로 하나씩 한다', async () => {
  h.start(work(['id: y, kind: script, run: y.py', 'id: x, kind: script, run: x.py']))
  await h.tick()
  await h.tick()
  expect([h.step('y'), h.step('x')]).toEqual(['running', 'pending'])
  await done(0)
  expect([h.step('y'), h.step('x')]).toEqual(['succeeded', 'running'])
})

test('실패하면 max까지만 다시 하고 멈춘다', async () => {
  h.start(work([A, 'id: verify, kind: check, needs: [a], run: v.py, onFail: { retryStep: verify, max: 2 }']))
  await h.tick()
  await done(0, { 'a.txt': '1' })
  for (let i = 0; i < 3; i++) await done(1)
  await h.tick()
  expect(h.attempts('verify')).toBe(3)
  expect(h.attempts('a')).toBe(1)
  expect([h.run(), h.step('verify')]).toEqual(['failed', 'failed'])
  expect(h.runner.started).toHaveLength(4)
})

test('앞 단계로 되돌리면 그 단계의 의견에 실패 이유와 출력이 들어간다', async () => {
  h.start(work([A, 'id: b, kind: check, needs: [a], run: b.py, onFail: { retryStep: a }', 'id: c, kind: script, needs: [b], run: c.py']))
  await h.tick()
  await done(0, { 'a.txt': '1' })
  await done(3, {}, { tail: '합계가 다름' })
  expect(h.stepRow('a')).toMatchObject({ attempt: 2, status: 'running' })
  expect(h.stepRow('a').feedback).toMatch(/종료 코드 3[\s\S]*합계가 다름/)
  expect(h.stepRow('b')).toMatchObject({ attempt: 2, status: 'pending', feedback: null })
  expect(h.attempts('c')).toBe(1)
  await done(0, { 'a.txt': '2' })
  await done(0)
  await done(0)
  expect(h.run()).toBe('succeeded')
})

test('횟수는 실패한 단계마다 따로 센다', async () => {
  h.start(work([
    'id: a, kind: script, run: a.py, onFail: { retryStep: a, max: 1 }',
    'id: b, kind: check, needs: [a], run: b.py, onFail: { retryStep: a, max: 1 }',
  ]))
  await h.tick()
  await done(1)
  await done(0)
  await done(1)
  expect([h.run(), h.attempts('a'), h.attempts('b')]).toEqual(['running', 3, 2])
  await done(0)
  await done(1)
  expect(h.run()).toBe('failed')
})

test('onFail이 없으면 바로 실패한다', async () => {
  const run = h.start(scriptOnly)
  await h.tick()
  await done(2)
  expect([h.run(), h.step('a'), h.step('b'), h.attempts('a')]).toEqual(['failed', 'failed', 'cancelled', 1])
  expect(runReason(run)).toMatch(/a.*종료 코드 2/)
  expect(artifacts()).toEqual([])
})

test('시간 초과는 종료 코드와 관계없이 실패다', async () => {
  h.start(single(', timeoutSec: 7'))
  await h.tick()
  await done(0, {}, { timedOut: true })
  expect([h.run(), h.step('a')]).toEqual(['failed', 'failed'])
  expect(h.events('step.status').at(-1).reason).toContain('7초')
})

test.each([
  ['없으면', {}],
  ['0바이트면', { 'a.txt': '' }],
  ['폴더면', { 'a.txt/x': '1' }],
])('성공했지만 산출물이 %s 실패다', async (_, outputs) => {
  h.start(scriptOnly)
  await h.tick()
  await done(0, outputs)
  expect([h.run(), h.step('a')]).toEqual(['failed', 'failed'])
  expect(h.events('step.status').at(-1).reason).toContain('a.txt')
  expect(artifacts()).toEqual([])
})

test('지난 시도가 남긴 파일은 새 결과로 받지 않는다', async () => {
  h.start(work([`${A}, onFail: { retryStep: a }`]))
  await h.tick()
  await done(1, { 'a.txt': '옛 결과' })
  expect(existsSync(join(h.runDir('w'), 'out', 'a.txt'))).toBe(false)
  await done(0)
  expect(h.run()).toBe('failed')
})

test('out이 밖을 가리키는 링크로 바뀌면 그쪽 파일을 지우거나 받지 않는다', async () => {
  const outside = join(h.tmp, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'b.txt'), '밖')
  h.start(work(['id: a, kind: script, run: a.py', 'id: b, kind: script, needs: [a], run: b.py, output: b.txt']))
  await h.tick()
  const out = join(h.runDir('w'), 'out')
  rmSync(out, { recursive: true })
  symlinkSync(outside, out, 'junction')
  await done(0)
  expect([h.run(), h.step('b')]).toEqual(['failed', 'failed'])
  expect(h.runner.started).toHaveLength(1)
  expect(readFileSync(join(outside, 'b.txt'), 'utf8')).toBe('밖')
})

test('같은 업무의 두 번째 실행은 기다린다', async () => {
  const first = h.start(single())
  const second = h.startRun('w')
  const third = h.startRun('w')
  await h.tick()
  expect([first, second, third].map((r) => h.run(r))).toEqual(['running', 'queued', 'queued'])
  expect(h.runner.started).toHaveLength(1)
  await done(0)
  expect([first, second, third].map((r) => h.run(r))).toEqual(['succeeded', 'running', 'queued'])
})

test('대기 순서는 만든 시각이 먼저다', async () => {
  h.start(single())
  await h.tick()
  const later = h.startRun('w')
  const earlier = h.startRun('w')
  h.db.prepare('UPDATE runs SET created_at = created_at - 1 WHERE id = ?').run(earlier)
  await done(0)
  expect([h.run(later), h.run(earlier)]).toEqual(['queued', 'running'])
})

test('다른 업무의 실행은 서로 기다리지 않는다', async () => {
  const one = h.start(single())
  const two = h.start(work(['id: a, kind: script, run: a.py'], '', 'w2'))
  await h.tick()
  expect([h.run(one), h.run(two)]).toEqual(['running', 'running'])
})

test('활성 업무만 실행할 수 있다', () => {
  h.works.create(single(), { 'scripts/a.py': '1' })
  expect(() => h.engine.startRun('w', { requestId: 'r1' })).toThrow('w')
  expect(() => h.engine.startRun('없음', { requestId: 'r2' })).toThrow('없음')
  expect(h.db.prepare('SELECT COUNT(*) FROM runs').pluck().get()).toBe(0)
})

test('일시정지하면 진행 중인 결과만 받고 새 단계와 실행을 시작하지 않는다', async () => {
  const first = h.start(scriptOnly)
  const second = h.startRun('w')
  await h.tick()
  h.works.setStatus('w', 'paused')
  await done(0, { 'a.txt': '1' })
  expect([h.step('a', first), h.step('b', first), h.run(first)]).toEqual(['succeeded', 'pending', 'running'])
  h.works.setStatus('w', 'active')
  await h.tick()
  h.works.setStatus('w', 'paused')
  await done(0)
  expect([h.run(first), h.run(second)]).toEqual(['succeeded', 'queued'])
  expect(h.runner.started).toHaveLength(2)
})

test('Hub가 꺼진 동안 끝난 결과를 이어받고 다시 실행하지 않는다', async () => {
  h.start(work([A]))
  await h.tick()
  const job = last().jobId
  h.crash()
  h.runner.finish(0, { 'a.txt': '1' })
  await h.restart().tick()
  expect(h.runner.startsOf(job)).toBe(1)
  expect([h.step('a'), h.run()]).toEqual(['succeeded', 'succeeded'])
})

test.each([
  ['idempotent: true', 'id: a, kind: script, run: a.py, idempotent: true', 2, 'running'],
  ['idempotent: false', 'id: a, kind: script, run: a.py', 1, 'needs_check'],
  ['check', 'id: a, kind: check, run: a.py', 2, 'running'],
])('Runner도 모르면 idempotent만 다시 실행한다 (%s)', async (_, step, starts, status) => {
  h.start(work([step]))
  await h.tick()
  const job = last().jobId
  h.runner.forget(job)
  await h.restart().tick()
  expect(h.runner.startsOf(job)).toBe(starts)
  expect([h.step('a'), h.run(), h.attempts('a')]).toEqual([status, status, 1])
})

test('Runner에 연결할 수 없으면 상태를 두고 다음 tick에 다시 묻는다', async () => {
  h.start(single(', idempotent: true'))
  h.runner.down = true
  await h.tick()
  await h.tick()
  await h.tick()
  expect([h.run(), h.step('a')]).toEqual(['running', 'running'])
  // 같은 상황이 이어지면 이벤트를 쌓지 않는다.
  expect(h.events('runner.unreachable')).toMatchObject([{ jobId: h.stepRow('a').id }])
  h.runner.down = false
  await h.tick()
  expect(h.runner.started).toHaveLength(1)
  await done(0)
  expect(h.run()).toBe('succeeded')
})

test('정의를 고쳐도 진행 중인 실행은 시작할 때의 스크립트를 쓴다', async () => {
  h.start(scriptOnly)
  await h.tick()
  h.works.update('w', 1, single(), { 'scripts/a.py': '2' })
  await done(0, { 'a.txt': '1' })
  expect(last().command.at(-1)).toBe(join(h.works.versionDir('w', 1), 'scripts', 'sub', 'b.mjs'))
  await done(0)
  h.startRun('w')
  await h.tick()
  expect(last().command.at(-1)).toBe(join(h.works.versionDir('w', 2), 'scripts', 'a.py'))
})

test('입력을 복사하고 파일마다 해시를 남긴다. 링크는 따라가지 않는다', async () => {
  const source = join(h.tmp, '원본 1')
  const outside = join(h.tmp, 'outside')
  mkdirSync(join(source, '하위'), { recursive: true })
  mkdirSync(outside)
  writeFileSync(join(source, '하위', '일지.txt'), '내용')
  writeFileSync(join(outside, '비밀.txt'), 'x')
  symlinkSync(outside, join(source, 'link'), 'junction')
  h.start(work(['id: a, kind: script, run: a.py'], input(source)))
  await h.tick()
  const copied = join(h.runDir('w'), 'in', 'logs')
  expect(readdirSync(copied, { recursive: true }).sort()).toEqual(['하위', join('하위', '일지.txt')].sort())
  expect(readFileSync(join(copied, '하위', '일지.txt'), 'utf8')).toBe('내용')
  const sha256 = createHash('sha256').update('내용').digest('hex')
  expect(h.events('runs.prepared')).toEqual([
    { inputs: [{ id: 'logs', path: source, files: [{ path: '하위/일지.txt', size: 6, sha256 }], skipped: ['link'] }] },
  ])
})

test('복사하다 꺼지면 처음부터 다시 복사한다', async () => {
  const source = join(h.tmp, 'source')
  mkdirSync(source)
  for (let i = 0; i < 50; i++) writeFileSync(join(source, `${i}`), '1')
  const run = h.start(work(['id: a, kind: script, run: a.py'], input(source)))
  const runs = join(h.dirs.workspaces, 'w', 'runs')
  const tick = h.tick().catch((e: unknown) => e)
  while (!existsSync(join(runs, `.tmp-${run}-${h.ctx.lease.epoch}`, 'in', 'logs', '0'))) await setImmediate()
  h.crash()
  expect(await tick).toBeInstanceOf(Error)
  expect(existsSync(h.runDir('w'))).toBe(false)

  // 진짜로 꺼졌다면 남았을 폴더: 다 못 옮긴 임시 폴더와, 저장 직전에 이름을 바꾼 폴더
  for (const dir of [`.tmp-${run}-0`, run]) {
    mkdirSync(join(runs, dir, 'in', 'logs'), { recursive: true })
    writeFileSync(join(runs, dir, 'in', 'logs', 'old'), 'x')
  }
  await h.restart().tick()
  expect(h.run()).toBe('running')
  expect(readdirSync(join(h.runDir('w'), 'in', 'logs'))).toHaveLength(50)
  expect(readdirSync(runs)).toEqual([run])
  // 파일을 100번 넘게 복사하므로, 전체 시험을 함께 돌리면 기본 제한 시간 5초를 넘을 때가 있다.
}, 30_000)

test('복사하는 사이에 취소하거나 일시정지하면 시작하지 않는다', async () => {
  const source = join(h.tmp, 'source')
  mkdirSync(source)
  // 버퍼보다 큰 파일도 그대로 복사한다.
  const content = Buffer.alloc(2_500_000, 'abc')
  writeFileSync(join(source, 'big'), content)
  const run = h.start(work(['id: a, kind: script, run: a.py'], input(source)))
  const next = h.startRun('w')
  const temp = (id: string) => join(h.dirs.workspaces, 'w', 'runs', `.tmp-${id}-${h.ctx.lease.epoch}`, 'in')
  const copying = async (id: string) => { while (!existsSync(temp(id))) await setImmediate() }

  const tick = h.tick()
  await copying(run)
  await h.engine.cancelRun(run, '그만')
  await copying(next)
  h.works.setStatus('w', 'paused')
  await tick
  expect([h.run(run), h.run(next)]).toEqual(['cancelled', 'queued'])
  expect(h.runner.started).toHaveLength(0)

  h.works.setStatus('w', 'active')
  await h.tick()
  expect(readFileSync(join(h.runDir('w'), 'in', 'logs', 'big')).equals(content)).toBe(true)
  expect(h.events('runs.prepared')[0].inputs[0].files[0]).toMatchObject({
    size: content.length, sha256: createHash('sha256').update(content).digest('hex'),
  })
})

test.each([
  ['비어 있으면', (dir: string) => mkdirSync(join(dir, '빈 폴더'), { recursive: true })],
  ['없으면', () => {}],
  ['파일이면', (dir: string) => writeFileSync(dir, '1')],
])('입력 폴더가 %s 실행이 실패하고 경로를 알려 준다', async (_, make) => {
  const source = join(h.tmp, '일지')
  make(source)
  const run = h.start(work(['id: a, kind: script, run: a.py'], input(source)))
  const next = h.startRun('w')
  await h.tick()
  expect([h.run(run), h.run(next)]).toEqual(['failed', 'failed'])
  expect(runReason(run)).toContain(source)
  expect(h.runner.started).toHaveLength(0)
})

test.each(['desktop.ini', 'THUMBS.DB', '~$보고서.docx'])('입력 폴더에 %s만 있으면 빈 폴더로 본다', async (name) => {
  const source = join(h.tmp, '일지')
  mkdirSync(join(source, '안쪽'), { recursive: true })
  writeFileSync(join(source, name), '1')
  writeFileSync(join(source, '안쪽', name), '1')
  const run = h.start(work(['id: a, kind: script, run: a.py'], input(source)))
  await h.tick()
  expect([h.run(), runReason(run)]).toEqual(['failed', expect.stringContaining(source)])

  // 다른 파일이 있으면 함께 복사한다.
  writeFileSync(join(source, '월요일.txt'), '1')
  h.startRun('w')
  await h.tick()
  expect(h.run()).toBe('running')
  expect(readdirSync(join(h.runDir('w'), 'in', 'logs')).sort()).toEqual([name, '안쪽', '월요일.txt'].sort())
})

test('출력이 한도를 넘었으면 종료 코드가 0이어도 실패다', async () => {
  const run = h.start(work([`${A}, maxOutputBytes: 2048`]))
  await h.tick()
  await done(0, { 'a.txt': '1' }, { outputExceeded: true, tail: '끝부분' })
  expect([h.run(), h.step('a'), artifacts()]).toEqual(['failed', 'failed', []])
  expect(runReason(run)).toContain('출력이 한도(2048바이트)를 넘었습니다')
  expect(JSON.parse(h.stepRow('a').result!)).toEqual({ exitCode: 0, timedOut: false, outputExceeded: true, outputTail: '끝부분' })
})

test('취소하면 작업을 죽이고, 늦게 온 결과로 되살아나지 않는다', async () => {
  const run = h.start(scriptOnly)
  await h.tick()
  const job = last().jobId
  h.runner.down = true
  await h.engine.cancelRun(run, '그만')
  expect([h.run(), h.step('a'), h.step('b')]).toEqual(['cancelled', 'cancelled', 'cancelled'])
  expect(h.runner.killed).toEqual([])
  h.runner.down = false
  h.runner.finish(0, { 'a.txt': '1' })
  await h.tick()
  expect([h.run(), h.step('a'), h.step('b')]).toEqual(['cancelled', 'cancelled', 'cancelled'])
  expect(jobRow(job)).toMatchObject({ state: 'exited', exit_code: 0 })
  expect(artifacts()).toEqual([])
  expect(h.runner.started).toHaveLength(1)
  expect(runReason(run)).toBe('그만')
})

test('실행이 실패로 끝나면 진행 중이던 단계는 취소하고, 남은 작업은 정리하며 결과를 그대로 적는다', async () => {
  h.start(work(['id: a, kind: script, run: a.py', 'id: b, kind: script, run: b.py']))
  await h.tick()
  const job = last().jobId
  // 새 버전이 두 단계를 함께 진행하다가 하나의 상태를 모르게 된 상황
  h.db.prepare("UPDATE steps SET status = 'new_state' WHERE step_key = 'b'").run()
  await h.tick()
  await h.engine.resolveStep(h.stepRow('b').id, 'failed')
  expect([h.run(), h.step('a'), h.step('b'), jobRow(job).state]).toEqual(['failed', 'cancelled', 'failed', 'running'])
  await h.tick()
  expect(h.runner.killed).toEqual([job])
  await h.tick()
  expect([jobRow(job).state, h.step('a')]).toEqual(['exited', 'cancelled'])
})

test('취소는 먼저 저장하고 작업을 죽인다. 죽이지 못했으면 다시 시작한 뒤에 죽인다', async () => {
  const run = h.start(single())
  await h.tick()
  const job = last().jobId
  const cancelled = h.engine.cancelRun(run, '그만')
  expect([h.run(), h.runner.killed]).toEqual(['cancelled', [job]])
  await cancelled

  const other = h.startRun('w')
  await h.tick()
  h.runner.down = true
  await h.engine.cancelRun(other, '그만')
  h.runner.down = false
  await h.restart().tick()
  expect(h.runner.killed.at(-1)).toBe(last().jobId)
  await h.tick()
  expect(jobRow(last().jobId).state).toBe('exited')
  const kills = h.runner.killed.length
  await h.tick()
  expect(h.runner.killed).toHaveLength(kills)
})

test('작업 상태를 묻는 사이에 취소돼도 결과를 반영하지 않는다', async () => {
  const run = h.start(work([A]))
  await h.tick()
  h.runner.finish(0, { 'a.txt': '1' })
  const tick = h.tick()
  await Promise.all([tick, h.engine.cancelRun(run, '그만')])
  expect([h.run(), h.step('a')]).toEqual(['cancelled', 'cancelled'])
  expect(artifacts()).toEqual([])
})

test('취소하면 끝나지 않은 메시지도 취소하고, 끝난 실행은 취소할 수 없다', async () => {
  const run = h.start(single())
  await h.tick()
  const add = h.db.prepare("INSERT INTO messages (id, work_id, run_id, step_id, kind, direction, body, state, created_at) VALUES (?, 'w', ?, ?, 'instruction', 'out', 'b', ?, 1)")
  add.run('m1', run, h.stepRow('a').id, 'queued')
  add.run('m2', run, h.stepRow('a').id, 'sent')
  await h.engine.cancelRun(run, '그만')
  expect(h.db.prepare('SELECT state FROM messages ORDER BY id').pluck().all()).toEqual(['cancelled', 'cancelled'])
  await expect(h.engine.cancelRun(run, '또')).rejects.toThrow('cancelled')
})

async function toNeedsCheck(yaml: string) {
  const run = h.start(yaml)
  await h.tick()
  h.runner.forget(last().jobId)
  await h.tick()
  expect([h.run(), h.step('a')]).toEqual(['needs_check', 'needs_check'])
  return { run, stepId: h.stepRow('a').id }
}

test('needs_check를 성공으로 확정하려면 산출물이 있어야 하고, 확정하면 이어서 진행한다', async () => {
  const { stepId } = await toNeedsCheck(scriptOnly)
  await h.tick()
  expect(h.runner.started).toHaveLength(1)
  await expect(h.engine.resolveStep(stepId, 'succeeded')).rejects.toThrow('a.txt')
  expect([h.run(), h.step('a')]).toEqual(['needs_check', 'needs_check'])
  writeFileSync(join(h.runDir('w'), 'out', 'a.txt'), '확인함')
  await h.engine.resolveStep(stepId, 'succeeded')
  expect(artifacts()).toHaveLength(1)
  await h.tick()
  expect([h.run(), h.step('a'), h.step('b')]).toEqual(['running', 'succeeded', 'running'])
  await expect(h.engine.resolveStep(stepId, 'succeeded')).rejects.toThrow()
  await expect(h.engine.resolveStep(h.stepRow('b').id, 'failed')).rejects.toThrow()
})

test('확정할 때 산출물을 보관하지 못하면 이유를 알리고 그대로 두어 다시 확정할 수 있다', async () => {
  const { stepId } = await toNeedsCheck(scriptOnly)
  writeFileSync(join(h.runDir('w'), 'out', 'a.txt'), '확인함')
  const busy = Object.assign(new Error('EBUSY: 사용 중'), { code: 'EBUSY' })
  vi.spyOn(h.artifacts, 'put').mockImplementationOnce(() => { throw busy })
  const state = () => [h.run(), h.step('a'), h.stepRow('a').result, jobRow(stepId), artifacts(), h.events('step.status').length]
  const before = state()

  const error = await h.engine.resolveStep(stepId, 'succeeded').catch((e: unknown) => e)
  expect(error).toBeInstanceOf(Refused)
  expect((error as Error).message).toContain('EBUSY')
  expect(state()).toEqual(before)

  await h.engine.resolveStep(stepId, 'succeeded')
  expect([h.step('a'), artifacts().length]).toEqual(['succeeded', 1])
})

test('needs_check를 실패로 확정하면 onFail 없이 실행이 끝난다', async () => {
  const { stepId } = await toNeedsCheck(single(', onFail: { retryStep: a, max: 3 }'))
  await h.engine.resolveStep(stepId, 'failed')
  await h.tick()
  expect([h.run(), h.step('a'), h.attempts('a')]).toEqual(['failed', 'failed', 1])
})

test('처리기가 없는 단계는 시작하지 않고 확인으로 넘기며, 다른 실행은 계속한다', async () => {
  const stuck = h.start(work(['id: a, kind: collab, goal: g', 'id: b, kind: script, run: b.py']).replace('collab', 'script').replace('goal: g', 'run: a.py'))
  // 새 버전의 Hub가 저장한 정의를 흉내 낸다.
  h.db.prepare('UPDATE work_versions SET definition = ?').run(work(['id: a, kind: collab, goal: g', 'id: b, kind: script, run: b.py']))
  const command = h.start(work(['id: a, kind: check, run: a.py'], '', 'w2'))
  h.db.prepare("UPDATE work_versions SET definition = ? WHERE work_id = 'w2'").run(work(['id: a, kind: check, command: test'], '', 'w2'))
  const fine = h.start(work(['id: a, kind: script, run: a.py'], '', 'w3'))
  await h.tick()
  expect([h.run(stuck), h.run(command)]).toEqual(['needs_check', 'needs_check'])
  expect([runReason(stuck), runReason(command)]).toEqual([expect.stringContaining('collab'), expect.stringContaining('command')])
  expect([h.step('a', stuck), h.step('b', stuck), h.step('a', command)]).toEqual(['pending', 'pending', 'pending'])
  expect(h.run(fine)).toBe('running')
  expect(h.runner.started).toHaveLength(1)
})

test('진행하지 못한 실행이 여러 건이면 오류를 모두 알리고, 다른 실행은 계속한다', async () => {
  for (const id of ['w', 'w2']) {
    const run = h.start(work(['id: a, kind: script, run: a.py'], '', id))
    h.db.prepare("UPDATE steps SET step_key = 'x' WHERE run_id = ?").run(run)
  }
  const fine = h.start(work(['id: a, kind: script, run: a.py'], '', 'w3'))
  const error = await h.tick().catch((e: unknown) => e)
  expect(error).toBeInstanceOf(AggregateError)
  expect((error as AggregateError).errors).toHaveLength(2)
  expect(h.run(fine)).toBe('running')
})

test('모르는 상태를 만난 실행은 needs_check로 바꾼다', async () => {
  h.start(single())
  await h.tick()
  h.db.prepare("UPDATE steps SET status = 'new_state'").run()
  await h.tick()
  expect([h.run(), h.step('a')]).toEqual(['needs_check', 'needs_check'])

  const run = h.start(work(['id: a, kind: script, run: a.py'], '', 'w2'))
  await h.tick()
  h.db.prepare("UPDATE runs SET status = 'new_state' WHERE id = ?").run(run)
  await h.tick()
  expect([h.run(), h.step('a')]).toEqual(['needs_check', 'needs_check'])
})

test('동시에 불러도 한 번에 하나만 돌고, 도는 중에 생긴 일도 처리한다', async () => {
  h.start(single())
  const first = h.tick()
  const second = h.start(work(['id: a, kind: script, run: a.py'], '', 'w2'))
  await Promise.all([first, h.tick(), h.tick()])
  expect(h.run(second)).toBe('running')
  expect(h.runner.started).toHaveLength(2)
  h.runner.finish(0, {}, { jobId: last().jobId })
  await Promise.all([h.tick(), h.tick()])
  expect(h.run(second)).toBe('succeeded')
})

test('lease를 잃은 Hub는 아무것도 시작하지 않는다', async () => {
  h.start(single())
  writeTx(h.ctx, () => h.db.prepare('UPDATE leases SET epoch = epoch + 1').run())
  await expect(h.tick()).rejects.toThrow(LeaseLostError)
  expect(h.run()).toBe('queued')
  expect(h.runner.started).toHaveLength(0)
})

/** 다른 Hub가 lease를 가져간 것 */
const loseLease = () => h.db.prepare("UPDATE leases SET holder = 'other', epoch = epoch + 1").run()

test('할 일이 기다리는 것뿐이어도 lease를 잃었으면 멈춘다', async () => {
  h.start(single())
  await h.tick()
  loseLease()
  await expect(h.tick()).rejects.toThrow(LeaseLostError)
})

test('작업 상태를 묻는 사이에 lease를 잃으면 멈춘다', async () => {
  h.start(single())
  await h.tick()
  h.runner.beforeReply = loseLease
  await expect(h.tick()).rejects.toThrow(LeaseLostError)
  expect(h.run()).toBe('running')
})

test('lease를 잃은 Hub는 작업을 죽이지 않는다', async () => {
  const run = h.start(single())
  await h.tick()
  h.runner.down = true
  await h.engine.cancelRun(run, '그만')
  h.runner.down = false
  h.runner.beforeReply = () => { h.runner.beforeReply = undefined; loseLease() }
  await expect(h.tick()).rejects.toThrow(LeaseLostError)
  expect(h.runner.killed).toEqual([])
})

test('입력을 복사하는 사이에 lease를 잃으면 실행 폴더를 바꾸지 않는다', async () => {
  const source = join(h.tmp, 'source')
  mkdirSync(source)
  for (let i = 0; i < 50; i++) writeFileSync(join(source, `${i}`), '1')
  const run = h.start(work(['id: a, kind: script, run: a.py'], input(source)))
  const runs = join(h.dirs.workspaces, 'w', 'runs')
  const temp = join(runs, `.tmp-${run}-${h.ctx.lease.epoch}`)
  const tick = h.tick().catch((e: unknown) => e)
  while (!existsSync(join(temp, 'in', 'logs', '0'))) await setImmediate()
  loseLease()
  expect(await tick).toBeInstanceOf(LeaseLostError)
  expect(h.run()).toBe('queued')
  expect(existsSync(h.runDir('w'))).toBe(false)
})

test.each<[string, () => string]>([
  ['작업 공간이면', () => h.dirs.workspaces],
  ['대소문자만 다른 작업 공간이면', () => h.dirs.workspaces.toUpperCase()],
  ['작업 공간의 상위 폴더면', () => h.tmp],
  ['작업 공간을 가리키는 junction이면', () => {
    const link = join(h.tmp, 'link')
    symlinkSync(h.dirs.workspaces, link, 'junction')
    return link
  }],
  ['이 업무의 폴더 안이면', () => join(h.dirs.workspaces, 'w', '자료')],
])('입력 폴더가 %s 실행이 실패하고, 다른 업무는 진행한다', async (_, path) => {
  mkdirSync(join(h.dirs.workspaces, 'w', '자료'), { recursive: true })
  writeFileSync(join(h.dirs.workspaces, 'w', '자료', 'a'), '1')
  const source = path()
  const run = h.start(work(['id: a, kind: script, run: a.py'], input(source)))
  const other = h.start(work(['id: a, kind: script, run: a.py'], '', 'w2'))
  await h.tick()
  expect([h.run(run), h.run(other)]).toEqual(['failed', 'running'])
  expect(runReason(run)).toContain(source)
  expect(runReason(run)).toContain('작업 공간')
}, 5000)

test('다른 업무의 폴더와, 이름이 작업 공간으로 시작하는 폴더는 입력으로 쓸 수 있다', async () => {
  for (const [i, dir] of [join(h.dirs.workspaces, 'other'), `${h.dirs.workspaces}-2`].entries()) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'a'), '1')
    h.start(work(['id: a, kind: script, run: a.py'], input(dir), `w${i}`))
    await h.tick()
    expect(h.run()).toBe('running')
  }
})

test('시작 요청만 계속 실패해도 이벤트가 쌓이지 않는다', async () => {
  h.start(single(', idempotent: true'))
  h.runner.down = 'start'
  for (let i = 0; i < 10; i++) await h.tick()
  expect(h.events('runner.unreachable')).toHaveLength(1)
  expect(h.events('jobs.status')).toHaveLength(1)
  h.runner.down = false
  await h.tick()
  expect(h.runner.started).toHaveLength(1)
  expect(h.events('runner.reachable')).toEqual([{ jobId: h.stepRow('a').id }])
})

test('죽이는 요청만 계속 실패해도 이벤트가 쌓이지 않는다', async () => {
  const run = h.start(single())
  await h.tick()
  h.runner.down = 'kill'
  await h.engine.cancelRun(run, '그만')
  for (let i = 0; i < 10; i++) await h.tick()
  expect(h.events('runner.unreachable')).toHaveLength(1)
  expect(h.events('runner.reachable')).toHaveLength(0)
})

test('연결이 돌아온 뒤 다시 끊기면 새로 기록한다', async () => {
  h.start(single())
  await h.tick()
  for (const down of [true, true, false, false, true, true, false]) {
    h.runner.down = down
    await h.tick()
  }
  expect(h.events('runner.unreachable')).toHaveLength(2)
  expect(h.events('runner.reachable')).toHaveLength(2)
})

test('여러 번 돌아도 막힌 실행은 한 번만 알리고, 그사이 풀린 실행은 알리지 않는다', async () => {
  // 저장된 단계와 정의가 어긋난 것은 버전 차이가 아니라 버그다.
  const rename = (key: string) => h.db.prepare("UPDATE steps SET step_key = ? WHERE run_id = ?").run(key, run)
  const run = h.start(work(['id: a, kind: script, run: a.py']))
  rename('x')
  // 두 번째 업무의 요청이 나갈 때는 첫 업무를 이미 본 뒤다.
  h.start(work(['id: a, kind: script, run: a.py'], '', 'w2'))
  const again = (then: () => void) => {
    h.runner.beforeReply = () => { h.runner.beforeReply = undefined; then(); void h.tick().catch(() => {}) }
  }
  again(() => {})
  await expect(h.tick()).rejects.toThrow('진행할 단계를 찾을 수 없습니다')
  again(() => rename('a'))
  await h.tick()
  expect(h.run(run)).toBe('running')
})

test('이 버전이 모르는 상태의 실행과 단계도 취소한다', async () => {
  const run = h.start(single())
  await h.tick()
  h.db.prepare("UPDATE steps SET status = 'new_state'").run()
  await h.engine.cancelRun(run, '그만')
  expect([h.run(), h.step('a')]).toEqual(['cancelled', 'cancelled'])

  const second = h.startRun('w')
  await h.tick()
  h.db.prepare("UPDATE runs SET status = 'new_state' WHERE id = ?").run(second)
  await h.engine.cancelRun(second, '그만')
  expect([h.run(), h.step('a')]).toEqual(['cancelled', 'cancelled'])
})

test.each(['succeeded', 'failed'] as const)('%s로 확정하면 사용자가 확정했다는 결과가 남는다', async (outcome) => {
  const { stepId } = await toNeedsCheck(single())
  await h.engine.resolveStep(stepId, outcome)
  expect(JSON.parse(h.stepRow('a').result!)).toEqual({ confirmedBy: 'user', outcome })
})

test('연결이 끊겼다 돌아와 작업을 다시 실행하면 그 사실을 한 번 남긴다', async () => {
  h.start(single(', idempotent: true'))
  await h.tick()
  const job = last().jobId
  h.runner.down = true
  await h.tick()
  h.runner.forget(job)
  h.runner.down = 'start'
  for (let i = 0; i < 5; i++) await h.tick()
  expect(h.events('jobs.status')).toHaveLength(1)
  h.runner.down = false
  for (let i = 0; i < 3; i++) await h.tick()
  expect(h.runner.startsOf(job)).toBe(2)
  expect(h.events('jobs.status')).toEqual([{ id: job, state: 'running' }, { id: job, state: 'running' }])
  expect(h.events('runner.reachable')).toHaveLength(1)
})
