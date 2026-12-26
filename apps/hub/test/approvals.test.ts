import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { artifactHash, type Decision, type Verdict } from '../src/approvals/approvals.ts'
import { type Hub, setupHub } from './fakes.ts'

let h: Hub
beforeEach(() => { h = setupHub() })
afterEach(() => h.close())

const work = (steps: string[]) => `id: w
name: 시험
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
steps:
${steps.map((s) => `  - { ${s} }`).join('\n')}
`
const DRAFT = 'id: draft, kind: agent, goal: 주간 보고서를 쓴다, output: report.md'
const confirm = (more = 'show: [report.md], onReject: { retryStep: draft }', needs = 'draft') =>
  `id: confirm, kind: approval, needs: [${needs}], ${more}`
const AFTER = 'id: after, kind: script, needs: [confirm], run: a.py'
const basic = work([DRAFT, confirm(), AFTER])

interface Row {
  id: string; step_id: string; run_id: string; work_id: string; kind: string; payload: string; artifact_hash: string
  state: string; reason: string | null; decided_by: string | null; decided_via: string | null; decided_at: number | null
  created_at: number
}
const approvals = () => h.db.prepare('SELECT * FROM approvals ORDER BY rowid').all() as Row[]
const last = () => approvals().at(-1)!
const states = () => approvals().map((a) => a.state)
const shown = (row = last()) => JSON.parse(row.payload).shown as { name: string; sha256: string; path?: string; damaged?: boolean }[]
const decision = (verdict: Verdict, reason?: string, row = last()): Decision =>
  ({ verdict, reason, artifactHash: row.artifact_hash, by: 'me', via: 'web' })
const decide = (verdict: Verdict, reason?: string, row = last()) => h.engine.decide(row.id, decision(verdict, reason, row))
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const lastBody = () => h.transport.sent.at(-1)!.msg.body

/** 지금 보낸 지시에 산출물을 만들어 완료로 보고한다. */
async function draft(content = '보고서') {
  await h.tick()
  const { runId, stepId } = h.transport.sent.at(-1)!.msg
  const file = join(h.runDir('w'), 'out', 'report.md')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  expect(h.engine.completeStep('w', { runId: runId!, stepId: stepId!, outputs: [], summary: '' })).toEqual({ ok: true })
  await h.tick()
}
async function waiting(yaml = basic) {
  h.start(yaml)
  await draft()
}
const statuses = () => [h.run(), h.step('confirm')]

test('승인 단계는 보여 줄 산출물의 해시를 담은 승인을 만들고 기다린다', async () => {
  await waiting()
  expect(statuses()).toEqual(['waiting_approval', 'waiting'])
  expect(approvals()).toMatchObject([
    { work_id: 'w', step_id: h.stepRow('confirm').id, kind: 'step', state: 'pending', created_at: h.clock.now() },
  ])
  expect(shown()).toEqual([{ name: 'report.md', sha256: sha('보고서'), path: join(h.tmp, 'artifacts', sha('보고서')) }])
  expect(last().artifact_hash).toBe(artifactHash(shown()))
  await h.restart().tick()
  expect([approvals().length, h.step('after')]).toEqual([1, 'pending'])
})

test('artifactHash는 순서와 덧붙은 값에 상관없이 이름과 해시로만 정한다', () => {
  const list = [{ name: 'b', sha256: '2', path: 'x' }, { name: 'a', sha256: '1' }]
  expect(artifactHash(list)).toBe(sha('[{"name":"a","sha256":"1"},{"name":"b","sha256":"2"}]'))
})

test('산출물이 없는 단계는 키를 정렬한 결과의 해시로, 산출물이 있는 단계는 그 산출물로 보여 준다', async () => {
  h.start(work([DRAFT, 'id: v, kind: check, needs: [draft], run: v.py', confirm('show: [draft, v]', 'v')]))
  await draft()
  h.runner.finish(0, {}, { tail: '통과' })
  await h.tick()
  const sorted = '{"exitCode":0,"outputExceeded":false,"outputTail":"통과","timedOut":false}'
  expect(shown().map(({ name, sha256 }) => ({ name, sha256 }))).toEqual([
    { name: 'draft', sha256: sha('보고서') },
    { name: 'v', sha256: sha(sorted) },
  ])
})

test('결과가 없는 단계는 null의 해시다', async () => {
  h.start(work(['id: v, kind: check, run: v.py', confirm('show: [v]', 'v')]))
  await h.tick()
  h.db.prepare("UPDATE steps SET status = 'needs_check' WHERE step_key = 'v'").run()
  h.db.prepare("UPDATE runs SET status = 'needs_check'").run()
  h.runner.forget(h.stepRow('v').id)
  await h.engine.resolveStep(h.stepRow('v').id, 'succeeded')
  h.db.prepare("UPDATE steps SET result = NULL WHERE step_key = 'v'").run()
  await h.tick()
  expect(shown()).toEqual([{ name: 'v', sha256: sha('null') }])
})

test('승인하면 다음 단계로 간다', async () => {
  await waiting()
  expect(decide('approve')).toEqual({ applied: true, state: 'approved' })
  expect(statuses()).toEqual(['running', 'succeeded'])
  expect(last()).toMatchObject({ state: 'approved', decided_by: 'me', decided_via: 'web', decided_at: h.clock.now(), reason: null })
  expect(JSON.parse(h.stepRow('confirm').result!)).toMatchObject({ verdict: 'approve' })
  // 판정은 다음 단계를 시작하지 않는다.
  expect(h.runner.started).toHaveLength(0)
  await h.tick()
  expect(h.runner.started).toHaveLength(1)
})

test('일시정지 중에도 판정하지만 다음 단계는 다시 켤 때까지 시작하지 않는다', async () => {
  await waiting()
  h.works.setStatus('w', 'paused')
  expect(decide('approve').applied).toBe(true)
  await h.tick()
  expect([h.step('after'), h.runner.started.length]).toEqual(['pending', 0])
  h.works.setStatus('w', 'active')
  await h.tick()
  expect(h.runner.started).toHaveLength(1)
})

test('반려하면 사유를 남기고 실행이 cancelled로 끝난다', async () => {
  await waiting()
  expect(decide('reject', '필요 없다')).toEqual({ applied: true, state: 'rejected' })
  expect(statuses()).toEqual(['cancelled', 'cancelled'])
  expect(last()).toMatchObject({ state: 'rejected', reason: '필요 없다', decided_by: 'me' })
  expect(JSON.parse(h.stepRow('confirm').result!)).toMatchObject({ verdict: 'reject', reason: '필요 없다' })
  expect(h.events('run.status').at(-1)).toMatchObject({ to: 'cancelled', reason: '필요 없다' })
  await h.tick()
  expect(h.runner.started).toHaveLength(0)
})

test('수정 요청은 onReject 단계로 되돌리고 의견을 지시에 넣는다', async () => {
  await waiting()
  expect(decide('changes', '표를 추가')).toEqual({ applied: true, state: 'changes_requested' })
  expect(statuses()).toEqual(['running', 'pending'])
  expect([h.attempts('draft'), h.attempts('confirm'), h.attempts('after')]).toEqual([2, 2, 1])
  expect(h.events('step.status').at(-1)).toMatchObject({ to: 'cancelled', reason: '표를 추가' })
  await h.tick()
  expect(lastBody()).toContain('표를 추가')
  await draft('표를 넣은 보고서')
  expect(states()).toEqual(['changes_requested', 'pending'])
  expect(shown()[0]!.sha256).toBe(sha('표를 넣은 보고서'))
})

type Bad = (ok: Decision) => unknown
const set = (more: object): Bad => (ok) => ({ ...ok, ...more })

test.each<[string, Bad, string, unknown?]>([
  ['onReject가 없으면 수정 요청을 거부한다', set({ verdict: 'changes', reason: '고쳐' }), '수정 요청을 받지 않는'],
  ['수정 요청에는 사유가 있어야 한다', set({ verdict: 'changes' }), '사유'],
  ['반려에는 사유가 있어야 한다', set({ verdict: 'reject', reason: '  \n ' }), '사유'],
  ['사유는 10,000자까지다', set({ verdict: 'reject', reason: 'x'.repeat(10_001) }), '10000자'],
  ['승인의 사유도 10,000자까지다', set({ reason: 'x'.repeat(10_001) }), '10000자'],
  ['모르는 판정은 받지 않는다', set({ verdict: 'ok', reason: '사유' }), '판정'],
  ['판정이 null이면 받지 않는다', () => null, '형식'],
  ['판정이 없으면 받지 않는다', () => undefined, '형식'],
  ['판정이 객체가 아니면 받지 않는다', () => 'approve', '형식'],
  ['artifactHash가 없으면 받지 않는다', set({ artifactHash: undefined }), 'artifactHash'],
  ['artifactHash가 빈 글자면 받지 않는다', set({ artifactHash: '  ' }), 'artifactHash'],
  ['artifactHash가 글자가 아니면 받지 않는다', set({ artifactHash: 5 }), 'artifactHash'],
  ['by가 없으면 받지 않는다', set({ by: undefined }), 'by'],
  ['by가 빈 글자면 받지 않는다', set({ by: ' ' }), 'by'],
  ['by가 글자가 아니면 받지 않는다', set({ by: 5 }), 'by'],
  ['via가 없으면 받지 않는다', set({ via: undefined }), 'via'],
  ['채팅으로는 승인하지 않는다', set({ via: 'chat' }), 'via'],
  ['승인 id가 글자가 아니면 받지 않는다', (ok) => ok, '승인이 없습니다', 5],
  ['승인 id가 없으면 받지 않는다', (ok) => ok, '승인이 없습니다', null],
  ['승인 id가 객체면 받지 않는다', (ok) => ok, '승인이 없습니다', {}],
])('%s', async (_n, bad, message, id) => {
  await waiting(work([DRAFT, confirm('show: [report.md]')]))
  const target = id === undefined ? last().id : id
  expect(() => h.engine.decide(target as string, bad(decision('approve')) as Decision)).toThrow(message)
  expect([states(), statuses()]).toEqual([['pending'], ['waiting_approval', 'waiting']])
  expect(last().decided_by).toBeNull()
})

test.each<Verdict>(['approve', 'changes', 'reject'])('화면에 보인 것과 다른 해시의 %s는 적용하지 않고 새 승인을 만든다', async (verdict) => {
  await waiting()
  const first = last()
  expect(h.engine.decide(first.id, { ...decision(verdict, '사유'), artifactHash: 'x' })).toEqual({ applied: false, state: 'invalidated' })
  expect([states(), statuses()]).toEqual([['invalidated', 'pending'], ['waiting_approval', 'waiting']])
  expect(last()).toMatchObject({ step_id: first.step_id, artifact_hash: first.artifact_hash, decided_by: null })
  expect(h.attempts('draft')).toBe(1)
  expect(decide('approve').applied).toBe(true)
})

test.each([['바뀐', (p: string) => writeFileSync(p, '다른 글')], ['없어진', (p: string) => rmSync(p)]])(
  '보관한 사본이 %s 승인은 무효가 된다',
  async (_n, damage) => {
    await waiting()
    damage(shown()[0]!.path!)
    expect(decide('approve')).toEqual({ applied: false, state: 'invalidated' })
    expect([states(), statuses(), shown()[0]!.damaged]).toEqual([['invalidated', 'pending'], ['waiting_approval', 'waiting'], expect.any(String)])
    // 손상된 채로는 몇 번을 눌러도 승인되지 않는다.
    expect(decide('approve').state).toBe('invalidated')
    expect(statuses()).toEqual(['waiting_approval', 'waiting'])
  },
)

test('손상됨으로 보여 준 승인은 사본이 돌아와도 승인되지 않고 새로 보여 준 뒤에 받는다', async () => {
  await waiting()
  const path = shown()[0]!.path!
  writeFileSync(path, '다른 글')
  decide('approve')
  writeFileSync(path, '보고서')
  expect(decide('approve')).toEqual({ applied: false, state: 'invalidated' })
  expect(shown()[0]!.damaged).toBeUndefined()
  expect(decide('approve').applied).toBe(true)
})

test.each<[Verdict, string]>([['changes', 'changes_requested'], ['reject', 'rejected']])(
  '사본이 손상돼도 %s는 할 수 있다',
  async (verdict, state) => {
    await waiting()
    rmSync(shown()[0]!.path!)
    expect(decide(verdict, '다시')).toEqual({ applied: true, state })
  },
)

test('두 번 눌러도 한 번만 적용된다', async () => {
  await waiting()
  expect(decide('approve').applied).toBe(true)
  const before = h.db.prepare('SELECT COUNT(*) FROM events').pluck().get()
  expect(decide('reject', '늦게')).toEqual({ applied: false, state: 'approved' })
  expect(h.engine.decide(last().id, { ...decision('approve'), artifactHash: 'x' })).toEqual({ applied: false, state: 'approved' })
  expect(decide('changes')).toEqual({ applied: false, state: 'approved' })
  expect(h.db.prepare('SELECT COUNT(*) FROM events').pluck().get()).toBe(before)
})

test('되돌린 뒤에는 이전 승인을 쓸 수 없다', async () => {
  h.start(work([DRAFT, confirm(), 'id: v, kind: check, needs: [confirm], run: v.py, onFail: { retryStep: draft, max: 1 }']))
  await draft('첫 글')
  const first = last()
  decide('approve')
  await h.tick()
  h.runner.finish(1)
  await h.tick()
  await draft('새 글')
  expect([h.attempts('confirm'), ...statuses()]).toEqual([2, 'waiting_approval', 'waiting'])
  expect(last()).toMatchObject({ state: 'pending', step_id: h.stepRow('confirm').id })
  expect(decide('approve', undefined, first)).toEqual({ applied: false, state: 'approved' })
  expect(statuses()).toEqual(['waiting_approval', 'waiting'])
  expect(h.engine.decide(last().id, { ...decision('approve'), artifactHash: first.artifact_hash }).state).toBe('invalidated')
})

test('실행을 취소하면 기다리던 승인은 무효가 된다', async () => {
  await waiting()
  await h.engine.cancelRun(last().run_id, '그만')
  expect(states()).toEqual(['invalidated'])
  expect(decide('approve')).toEqual({ applied: false, state: 'invalidated' })
  expect(statuses()).toEqual(['cancelled', 'cancelled'])
})

test('승인 단계는 사용자가 성공으로 확정할 수 없다', async () => {
  await waiting()
  h.db.prepare("UPDATE steps SET status = 'needs_check' WHERE step_key = 'confirm'").run()
  h.db.prepare("UPDATE runs SET status = 'needs_check'").run()
  expect(() => decide('approve')).toThrow('승인을 기다리는')
  await expect(h.engine.resolveStep(h.stepRow('confirm').id, 'succeeded')).rejects.toThrow('승인 단계')
  await h.engine.resolveStep(h.stepRow('confirm').id, 'failed')
  expect(states()).toEqual(['invalidated'])
})

test.each(['diff', 'review'])('show의 %s는 켤 수 없고, 만나면 확인으로 넘긴다', async (item) => {
  const yaml = work([DRAFT, confirm(`show: [report.md, ${item}]`)])
  const { workId } = h.works.create(yaml, {})
  expect(h.works.activate(workId).map((p) => p.path)).toEqual(['steps.1.show.1'])

  h.db.prepare('UPDATE works SET status = ?').run('active')
  h.startRun(workId)
  await draft()
  expect([approvals(), h.step('confirm'), h.run()]).toEqual([[], 'pending', 'needs_check'])
  expect(h.events('run.status').at(-1).reason).toContain(`show: ${item}`)
})

test('뒤 단계의 id와 같은 diff, review는 보여 줄 내용이 아니다', async () => {
  const yaml = work([
    DRAFT, confirm('show: [report.md, review]'), 'id: review, kind: check, needs: [confirm], run: r.py',
  ])
  const { workId } = h.works.create(yaml, { 'scripts/r.py': '1' })
  expect(h.works.activate(workId).map((p) => p.path)).toEqual(['steps.1.show.1'])

  h.db.prepare('UPDATE works SET status = ?').run('active')
  h.startRun(workId)
  await draft()
  expect([approvals(), h.step('confirm'), h.run()]).toEqual([[], 'pending', 'needs_check'])
})

test('show의 이름이 뒤 단계의 산출물과 같아도 앞 단계를 보여 준다', async () => {
  h.start(work([
    'id: v, kind: check, run: v.py', confirm('show: [v]', 'v'), 'id: late, kind: script, needs: [confirm], run: l.py, output: v',
  ]))
  await h.tick()
  h.runner.finish(0, {}, { tail: '통과' })
  await h.tick()
  expect(shown()).toEqual([{ name: 'v', sha256: sha('{"exitCode":0,"outputExceeded":false,"outputTail":"통과","timedOut":false}') }])
})

test('성공하지 않은 단계는 보여 주지 않는다', async () => {
  await waiting()
  h.db.prepare("UPDATE steps SET status = 'failed' WHERE step_key = 'draft'").run()
  expect(() => h.engine.decide(last().id, { ...decision('approve'), artifactHash: 'x' })).toThrow('성공하지 않은')
  expect(states()).toEqual(['pending'])
})

test.each<[string, (p: string) => void, string]>([
  ['바뀐', (p) => writeFileSync(p, '다른 글'), '사본의 내용이 바뀌었습니다'],
  ['없어진', (p) => rmSync(p), '사본을 읽을 수 없습니다'],
  ['읽을 수 없는', (p) => { rmSync(p); mkdirSync(p) }, '사본을 읽을 수 없습니다'],
])('%s 사본은 그 이유를 이벤트와 표시에 남긴다', async (_n, damage, reason) => {
  await waiting()
  damage(shown()[0]!.path!)
  expect(decide('approve').state).toBe('invalidated')
  expect(h.events('approval.status').at(-1)).toMatchObject({ to: 'invalidated', reason })
  expect(shown()[0]!.damaged).toBe(reason)
})

test('해시가 다른 것은 사본 손상과 다른 이유를 남긴다', async () => {
  await waiting()
  h.engine.decide(last().id, { ...decision('approve'), artifactHash: 'x' })
  expect(h.events('approval.status').at(-1).reason).toBe('보여 준 해시와 다릅니다')
})

/** 앞 단계의 상태를 새 버전이 쓴 모르는 값으로 바꾸고 tick으로 만난다. */
async function unknownStatus(key: string) {
  await waiting()
  h.db.prepare("UPDATE steps SET status = 'future' WHERE step_key = ?").run(key)
  await h.tick()
}

test('승인을 기다리다 모르는 단계 상태를 만나면 확인으로 넘기고, 확정하면 새 승인을 만든다', async () => {
  await unknownStatus('draft')
  expect([h.run(), h.step('draft'), ...states()]).toEqual(['needs_check', 'needs_check', 'invalidated'])
  expect(decide('approve')).toEqual({ applied: false, state: 'invalidated' })
  await h.tick()
  expect(states()).toEqual(['invalidated'])

  await h.engine.resolveStep(h.stepRow('draft').id, 'succeeded')
  expect(h.run()).toBe('running')
  await h.restart().tick()
  await h.tick()
  expect([...states(), ...statuses()]).toEqual(['invalidated', 'pending', 'waiting_approval', 'waiting'])
  expect(decide('approve').applied).toBe(true)
  await h.tick()
  expect(h.runner.started).toHaveLength(1)
})

test('승인 단계의 상태를 모르면 실패로 확정할 수 있다', async () => {
  await unknownStatus('confirm')
  expect([...statuses(), ...states()]).toEqual(['needs_check', 'needs_check', 'invalidated'])
  await h.engine.resolveStep(h.stepRow('confirm').id, 'failed')
  expect(h.run()).toBe('failed')
})

test('승인 단계의 상태를 몰랐어도 이어 가면 새 승인을 만든다', async () => {
  await unknownStatus('confirm')
  h.engine.resumeRun(h.stepRow('confirm').run_id)
  await h.tick()
  expect([...statuses(), ...states()]).toEqual(['waiting_approval', 'waiting', 'invalidated', 'pending'])
  expect(decide('approve').applied).toBe(true)
})

test('pending 승인 없이 waiting_approval이면 새 승인을 만든다', async () => {
  await waiting()
  h.db.prepare("UPDATE approvals SET state = 'future'").run()
  await h.tick()
  await h.tick()
  expect([...states(), ...statuses()]).toEqual(['future', 'pending', 'waiting_approval', 'waiting'])
})

test('승인을 만든 뒤 다시 읽은 사본은 처음 보여 준 내용이다', async () => {
  await waiting()
  writeFileSync(join(h.runDir('w'), 'out', 'report.md'), '바꾼 글')
  expect(readFileSync(shown()[0]!.path!, 'utf8')).toBe('보고서')
  expect(decide('approve').applied).toBe(true)
})
