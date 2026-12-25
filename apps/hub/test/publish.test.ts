import { createHash } from 'node:crypto'
import type * as Fs from 'node:fs/promises'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { LeaseLostError } from '../src/db/lease.ts'
import { effectKey, nextVersionName, publishFile } from '../src/effects/publish.ts'
import { type Hub, setupHub } from './fakes.ts'

type Copy = (source: string, path: string, mode: number) => Promise<void>
/** 복사하는 순간에 일어나는 일. 없으면 실제로 복사한다. */
const disk = vi.hoisted(() => ({
  copy: undefined as ((real: Copy, ...args: Parameters<Copy>) => Promise<void>) | undefined,
  /** 폴더의 목록을 읽기 직전에 부른다. */
  list: undefined as ((path: string) => Promise<void>) | undefined,
}))
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof Fs>()
  const copyFile: Copy = (...args) => (disk.copy ? disk.copy(real.copyFile as Copy, ...args) : (real.copyFile as Copy)(...args))
  const readdir = async (path: string) => {
    await disk.list?.(path)
    return real.readdir(path)
  }
  return { ...real, copyFile, readdir }
})

let h: Hub
let dir: string
beforeEach(() => {
  h = setupHub()
  dir = join(h.tmp, '보낼 곳 폴더')
  mkdirSync(dir)
})
afterEach(() => {
  disk.copy = undefined
  disk.list = undefined
  h.close()
})

const never = () => new Promise<never>(() => {})
const fail = (code: string) => Object.assign(new Error(code), { code })
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const yaml = (publish = '', show = 'report.md', id = 'w', folder = dir) => `id: ${id}
name: 시험
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
steps:
  - { id: make, kind: script, run: a.py, output: 문서/report.md }
  - { id: confirm, kind: approval, needs: [make], show: [${show === 'report.md' ? '문서/report.md' : show}] }
  - { id: publish, kind: action, needs: [confirm], action: file.publish, artifact: 문서/report.md, target: reports${publish} }
targets:
  reports: { kind: folder, path: ${JSON.stringify(folder)} }
`

interface Effect { key: string; run_id: string; action: string; target: string; state: string; result: string; planned_path: string; updated_at: number }
const effects = () => h.db.prepare('SELECT * FROM effects ORDER BY rowid').all() as Effect[]
const effectStates = () => effects().map((e) => e.state)
const saved = () => Object.fromEntries(readdirSync(dir).map((n) => [n, readFileSync(join(dir, n), 'utf8')]))
const at = (name = 'report.md') => join(dir, name)
const states = () => [h.run(), h.step('publish'), ...effectStates()]
const reason = () => h.events('step.status').filter((e) => e.id === h.stepRow('publish').id).at(-1).reason as string
const loseLease = () => h.db.prepare("UPDATE leases SET holder = 'other', epoch = epoch + 1").run()

function approve() {
  const { id, artifact_hash: artifactHash } = h.db.prepare("SELECT id, artifact_hash FROM approvals WHERE state = 'pending'").get() as { id: string; artifact_hash: string }
  expect(h.engine.decide(id, { verdict: 'approve', artifactHash, by: 'me', via: 'web' }).applied).toBe(true)
}
async function make(content: string) {
  await h.tick()
  h.runner.finish(0, { '문서/report.md': content })
  await h.tick()
}
/** 승인까지 마쳤고 다음 tick이 저장한다. */
async function approved(text = yaml(), content = '보고서') {
  const run = h.start(text)
  await make(content)
  approve()
  return run
}
/** 복사하는 순간에 Hub가 꺼진 것 */
async function crashAt(copy: NonNullable<typeof disk.copy>) {
  const reached = new Promise<void>((resolve) => {
    disk.copy = async (...args) => {
      await copy(...args)
      resolve()
      return never()
    }
  })
  // 복사까지 가지 못하고 끝나면 기다리지 않는다.
  await Promise.race([reached, h.tick().then(() => { throw new Error('복사하지 않았습니다') })])
  disk.copy = undefined
  h.restart()
}

test('승인한 산출물을 저장하고 경로와 해시를 남긴다', async () => {
  const run = await approved()
  await h.tick()
  expect(states()).toEqual(['succeeded', 'succeeded', 'done'])
  expect(saved()).toEqual({ 'report.md': '보고서' })
  expect(JSON.parse(h.stepRow('publish').result!)).toEqual({ path: at(), sha256: sha('보고서') })
  expect(effects()[0]).toMatchObject({
    key: effectKey({ runId: run, stepKey: 'publish', target: 'reports', sha256: sha('보고서') }),
    run_id: run, action: 'file.publish', target: 'reports', planned_path: at(), updated_at: h.clock.now(),
  })
  expect(h.events('effects.planned')).toEqual([{ key: effects()[0]!.key, path: at() }])
  expect(h.events('effect.status')).toMatchObject([{ from: 'planned', to: 'done' }])
})

test('같은 이름이 있으면 덮어쓰지 않고 새 버전으로 저장한다', async () => {
  writeFileSync(at('REPORT.md'), '옛 글')
  mkdirSync(at('report (2).md'))
  await approved()
  await h.tick()
  expect(readdirSync(dir).sort()).toEqual(['REPORT.md', 'report (2).md', 'report (3).md'])
  expect([readFileSync(at('REPORT.md'), 'utf8'), readFileSync(at('report (3).md'), 'utf8')]).toEqual(['옛 글', '보고서'])
})

test('같은 내용이라도 다른 실행이면 새 버전으로 저장한다', async () => {
  await approved()
  await h.tick()
  h.startRun('w')
  await make('보고서')
  approve()
  await h.tick()
  expect(Object.keys(saved()).sort()).toEqual(['report (2).md', 'report.md'])
})

test('승인 뒤 작업 공간의 파일을 바꿔도 승인한 사본이 저장된다', async () => {
  await approved()
  writeFileSync(join(h.runDir('w'), 'out', '문서', 'report.md'), '바꾼 글')
  await h.tick()
  expect(saved()).toEqual({ 'report.md': '보고서' })
})

test('승인에서 단계 id로 보여 준 산출물도 저장한다', async () => {
  await approved(yaml('', 'make'))
  await h.tick()
  expect(states()).toEqual(['succeeded', 'succeeded', 'done'])
})

test.each<[string, string, string[]]>([
  ['report.docx', 'report.docx', []],
  ['report.docx', 'report (2).docx', ['Report.DOCX']],
  ['report.docx', 'report (3).docx', ['report.docx', 'REPORT (2).docx']],
  ['report.docx', 'report (2).docx', ['report.docx', 'report (3).docx']],
  ['보고서 (2).docx', '보고서 (3).docx', ['보고서 (2).docx']],
  ['보고서 (9).docx', '보고서 (10).docx', ['보고서 (9).docx']],
  ['실적 (2026).xlsx', '실적 (2026) (2).xlsx', ['실적 (2026).xlsx']],
  ['README', 'README (2)', ['readme']],
  ['README (2)', 'README (3)', ['README (2)']],
  ['a.tar.gz', 'a.tar (2).gz', ['a.tar.gz']],
  ['.env', '.env (2)', ['.env']],
  ['.env.local', '.env (2).local', ['.env.local']],
  ['보고서 1.0 (2)', '보고서 1.0 (3)', ['보고서 1.0 (2)']],
])('nextVersionName: %s은 %s이 된다', (name, expected, existing) => {
  expect(nextVersionName(existing, name)).toBe(expected)
})

test('폴더가 없으면 만들지 않고 실패하며 경로를 알려 준다', async () => {
  await approved()
  rmSync(dir, { recursive: true })
  await h.tick()
  expect(states()).toEqual(['failed', 'failed', 'failed'])
  expect(reason()).toContain(dir)
  expect(reason()).toMatch(/[가-힣]/)
  expect(existsSync(dir)).toBe(false)
})

test('대상이 폴더가 아니면 실패하고 그 파일은 그대로다', async () => {
  await approved()
  rmSync(dir, { recursive: true })
  writeFileSync(dir, '파일')
  await h.tick()
  expect(states()).toEqual(['failed', 'failed', 'failed'])
  expect(reason()).toContain('폴더가 아닙니다')
  expect(readFileSync(dir, 'utf8')).toBe('파일')
})

test.each(['EACCES', 'EPERM', 'ENOSPC', 'ENOENT'])('복사하지 못했고(%s) 파일이 없으면 실패다', async (code) => {
  await approved()
  disk.copy = async () => { throw fail(code) }
  await h.tick()
  expect(states()).toEqual(['failed', 'failed', 'failed'])
  expect(reason()).toContain(at())
  expect(saved()).toEqual({})
})

test('복사가 오류로 끝났어도 내용이 같은 파일이 있으면 저장한 것이다', async () => {
  await approved()
  disk.copy = async (real, ...args) => { await real(...args); throw fail('EIO') }
  await h.tick()
  expect(states()).toEqual(['succeeded', 'succeeded', 'done'])
  expect(saved()).toEqual({ 'report.md': '보고서' })
})

test.each<[string, NonNullable<typeof disk.copy>, Record<string, string>]>([
  ['일부만 쓰고 오류', async (_r, _s, path) => { writeFileSync(path, '보고'); throw fail('ENOSPC') }, { 'report.md': '보고' }],
  ['끝났지만 내용이 다름', async (_r, _s, path) => writeFileSync(path, '다름'), { 'report.md': '다름' }],
  ['끝났지만 파일이 없음', async () => {}, {}],
])('복사가 %s이면 확인을 기다리고 건드리지 않는다', async (_n, copy, left) => {
  await approved(yaml(', onFail: { retryStep: publish, max: 3 }'))
  disk.copy = copy
  await h.tick()
  expect(states()).toEqual(['needs_check', 'needs_check', 'needs_check'])
  expect(reason()).toContain(at())
  disk.copy = undefined
  await h.restart().tick()
  expect([saved(), h.attempts('publish')]).toEqual([left, 1])
})

test('저장한 것을 읽을 수 없으면 확인을 기다린다', async () => {
  await approved()
  disk.copy = async (_r, _s, path) => { mkdirSync(path) }
  await h.tick()
  expect(states()).toEqual(['needs_check', 'needs_check', 'needs_check'])
  expect(readdirSync(dir)).toEqual(['report.md'])
})

test('계획한 뒤 다른 프로그램이 같은 이름을 만들면 다음 이름으로 저장한다', async () => {
  await approved()
  let calls = 0
  disk.copy = (real, ...args) => {
    if (++calls <= 2) writeFileSync(args[1], '남의 것')
    return real(...args)
  }
  await h.tick()
  expect(saved()).toEqual({ 'report.md': '남의 것', 'report (2).md': '남의 것', 'report (3).md': '보고서' })
  expect(effects()).toMatchObject([{ state: 'done', planned_path: at('report (3).md') }])
  expect(h.events('effects.planned').map((e) => e.path)).toEqual([at(), at('report (2).md'), at('report (3).md')])
  expect(h.events('effect.status')).toHaveLength(1)
})

test('목록에 보이지 않는 이름과 부딪쳐도 끝난다', async () => {
  await approved()
  disk.copy = (real, ...args) => (args[1] === at() ? Promise.reject(fail('EEXIST')) : real(...args))
  await h.tick()
  expect(saved()).toEqual({ 'report (2).md': '보고서' })
})

test('계획한 뒤 복사하기 전에 꺼지면 다시 시작해 같은 이름으로 저장한다', async () => {
  await approved()
  await crashAt(async () => {})
  expect([...states(), effects()[0]!.planned_path]).toEqual(['running', 'running', 'planned', at()])
  await h.tick()
  expect(states()).toEqual(['succeeded', 'succeeded', 'done'])
  expect(saved()).toEqual({ 'report.md': '보고서' })
})

test('복사한 뒤 기록하기 전에 꺼져도 파일은 하나다', async () => {
  await approved()
  await crashAt((real, ...args) => real(...args))
  expect(effectStates()).toEqual(['planned'])
  disk.copy = async () => { throw new Error('다시 복사하면 안 된다') }
  await h.tick()
  expect(states()).toEqual(['succeeded', 'succeeded', 'done'])
  expect(saved()).toEqual({ 'report.md': '보고서' })
})

test('일부만 써진 파일이 있으면 needs_check로 두고 건드리지 않는다', async () => {
  await approved()
  await crashAt(async (_r, _s, path) => writeFileSync(path, '일부'))
  await h.tick()
  await h.tick()
  expect(states()).toEqual(['needs_check', 'needs_check', 'needs_check'])
  expect(saved()).toEqual({ 'report.md': '일부' })
})

test('이어서 복사할 때 같은 이름이 먼저 생기면 새 이름으로 저장하지 않고 확인을 기다린다', async () => {
  await approved()
  await crashAt(async () => {})
  disk.copy = (real, ...args) => { writeFileSync(args[1], '일부'); return real(...args) }
  await h.tick()
  expect(states()).toEqual(['needs_check', 'needs_check', 'needs_check'])
  expect(saved()).toEqual({ 'report.md': '일부' })
})

test('done으로 적은 뒤 단계를 끝내기 전에 꺼져도 다시 저장하지 않는다', async () => {
  await approved()
  await crashAt((real, ...args) => real(...args))
  h.db.prepare("UPDATE effects SET state = 'done'").run()
  renameSync(at(), at('옮긴 것.md'))
  await h.tick()
  expect(states()).toEqual(['succeeded', 'succeeded', 'done'])
  expect(Object.keys(saved())).toEqual(['옮긴 것.md'])
})

test.each<[string, (path: string) => void]>([
  ['바뀐', (p) => writeFileSync(p, '다른 글')],
  ['없어진', (p) => rmSync(p)],
])('%s 사본은 아무것도 계획하지 않고 실패한다', async (_n, damage) => {
  await approved()
  damage(join(h.tmp, 'artifacts', sha('보고서')))
  await h.tick()
  expect(states()).toEqual(['failed', 'failed'])
  expect(reason()).toContain(join(h.tmp, 'artifacts', sha('보고서')))
  expect(saved()).toEqual({})
})

test('계획한 뒤 꺼진 사이에 사본이 없어지면 반영 기록도 실패다', async () => {
  await approved()
  await crashAt(async () => {})
  rmSync(join(h.tmp, 'artifacts', sha('보고서')))
  await h.tick()
  expect([...states(), saved()]).toEqual(['failed', 'failed', 'failed', {}])
})

const sql = (text: string) => () => { h.db.prepare(text).run() }
test.each<[string, () => void]>([
  ['무효가 된 승인', sql("UPDATE approvals SET state = 'invalidated'")],
  ['모르는 상태의 승인', sql("UPDATE approvals SET state = 'future'")],
  ['승인 기록 없음', sql('DELETE FROM approvals')],
  ['해시와 맞지 않는 목록', sql("UPDATE approvals SET artifact_hash = 'x'")],
  ['읽을 수 없는 목록', sql("UPDATE approvals SET payload = 'x'")],
  ['승인한 것과 다른 산출물', sql(`UPDATE artifacts SET sha256 = '${sha('다른 글')}'`)],
  ['산출물 기록 없음', sql('DELETE FROM artifacts')],
])('%s이면 저장하지 않고 실패한다', async (_n, change) => {
  await approved()
  change()
  await h.tick()
  expect(states()).toEqual(['failed', 'failed'])
  expect(saved()).toEqual({})
})

test('지난 시도의 승인으로는 저장하지 않는다', async () => {
  await approved()
  h.db.prepare(
    `INSERT INTO steps (id, run_id, step_key, kind, status, attempt)
     SELECT 'c2', run_id, step_key, kind, 'succeeded', 2 FROM steps WHERE step_key = 'confirm'`,
  ).run()
  await h.tick()
  expect([...states(), saved()]).toEqual(['failed', 'failed', {}])
})

test('되돌아가 새로 승인받으면 새 내용을 저장한다', async () => {
  await approved(yaml(', onFail: { retryStep: make }'), '첫 글')
  disk.copy = async () => { throw fail('ENOSPC') }
  await h.tick()
  disk.copy = undefined
  expect([h.run(), h.attempts('publish'), h.stepRow('make').feedback]).toEqual(['running', 2, expect.stringContaining(at())])
  h.runner.finish(0, { '문서/report.md': '새 글' })
  await h.tick()
  approve()
  await h.tick()
  expect([h.run(), ...effectStates()]).toEqual(['succeeded', 'failed', 'done'])
  expect(saved()).toEqual({ 'report.md': '새 글' })
})

test('실패한 저장을 다시 시도하면 같은 기록으로 새로 계획한다', async () => {
  await approved(yaml(', onFail: { retryStep: publish }'))
  let calls = 0
  disk.copy = (real, ...args) => {
    if (++calls > 1) return real(...args)
    writeFileSync(at('report (2).md'), '')
    return Promise.reject(fail('EACCES'))
  }
  await h.tick()
  expect([h.run(), h.attempts('publish'), ...effectStates()]).toEqual(['succeeded', 2, 'done'])
  expect(h.events('effect.status').map((e) => e.to)).toEqual(['failed', 'planned', 'done'])
})

test('복사하는 사이에 취소돼도 저장한 것은 done으로 남고 실행은 cancelled다', async () => {
  const run = await approved()
  disk.copy = async (real, ...args) => {
    await h.engine.cancelRun(run, '그만')
    await real(...args)
  }
  await h.tick()
  expect(states()).toEqual(['cancelled', 'cancelled', 'done'])
  expect(h.stepRow('publish').result).toBeNull()
  expect(saved()).toEqual({ 'report.md': '보고서' })
})

test('사본을 확인하는 사이에 취소되면 저장하지 않는다', async () => {
  const run = await approved()
  const tick = h.tick()
  for (let i = 0; i < 1000 && h.step('publish') !== 'running'; i++) await Promise.resolve()
  // 파일 읽기는 이벤트 루프가 돌아야 끝나므로, 여기서는 항상 사본을 읽는 중이다.
  for (let i = 0; i < 100; i++) await Promise.resolve()
  expect([h.step('publish'), ...effectStates()]).toEqual(['running'])
  await h.engine.cancelRun(run, '그만')
  await tick
  expect([...states(), saved()]).toEqual(['cancelled', 'cancelled', {}])
})

test.each<[string, NonNullable<typeof disk.copy>, string]>([
  ['복사하기 전이면 failed', async () => {}, 'failed'],
  ['복사한 뒤면 done', (real, ...args) => real(...args), 'done'],
  ['복사하던 중이면 needs_check', async (_r, _s, path) => writeFileSync(path, '일부'), 'needs_check'],
])('꺼진 뒤 취소하면 남은 계획을 실제 파일에 맞춘다: %s', async (_n, copy, state) => {
  const run = await approved()
  await crashAt(copy)
  const before = saved()
  await h.engine.cancelRun(run, '그만')
  await h.tick()
  expect(states()).toEqual(['cancelled', 'cancelled', state])
  expect(saved()).toEqual(before)
})

test('복사하는 사이에 lease를 잃으면 planned로 두고, 다음 Hub가 이어받는다', async () => {
  await approved()
  disk.copy = async (real, ...args) => { await real(...args); loseLease() }
  await expect(h.tick()).rejects.toThrow(LeaseLostError)
  expect(states()).toEqual(['running', 'running', 'planned'])
  disk.copy = undefined
  h.db.prepare('UPDATE leases SET expires_at = 0').run()
  await h.restart().tick()
  expect(states()).toEqual(['succeeded', 'succeeded', 'done'])
  expect(saved()).toEqual({ 'report.md': '보고서' })
})

test.each<['succeeded' | 'failed', string[]]>([
  ['succeeded', ['running', 'succeeded', 'done']],
  ['failed', ['failed', 'failed', 'failed']],
])('확인을 %s로 확정하면 반영 기록도 따라가고 파일은 그대로다', async (outcome, expected) => {
  await approved()
  await crashAt(async (_r, _s, path) => writeFileSync(path, '일부'))
  await h.tick()
  await h.engine.resolveStep(h.stepRow('publish').id, outcome)
  expect(states()).toEqual(expected)
  expect(JSON.parse(effects()[0]!.result)).toMatchObject({ confirmedBy: 'user' })
  await h.tick()
  expect(h.run()).toBe(outcome)
  expect(saved()).toEqual({ 'report.md': '일부' })
})

test('저장을 시도하지 않은 단계는 성공으로 확정할 수 없다', async () => {
  await approved()
  h.db.prepare("UPDATE steps SET status = 'future' WHERE step_key = 'publish'").run()
  await h.tick()
  expect(states()).toEqual(['needs_check', 'needs_check'])
  await expect(h.engine.resolveStep(h.stepRow('publish').id, 'succeeded')).rejects.toThrow('저장을 시도한 기록이 없')
  expect(states()).toEqual(['needs_check', 'needs_check'])
  await h.engine.resolveStep(h.stepRow('publish').id, 'failed')
  expect(states()).toEqual(['failed', 'failed'])
})

test('이 버전이 모르는 반영 상태는 확인으로 넘긴다', async () => {
  await approved()
  await crashAt(async () => {})
  h.db.prepare("UPDATE effects SET state = 'future'").run()
  await h.tick()
  expect([...states(), saved()]).toEqual(['needs_check', 'needs_check', 'needs_check', {}])
})

test('일시정지한 동안에는 저장을 시작하지 않는다', async () => {
  await approved()
  h.works.setStatus('w', 'paused')
  await h.tick()
  expect([h.step('publish'), saved()]).toEqual(['pending', {}])
})

test('file.publish가 아닌 동작은 시작하지 않고 확인으로 넘긴다', async () => {
  await approved()
  h.db.prepare("UPDATE work_versions SET definition = replace(definition, 'file.publish', 'email.send')").run()
  await h.tick()
  expect(states()).toEqual(['needs_check', 'pending'])
  expect(h.events('run.status').at(-1).reason).toContain('email.send')
})

/** 새 버전의 Hub가 남긴 메일 발송 기록. 파일 경로가 없고 key와 result의 형식도 모른다. */
const addMail = (runId: string, state: string) =>
  h.db.prepare("INSERT INTO effects (key, run_id, action, target, state, result) VALUES (?, ?, 'email.send', 'boss', ?, '모르는 형식')")
    .run(`mail ${runId} ${state}`, runId, state)

test('확인을 기다리거나 보내던 메일이 있어도 파일 저장을 막지 않는다', async () => {
  const run = await approved()
  addMail(run, 'needs_check')
  addMail(run, 'planned')
  await h.tick()
  expect([h.run(), saved()]).toEqual(['succeeded', { 'report.md': '보고서' }])
})

test('경로를 정하지 않은 저장 기록은 이름을 차지하지 않는다', async () => {
  const run = await approved()
  h.db.prepare("INSERT INTO effects (key, run_id, action, target, state, result) VALUES ('x', ?, 'file.publish', 'reports', 'needs_check', '{}')").run(run)
  await h.tick()
  expect([h.run(), saved()]).toEqual(['succeeded', { 'report.md': '보고서' }])
})

test('끝난 실행에 남은 메일 기록은 건드리지 않는다', async () => {
  const run = await approved()
  await h.engine.cancelRun(run, '그만')
  addMail(run, 'planned')
  await h.tick()
  expect(effects()).toMatchObject([{ action: 'email.send', state: 'planned', result: '모르는 형식' }])
})

test('정의를 읽을 수 없어도 실패로 확정하면 반영 기록이 따라간다', async () => {
  const run = await approved()
  addMail(run, 'needs_check')
  await crashAt(async () => {})
  h.db.prepare("UPDATE work_versions SET definition = 'future: 1'").run()
  await h.tick()
  expect(states()).toEqual(['needs_check', 'needs_check', 'needs_check', 'planned'])
  await h.engine.resolveStep(h.stepRow('publish').id, 'failed')
  expect(states()).toEqual(['failed', 'failed', 'needs_check', 'failed'])
  expect(JSON.parse(h.stepRow('publish').result!)).toMatchObject({ outcome: 'failed', path: at(), found: 'not_checked' })
})

test('저장하던 단계의 정의를 읽을 수 없었어도 이어 가면 한 번만 저장한다', async () => {
  await approved()
  await crashAt((real, ...args) => real(...args))
  const text = h.db.prepare('SELECT definition FROM work_versions').pluck().get()
  h.db.prepare("UPDATE work_versions SET definition = 'future: 1'").run()
  await h.tick()
  h.db.prepare('UPDATE work_versions SET definition = ?').run(text)
  h.engine.resumeRun(h.stepRow('publish').run_id)
  await h.tick()
  expect([...states(), saved()]).toEqual(['succeeded', 'succeeded', 'done', { 'report.md': '보고서' }])
})

test('같은 키는 두 번 저장하지 않는다', async () => {
  const runId = await approved()
  const stepId = h.stepRow('publish').id
  h.db.prepare("UPDATE steps SET status = 'running' WHERE id = ?").run(stepId)
  const sha256 = sha('보고서')
  const publish = () => publishFile(h.ctx, {
    runId, stepId, stepKey: 'publish', target: 'reports', dir, name: 'report.md', sha256, source: join(h.tmp, 'artifacts', sha256),
  })
  const a = await publish()
  const b = await publish()
  expect(a).toEqual({ state: 'done', path: at() })
  expect(b).toEqual(a)
  expect(readdirSync(dir)).toHaveLength(1)
})

const away = () => renameSync(dir, `${dir} 잠시`)
const back = () => renameSync(`${dir} 잠시`, dir)

test('복사한 뒤 꺼지고 폴더가 사라졌다 돌아와도 두 번 저장하지 않는다', async () => {
  await approved(yaml(', onFail: { retryStep: make, max: 3 }'))
  await crashAt((real, ...args) => real(...args))
  away()
  await h.tick()
  expect(states()).toEqual(['needs_check', 'needs_check', 'needs_check'])
  expect(reason()).toContain(at())
  expect(reason()).toContain('폴더를 확인할 수 없습니다')
  back()
  await h.tick()
  expect([saved(), h.attempts('make')]).toEqual([{ 'report.md': '보고서' }, 1])
})

test('꺼진 뒤 취소한 저장은 폴더가 없으면 확인 대상으로 남긴다', async () => {
  const run = await approved()
  await crashAt((real, ...args) => real(...args))
  away()
  await h.engine.cancelRun(run, '그만')
  await h.tick()
  expect(states()).toEqual(['cancelled', 'cancelled', 'needs_check'])
  expect(JSON.parse(effects()[0]!.result)).toMatchObject({ found: 'unreachable', reason: expect.stringContaining(at()) })
  back()
  expect(saved()).toEqual({ 'report.md': '보고서' })
})

test.each(['EIO', 'ENOENT'])('복사가 %s로 끝난 뒤 폴더에 닿을 수 없으면 확인을 기다린다', async (code) => {
  await approved()
  disk.copy = async (real, ...args) => { await real(...args); away(); throw fail(code) }
  await h.tick()
  expect(states()).toEqual(['needs_check', 'needs_check', 'needs_check'])
  back()
  expect(saved()).toEqual({ 'report.md': '보고서' })
})

test('Node가 쓰다 만 파일을 지웠고 폴더를 읽을 수 있으면 실패다', async () => {
  await approved()
  disk.copy = async (_r, _s, path) => { writeFileSync(path, '일부'); rmSync(path); throw fail('ENOSPC') }
  await h.tick()
  expect([...states(), saved()]).toEqual(['failed', 'failed', 'failed', {}])
})

test('확인을 기다리는 다른 저장이 정해 둔 이름은 비어 있어도 쓰지 않는다', async () => {
  await approved()
  disk.copy = async () => {}
  await h.tick()
  disk.copy = undefined
  expect([effectStates(), saved()]).toEqual([['needs_check'], {}])

  // 같은 폴더를 다른 경로로 적은 업무
  const link = join(h.tmp, '지름길')
  symlinkSync(dir, link, 'junction')
  await approved(yaml('', 'report.md', 'w2', link), '둘째')
  await h.tick()
  expect(saved()).toEqual({ 'report (2).md': '둘째' })

  const other = join(h.tmp, '다른 폴더')
  mkdirSync(other)
  await approved(yaml('', 'report.md', 'w3', other), '셋째')
  await h.tick()
  expect(readdirSync(other)).toEqual(['report.md'])
})

test('폴더 목록은 트랜잭션 밖에서 읽고, 그사이 취소되면 저장하지 않는다', async () => {
  const run = await approved()
  const inside: boolean[] = []
  disk.list = async (path) => {
    if (path !== dir) return
    inside.push(h.db.inTransaction)
    await h.engine.cancelRun(run, '그만')
  }
  await h.tick()
  expect(inside).toEqual([false])
  expect([...states(), saved()]).toEqual(['cancelled', 'cancelled', {}])
})

test('폴더 목록을 읽는 사이에 같은 저장이 끝났으면 다시 저장하지 않는다', async () => {
  const runId = await approved()
  const stepId = h.stepRow('publish').id
  h.db.prepare("UPDATE steps SET status = 'running' WHERE id = ?").run(stepId)
  const sha256 = sha('보고서')
  const publish = () => publishFile(h.ctx, {
    runId, stepId, stepKey: 'publish', target: 'reports', dir, name: 'report.md', sha256, source: join(h.tmp, 'artifacts', sha256),
  })
  let lists = 0
  disk.list = async () => { if (++lists === 1) await publish() }
  expect(await publish()).toEqual({ state: 'done', path: at() })
  expect(lists).toBeGreaterThan(1)
  expect(saved()).toEqual({ 'report.md': '보고서' })
})

test.each<[string, NonNullable<typeof disk.copy>]>([
  ['differs', async (_r, _s, path) => writeFileSync(path, '일부')],
  ['missing', async () => {}],
  ['unreachable', async () => away()],
])('성공으로 확정하면 확인을 기다리기 시작할 때 본 것(%s)을 남긴다', async (found, copy) => {
  await approved()
  disk.copy = copy
  await h.tick()
  const foundAt = h.clock.now()
  h.clock.advance(5000)
  await h.engine.resolveStep(h.stepRow('publish').id, 'succeeded')
  const seen = { path: at(), sha256: sha('보고서'), found, foundAt, confirmedBy: 'user' }
  expect(JSON.parse(h.stepRow('publish').result!)).toEqual({ ...seen, outcome: 'succeeded' })
  expect(JSON.parse(effects()[0]!.result)).toMatchObject(seen)
})

test('모르는 반영 상태에서 저장된 파일이 맞으면 그렇게 적고, 보지 않은 것은 보지 않았다고 적는다', async () => {
  const confirm = async () => {
    await h.engine.resolveStep(h.stepRow('publish').id, 'succeeded')
    return JSON.parse(h.stepRow('publish').result!)
  }
  await approved()
  await crashAt((real, ...args) => real(...args))
  h.db.prepare("UPDATE effects SET state = 'future'").run()
  await h.tick()
  expect(await confirm()).toMatchObject({ path: at(), found: 'matched' })
  await h.tick()

  h.startRun('w')
  await make('새 글')
  approve()
  await crashAt((real, ...args) => real(...args))
  h.db.prepare("UPDATE steps SET status = 'future' WHERE status = 'running'").run()
  await h.tick()
  const result = await confirm()
  expect(result).toMatchObject({ path: at('report (2).md'), sha256: sha('새 글'), found: 'not_checked' })
  expect(result).not.toHaveProperty('foundAt')
})

test('모르는 오류 코드는 한국어 문장과 코드로 알린다', async () => {
  await approved()
  disk.copy = async () => { throw Object.assign(new Error('EWEIRD: raw english message'), { code: 'EWEIRD' }) }
  await h.tick()
  expect(reason()).toBe(`저장하지 못했습니다: ${at()} (알 수 없는 파일 오류입니다 [EWEIRD])`)
})
