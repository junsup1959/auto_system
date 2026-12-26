import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { LeaseLostError, writeTx } from '../src/db/lease.ts'
import { currentInstruction } from '../src/engine/messages.ts'
import { queueMessage } from '../src/engine/queue.ts'
import { type Hub, setupHub } from './fakes.ts'

/** 이름 바꾸기가 이만큼 잠긴 파일을 만난다. */
const locked = vi.hoisted(() => ({ times: 0 }))
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>()
  const renameSync: typeof real.renameSync = (from, to) => {
    if (locked.times > 0) {
      locked.times--
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY', syscall: 'rename' })
    }
    real.renameSync(from, to)
  }
  return { ...real, renameSync }
})

let h: Hub
beforeEach(() => { h = setupHub() })
afterEach(() => h.close())

const work = (steps: string[], id = 'w') => `id: ${id}
name: 시험
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
steps:
${steps.map((s) => `  - { ${s} }`).join('\n')}
`
const DRAFT = 'id: draft, kind: agent, goal: 주간 보고서를 쓴다, output: report.md'
const agentOnly = (id = 'w') => work([DRAFT], id)
const retrying = work([`${DRAFT}, onFail: { retryStep: draft, max: 2 }`])

const args = (runId?: string) => {
  const { id, run_id } = h.stepRow('draft', runId) as unknown as { id: string; run_id: string }
  return { runId: run_id, stepId: id }
}
const complete = (more: object = {}, workId = 'w') =>
  h.engine.completeStep(workId, { ...args(), outputs: ['report.md'], summary: '다 썼다', ...more })
const fail = (more: object = {}, workId = 'w') => h.engine.failStep(workId, { ...args(), reason: '자료가 없다', ...more })
const refused = (part: string) => ({ ok: false, error: expect.stringContaining(part) })
const OK = { ok: true }

const messages = () => h.db.prepare('SELECT * FROM messages ORDER BY rowid').all() as
  { id: string; work_id: string; run_id: string; step_id: string; kind: string; direction: string; body: string; state: string; sent_at: number; session_key: string | null }[]
const message = () => messages().at(-1)!.state
const sent = () => h.transport.sent
const sentTo = () => sent().map((s) => s.workId)
const artifacts = () => h.db.prepare('SELECT step_id, path FROM artifacts ORDER BY rowid').all() as { step_id: string; path: string }[]
const eventCount = () => h.db.prepare('SELECT COUNT(*) FROM events').pluck().get() as number
const out = (name = 'report.md', runId?: string, workId = 'w') => join(h.runDir(workId, runId), 'out', name)
function write(content: string, file = out()) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}
const loseLease = () => h.db.prepare("UPDATE leases SET holder = 'other', epoch = epoch + 1").run()

test('지시를 보내고 완료 보고를 받으면 산출물을 보관한다', async () => {
  const run = h.start(agentOnly())
  await h.tick()
  const step = h.stepRow('draft')
  expect([h.run(), step.status]).toEqual(['running', 'running'])
  expect(messages()).toMatchObject([
    { work_id: 'w', run_id: run, step_id: step.id, kind: 'instruction', direction: 'out', state: 'sent', sent_at: h.clock.now(), created_at: h.clock.now() },
  ])
  const { id, body } = messages()[0]!
  expect(id).not.toBe(step.id)
  expect(sent()).toEqual([{ workId: 'w', msg: { messageId: id, kind: 'instruction', runId: run, stepId: step.id, body } }])

  expect(h.engine.ack('w', id)).toEqual(OK)
  expect(message()).toBe('acked')
  write('보고서')
  expect(complete()).toEqual(OK)
  expect([h.step('draft'), message()]).toEqual(['succeeded', 'done'])
  expect(JSON.parse(h.stepRow('draft').result!)).toEqual({
    summary: '다 썼다', reportedOutputs: ['report.md'],
    artifact: { name: 'report.md', sha256: createHash('sha256').update('보고서').digest('hex') },
  })
  expect(artifacts()).toMatchObject([{ step_id: step.id }])
  expect(readFileSync(artifacts()[0]!.path, 'utf8')).toBe('보고서')
  await h.tick()
  expect(h.run()).toBe('succeeded')
  expect(sent()).toHaveLength(1)
})

test('지시 본문에 목표, 경로, 앞 단계 결과, 요청, 지침이 들어간다', async () => {
  h.works.create(
    work(['id: collect, kind: script, run: c.py, output: data.json', 'id: note, kind: script, needs: [collect], run: n.py',
      'id: draft, kind: agent, needs: [note], goal: 주간 보고서를 쓴다, output: 결과/report.md']),
    { 'scripts/c.py': '1', 'scripts/n.py': '1', 'instructions.md': '존댓말로 쓴다' },
  )
  h.works.activate('w')
  const run = h.engine.startRun('w', { request: '3분기만 다룬다', requestId: 'r1' })
  await h.tick()
  h.runner.finish(0, { 'data.json': '{}' })
  await h.tick()
  h.runner.finish(0)
  await h.tick()
  const dir = h.runDir('w', run)
  const { body, stepId } = sent()[0]!.msg
  for (const part of [
    run, stepId, dir, '주간 보고서를 쓴다', join(dir, 'out', '결과', 'report.md'), join(dir, 'in'), join(dir, 'templates'),
    join(dir, 'out', 'data.json'), '3분기만 다룬다', '존댓말로 쓴다', 'complete_step', 'fail_step', '외부',
  ]) expect(body).toContain(part)
  expect(body).not.toContain('서브에이전트')
  expect(body).not.toContain('previous')
  // 산출물을 쓸 폴더는 만들어 둔다.
  expect(existsSync(join(dir, 'out', '결과'))).toBe(true)
})

test('지침은 실행이 시작할 때의 버전을 쓴다', async () => {
  h.start(work(['id: a, kind: script, run: a.py', 'id: draft, kind: agent, needs: [a], goal: g']), { 'instructions.md': '옛 지침' })
  await h.tick()
  h.works.update('w', 1, work(['id: draft, kind: agent, goal: 새 목표']), { 'instructions.md': '새 지침' })
  h.runner.finish(0)
  await h.tick()
  expect(sent()[0]!.msg.body).toContain('옛 지침')
  expect(sent()[0]!.msg.body).not.toContain('새 ')
})

test('세션이 없으면 waiting_session으로 두고 연결되면 한 번만 보낸다', async () => {
  h.transport.offline('w')
  h.start(agentOnly())
  await h.tick()
  expect([h.run(), h.step('draft')]).toEqual(['waiting_session', 'pending'])
  const before = eventCount()
  await h.tick()
  expect(eventCount()).toBe(before)
  h.transport.online('w')
  h.engine.sessionChanged('w')
  expect([h.run(), sent().length]).toEqual(['running', 0])
  await h.tick()
  await h.tick()
  expect(sent()).toHaveLength(1)
})

test('sessionChanged를 놓쳐도 tick이 세션 상태를 맞춘다', async () => {
  h.start(agentOnly())
  await h.tick()
  h.transport.offline('w')
  await h.tick()
  expect([h.run(), h.step('draft')]).toEqual(['waiting_session', 'running'])
  h.transport.online('w')
  await h.tick()
  expect([h.run(), h.step('draft')]).toEqual(['running', 'running'])
  expect(sent()).toHaveLength(1)
})

test('진행 중에 세션이 끊기면 waiting_session이 되고, 돌아오면 다시 보내지 않고 이어진다', async () => {
  h.start(agentOnly())
  await h.tick()
  h.transport.offline('w')
  h.engine.sessionChanged('w')
  h.engine.sessionChanged('w')
  expect(h.run()).toBe('waiting_session')
  h.transport.online('w')
  h.engine.sessionChanged('w')
  expect(h.run()).toBe('running')
  await h.tick()
  expect(sent()).toHaveLength(1)
  expect(() => h.engine.sessionChanged('없음')).not.toThrow()
})

test('스크립트를 돌리는 실행은 세션이 끊겨도 그대로다', async () => {
  h.start(work(['id: a, kind: script, run: a.py', `${DRAFT}, needs: [a]`]))
  await h.tick()
  h.transport.offline('w')
  h.engine.sessionChanged('w')
  await h.tick()
  expect(h.run()).toBe('running')
  h.runner.finish(0)
  await h.tick()
  expect([h.run(), h.step('a'), h.step('draft')]).toEqual(['waiting_session', 'succeeded', 'pending'])
})

test('산출물이 없거나 비어 있으면 완료로 받지 않는다', async () => {
  h.start(agentOnly())
  await h.tick()
  h.transport.offline('w')
  await h.tick()
  expect(complete()).toEqual(refused('report.md'))
  write('')
  expect(complete()).toEqual(refused('report.md'))
  // 거부하면 아무것도 바뀌지 않는다.
  expect([h.run(), h.step('draft'), message(), h.stepRow('draft').result]).toEqual(['waiting_session', 'running', 'sent', null])
  // 보고에 적은 경로가 아니라 정의의 output을 본다.
  write('다른 파일', out('other.md'))
  expect(complete({ outputs: ['other.md', out('other.md')] })).toEqual(refused('report.md'))
  write('고침')
  expect(complete()).toEqual(OK)
  expect([h.run(), h.step('draft')]).toEqual(['running', 'succeeded'])
})

test('산출물을 읽거나 보관하지 못하면 이유를 돌려주고 단계를 그대로 둔다', async () => {
  h.start(agentOnly())
  await h.tick()
  write('1')
  execFileSync('icacls', [out(), '/deny', '*S-1-1-0:(RD)'])
  expect(complete()).toEqual(refused('보관하지 못했습니다'))
  execFileSync('icacls', [out(), '/remove:d', '*S-1-1-0'])
  // syscall이 없는 파일 오류도 있다.
  const large = Object.assign(new RangeError('File size is greater than 2 GiB'), { code: 'ERR_FS_FILE_TOO_LARGE' })
  vi.spyOn(h.artifacts, 'put').mockImplementationOnce(() => { throw large })
  expect(complete()).toEqual(refused('2 GiB'))
  const busy = Object.assign(new Error('EBUSY: 사용 중'), { code: 'EBUSY', syscall: 'copyfile' })
  vi.spyOn(h.artifacts, 'put').mockImplementationOnce(() => { throw busy })
  expect(complete()).toEqual(refused('EBUSY'))
  expect([h.step('draft'), message()]).toEqual(['running', 'sent'])
  expect(complete()).toEqual(OK)
})

test('완료 보고가 두 번 와도 결과가 같다', async () => {
  h.start(agentOnly())
  await h.tick()
  write('1')
  expect(complete()).toEqual(OK)
  const before = eventCount()
  expect(complete()).toEqual(OK)
  expect(complete({ summary: '또', outputs: [] })).toEqual(OK)
  expect(artifacts()).toHaveLength(1)
  expect(eventCount()).toBe(before)
  expect(JSON.parse(h.stepRow('draft').result!).summary).toBe('다 썼다')
  expect(fail()).toEqual(refused('succeeded'))
})

test('다른 업무의 토큰으로 보고하면 거부한다', async () => {
  h.start(agentOnly())
  await h.tick()
  write('1')
  const id = messages()[0]!.id
  expect(complete({}, 'other').ok).toBe(false)
  expect(fail({}, 'other').ok).toBe(false)
  expect(h.engine.ack('other', id).ok).toBe(false)
  expect([h.step('draft'), message()]).toEqual(['running', 'sent'])
})

test('모르는 id나 형식이 틀린 보고는 오류를 던지지 않고 거부한다', async () => {
  h.start(work([DRAFT, 'id: s, kind: script, needs: [draft], run: s.py']))
  await h.tick()
  expect(complete({ stepId: '없음' }).ok).toBe(false)
  expect(complete({ runId: '없음' }).ok).toBe(false)
  expect(complete({ stepId: h.stepRow('s').id }).ok).toBe(false)
  expect(h.engine.ack('w', '없음').ok).toBe(false)
  for (const bad of [{ stepId: {} }, { runId: undefined }, { outputs: 'report.md' }, { outputs: [1] }, { summary: null }]) {
    expect(complete(bad).ok).toBe(false)
  }
  expect(fail({ reason: 3 }).ok).toBe(false)
  const malformed = refused('형식')
  const odd = [undefined, null, 1, {}, [], { toString: 1 }] as never[]
  const id = messages()[0]!.id
  for (const x of odd) {
    expect(h.engine.ack('w', x)).toEqual(malformed)
    expect(h.engine.ack(x, id)).toEqual(malformed)
    expect(h.engine.ack(x, '없음')).toEqual(malformed)
    expect(h.engine.completeStep('w', x)).toEqual(malformed)
    expect(h.engine.failStep('w', x)).toEqual(malformed)
    expect(h.engine.completeStep(x, { ...args(), outputs: [], summary: '' })).toEqual(malformed)
    expect(h.engine.failStep(x, { ...args(), reason: '' })).toEqual(malformed)
    for (const key of ['runId', 'stepId', 'summary', 'outputs']) {
      if (key !== 'outputs' || !Array.isArray(x)) expect(complete({ [key]: x })).toEqual(malformed)
    }
    for (const key of ['runId', 'stepId', 'reason']) expect(fail({ [key]: x })).toEqual(malformed)
    expect(complete({ outputs: [x] })).toEqual(malformed)
    expect(() => h.engine.resend(x)).toThrow('형식')
    expect(() => h.engine.sessionChanged(x)).not.toThrow()
  }
  expect(h.step('draft')).toBe('running')
})

test('지난 시도의 늦은 보고를 거부한다', async () => {
  h.start(work([DRAFT, 'id: v, kind: check, needs: [draft], run: v.py, onFail: { retryStep: draft, max: 2 }']))
  await h.tick()
  const first = args()
  write('첫 번째')
  expect(complete()).toEqual(OK)
  await h.tick()
  h.runner.finish(1, {}, { tail: '합계가 다름' })
  await h.tick()
  expect(h.attempts('draft')).toBe(2)
  write('늦은 결과')
  expect(complete(first)).toEqual(refused('지난 시도'))
  expect(fail(first)).toEqual(refused('지난 시도'))
  expect([h.step('draft'), artifacts().length]).toEqual(['running', 1])
  expect(sent()).toHaveLength(2)
  expect(sent()[1]!.msg.body).toMatch(/종료 코드 1[\s\S]*합계가 다름/)
})

test('다시 할 때는 지난 산출물을 in/previous로 옮기고 새 결과로 받지 않는다', async () => {
  h.start(work([
    DRAFT.replace('report.md', '결과/report.md'),
    'id: v, kind: check, needs: [draft], run: v.py, onFail: { retryStep: draft, max: 3 }',
  ]))
  const file = () => out('결과/report.md')
  const previous = () => join(h.runDir('w'), 'in', 'previous', '결과', 'report.md')
  await h.tick()
  expect(existsSync(previous())).toBe(false)
  for (const draft of ['첫째', '둘째']) {
    write(draft, file())
    expect(complete()).toEqual(OK)
    // 보관한 뒤 out의 파일이 바뀌어도 보관한 것을 준다.
    write('바뀜', file())
    await h.tick()
    h.runner.finish(1)
    await h.tick()
    expect(existsSync(file())).toBe(false)
    expect(readFileSync(previous(), 'utf8')).toBe(draft)
    expect(sent().at(-1)!.msg.body).toContain(previous())
    expect(complete()).toEqual(refused('report.md'))
  }
})

test('지난 산출물의 사본이 없으면 단계를 실패로 두고 이유를 남긴다', async () => {
  h.start(work([DRAFT, 'id: v, kind: check, needs: [draft], run: v.py, onFail: { retryStep: draft }']))
  await h.tick()
  write('1')
  complete()
  await h.tick()
  rmSync(artifacts()[0]!.path)
  h.runner.finish(1)
  await h.tick()
  expect([h.run(), h.step('draft')]).toEqual(['failed', 'failed'])
  expect(h.events('step.status').at(-1).reason).toContain('report.md')
  expect(sent()).toHaveLength(1)
})

test('실패 보고는 onFail을 따르고, 두 번 와도 결과가 같다', async () => {
  h.start(retrying)
  await h.tick()
  const first = args()
  expect(fail()).toEqual(OK)
  expect(message()).toBe('done')
  expect(h.attempts('draft')).toBe(2)
  const before = eventCount()
  expect(fail(first)).toEqual(OK)
  expect(eventCount()).toBe(before)
  write('1')
  expect(complete(first)).toEqual(refused('지난 시도'))
  await h.tick()
  expect(sent()[1]!.msg.body).toContain('자료가 없다')
  expect(sent()[1]!.msg.messageId).not.toBe(sent()[0]!.msg.messageId)
  fail()
  await h.tick()
  h.transport.offline('w')
  await h.tick()
  expect(fail()).toEqual(OK)
  expect([h.run(), h.step('draft'), h.attempts('draft')]).toEqual(['failed', 'failed', 3])
  expect(complete()).toEqual(refused('failed'))
})

test('취소한 실행의 보고를 거부한다', async () => {
  const run = h.start(agentOnly())
  await h.tick()
  write('1')
  await h.engine.cancelRun(run, '그만')
  expect(messages()[0]!.state).toBe('cancelled')
  expect(complete()).toEqual(refused('끝난 실행입니다 (cancelled)'))
  expect(fail()).toEqual(refused('끝난 실행입니다 (cancelled)'))
  expect(h.engine.ack('w', messages()[0]!.id)).toEqual(refused('끝난 실행입니다 (cancelled)'))
  expect(() => h.engine.resend(messages()[0]!.id)).toThrow('끝난 실행입니다 (cancelled)')
  expect(artifacts()).toEqual([])
})

test('ack는 두 번 와도 받고, 취소한 메시지는 거부한다', async () => {
  h.start(agentOnly())
  await h.tick()
  const id = messages()[0]!.id
  expect(h.engine.ack('w', id)).toEqual(OK)
  const before = eventCount()
  expect(h.engine.ack('w', id)).toEqual(OK)
  expect(eventCount()).toBe(before)
  h.clock.advance(8 * 3600_000)
  await h.tick()
  expect(messages()[0]!.state).toBe('acked')
  write('1')
  complete()
  expect(h.engine.ack('w', id)).toEqual(OK)
  expect(messages()[0]!.state).toBe('done')
  h.db.prepare("UPDATE messages SET state = 'cancelled'").run()
  expect(h.engine.ack('w', id)).toEqual(refused('취소'))
})

test('ackTimeoutSec이 지나야 unconfirmed가 되고, 늦은 ack를 받는다', async () => {
  h.start(agentOnly())
  await h.tick()
  h.clock.advance(120_000 - 1)
  await h.tick()
  expect(message()).toBe('sent')
  h.clock.advance(1)
  await h.tick()
  expect([message(), h.run(), h.step('draft')]).toEqual(['unconfirmed', 'running', 'running'])
  expect(h.engine.ack('w', messages()[0]!.id)).toEqual(OK)
  expect(message()).toBe('acked')
})

test('절전으로 시각이 건너뛰면 unconfirmed가 되고 다시 보내지 않는다', async () => {
  h.start(agentOnly())
  await h.tick()
  h.clock.advance(8 * 3600_000)
  await h.tick()
  await h.tick()
  expect(message()).toBe('unconfirmed')
  expect(sent()).toHaveLength(1)
  // ack 없이 온 완료 보고도 받는다.
  write('1')
  expect(complete()).toEqual(OK)
  expect(message()).toBe('done')
  expect(h.events('message.status').map((e: { to: string }) => e.to)).toEqual(['sent', 'unconfirmed', 'acked', 'done'])
})

test('세션이 끊기거나 일시정지해도 ack 시간은 계속 센다', async () => {
  h.start(agentOnly())
  h.start(agentOnly('w2'))
  await h.tick()
  h.transport.offline('w')
  h.works.setStatus('w2', 'paused')
  h.clock.advance(120_000)
  await h.tick()
  expect(messages().map((m) => m.state)).toEqual(['unconfirmed', 'unconfirmed'])
})

/** 지시를 저장한 직후, 보내기로 표시하기 전에 끄거나 다른 일을 일으킨다. */
function whenQueued(then: () => void, count = 1) {
  h.transport.beforeStatus = () => {
    if (messages().length < count || messages().at(-1)!.state !== 'queued') return
    h.transport.beforeStatus = undefined
    then()
  }
}

test('보내기 직전에 꺼지면 다시 시작한 뒤 보내고, 보낸 뒤 꺼지면 다시 보내지 않는다', async () => {
  h.start(agentOnly())
  whenQueued(() => h.crash())
  await h.tick().catch(() => {})
  expect(sent()).toHaveLength(0)
  h.restart()
  expect([h.step('draft'), message()]).toEqual(['running', 'queued'])
  await h.tick()
  expect([sent().length, message()]).toEqual([1, 'sent'])
  await h.restart().tick()
  expect(sent()).toHaveLength(1)
})

test('sent로 저장한 뒤 나가기 전에 꺼지면 다시 보내지 않고 unconfirmed로 남긴다', async () => {
  h.start(agentOnly())
  let stored = ''
  h.transport.beforeSend = () => {
    stored = message()
    h.transport.beforeSend = undefined
    h.transport.failing = true
    h.crash()
  }
  void h.tick().catch(() => {})
  await vi.waitFor(() => expect(stored).toBe('sent'))
  h.transport.failing = false
  h.restart()
  await h.tick()
  expect([sent().length, message()]).toEqual([0, 'sent'])
  h.clock.advance(120_000)
  await h.tick()
  expect([sent().length, message()]).toEqual([0, 'unconfirmed'])
})

test('전송이 실패하면 기록하고 sent로 둔다', async () => {
  h.start(agentOnly())
  h.transport.failing = true
  await h.tick()
  await h.tick()
  expect(message()).toBe('sent')
  expect(h.events('messages.send_failed')).toEqual([{ id: messages()[0]!.id, message: expect.stringContaining('보낼 수 없습니다') }])
  h.transport.failing = false
  h.clock.advance(120_000)
  await h.tick()
  expect([message(), sent().length]).toEqual(['unconfirmed', 0])
})

test('일시정지하면 대기 중인 지시도 보내지 않고, 다시 켜면 보낸다', async () => {
  h.start(agentOnly())
  whenQueued(() => h.works.setStatus('w', 'paused'))
  await h.tick()
  await h.tick()
  expect([sent().length, message(), h.step('draft')]).toEqual([0, 'queued', 'running'])
  expect(complete()).toEqual(refused('보내지 않은'))
  h.works.setStatus('w', 'active')
  await h.tick()
  expect(sent()).toHaveLength(1)
})

test('보내기 전에 세션이 끊기면 대기 중인 지시를 연결된 뒤에 보낸다', async () => {
  h.start(agentOnly())
  whenQueued(() => h.transport.offline('w'))
  await h.tick()
  expect([sent().length, message(), h.run()]).toEqual([0, 'queued', 'waiting_session'])
  h.transport.online('w')
  await h.tick()
  expect([sent().length, message(), h.run()]).toEqual([1, 'sent', 'running'])
})

test('일시정지한 업무는 보고를 받지만 다음 지시를 보내지 않는다', async () => {
  h.start(work([DRAFT, 'id: next, kind: agent, needs: [draft], goal: g']))
  await h.tick()
  h.works.setStatus('w', 'paused')
  write('1')
  expect(complete()).toEqual(OK)
  await h.tick()
  expect([h.step('draft'), h.step('next'), sent().length]).toEqual(['succeeded', 'pending', 1])
})

test('사용자가 다시 보내면 같은 id와 본문으로 보낸다', async () => {
  h.start(agentOnly())
  await h.tick()
  const { id } = messages()[0]!
  expect(() => h.engine.resend(id)).toThrow('sent')
  expect(() => h.engine.resend('없음')).toThrow('없음')
  h.clock.advance(120_000)
  await h.tick()
  h.transport.offline('w')
  expect(() => h.engine.resend(id)).toThrow('세션')
  h.transport.online('w')
  h.works.setStatus('w', 'paused')
  expect(() => h.engine.resend(id)).toThrow('활성')
  h.works.setStatus('w', 'active')
  expect([message(), sent().length]).toEqual(['unconfirmed', 1])

  h.engine.resend(id)
  expect(messages()).toMatchObject([{ id, state: 'sent', sent_at: h.clock.now() }])
  expect(sent()).toHaveLength(2)
  expect(sent()[1]).toEqual(sent()[0])
  await h.tick()
  expect([message(), sent().length]).toEqual(['sent', 2])
  h.clock.advance(120_000)
  await h.tick()
  h.transport.failing = true
  h.engine.resend(id)
  await setImmediate()
  expect(message()).toBe('sent')
  expect(h.events('messages.send_failed')).toHaveLength(1)
})

test('끝난 단계의 지시는 다시 보내지 않는다', async () => {
  const run = h.start(agentOnly())
  await h.tick()
  h.clock.advance(120_000)
  await h.tick()
  await h.engine.cancelRun(run, '그만')
  expect(() => h.engine.resend(messages()[0]!.id)).toThrow('cancelled')
  expect([messages()[0]!.state, sent().length]).toEqual(['cancelled', 1])
})

test('동시에 Claude를 쓰는 업무는 2개까지다', async () => {
  const runs = ['w', 'w2', 'w3'].map((id) => h.start(agentOnly(id)))
  await h.tick()
  await h.tick()
  expect(sentTo()).toEqual(['w', 'w2'])
  expect(runs.map((r) => [h.run(r), h.step('draft', r)])).toEqual([['running', 'running'], ['running', 'running'], ['running', 'pending']])
  // 스크립트만 있는 업무는 제한을 받지 않는다.
  const script = h.start(work(['id: a, kind: script, run: a.py'], 's'))
  await h.tick()
  expect(h.step('a', script)).toBe('running')
  h.engine.completeStep('w', { ...args(runs[0]), outputs: [], summary: '' })
  await h.tick()
  expect(sent()).toHaveLength(2)
  write('1', out('report.md', runs[0]))
  expect(h.engine.completeStep('w', { ...args(runs[0]), outputs: [], summary: '' })).toEqual(OK)
  await h.tick()
  expect(sentTo()).toEqual(['w', 'w2', 'w3'])
})

test('세션이 끊긴 업무는 자리를 차지하지 않는다', async () => {
  for (const id of ['w', 'w2', 'w3']) h.start(agentOnly(id))
  h.transport.offline('w')
  await h.tick()
  expect(sentTo()).toEqual(['w2', 'w3'])
  h.transport.offline('w2')
  h.transport.online('w')
  await h.tick()
  expect(sentTo()).toEqual(['w2', 'w3', 'w'])
})

test('자리가 모자라면 우선순위, 실행을 만든 시각 순서로 보낸다', async () => {
  const [a, b] = [h.start(agentOnly('a')), h.start(agentOnly('b'))]
  await h.tick()
  for (const id of ['c', 'd', 'e']) {
    h.clock.advance(1)
    h.start(agentOnly(id))
  }
  await h.tick()
  // e는 이번 tick에서 처음 준비하는 실행이라도 먼저다.
  h.clock.advance(1)
  h.start(agentOnly('f'))
  h.db.prepare("UPDATE works SET priority = 5 WHERE id IN ('e', 'f')").run()
  const finish = (id: string, run: string) => {
    write('1', out('report.md', run, id))
    expect(h.engine.completeStep(id, { ...args(run), outputs: [], summary: '' })).toEqual(OK)
  }
  finish('a', a)
  finish('b', b)
  await h.tick()
  expect(sentTo()).toEqual(['a', 'b', 'e', 'f'])
  h.transport.offline('e')
  h.transport.offline('f')
  await h.tick()
  expect(sentTo()).toEqual(['a', 'b', 'e', 'f', 'c', 'd'])
})

test('lease를 잃은 Hub는 보고를 받거나 지시를 보내지 않는다', async () => {
  h.start(agentOnly())
  await h.tick()
  write('1')
  const id = messages()[0]!.id
  loseLease()
  expect(() => complete()).toThrow(LeaseLostError)
  expect(() => fail()).toThrow(LeaseLostError)
  expect(() => h.engine.ack('w', id)).toThrow(LeaseLostError)
  expect(h.step('draft')).toBe('running')
})

test.each(['queued', 'sent', 'unconfirmed', 'acked'])('실행이 실패로 끝나면 %s 메시지도 취소한다', async (state) => {
  const run = h.start(agentOnly())
  await h.tick()
  h.db.prepare('UPDATE messages SET state = ?').run(state)
  h.db.prepare("INSERT INTO messages (id, work_id, run_id, kind, direction, body, state, created_at) VALUES ('d', 'w', ?, 'note', 'out', 'b', 'done', 1)").run(run)
  // 이 버전이 모르는 상태는 needs_check가 되고 사용자가 실패로 확정한다.
  h.db.prepare("UPDATE steps SET status = 'new_state'").run()
  await h.tick()
  await h.engine.resolveStep(h.stepRow('draft').id, 'failed')
  // 사용자가 확정했으므로 세션에 멈추라고 알린다.
  expect(messages().map((m) => [m.kind, m.state])).toEqual([['instruction', 'cancelled'], ['note', 'done'], ['cancel', 'queued']])
  expect(h.engine.ack('w', messages()[0]!.id)).toEqual(refused('끝난 실행입니다 (failed)'))
  expect(complete()).toEqual(refused('끝난 실행입니다 (failed)'))
  expect(() => h.engine.resend(messages()[0]!.id)).toThrow('끝난 실행입니다 (failed)')
})

const ACCEPTED = '완료로 받은 산출물'
const LEFT = '실패한 시도가 남긴 파일'
const previousFile = () => join(h.runDir('w'), 'in', 'previous', 'report.md')
const lastBody = () => sent().at(-1)!.msg.body

test('실패한 시도가 남긴 파일을 in/previous로 옮기고 받은 것이 아니라고 알린다', async () => {
  h.start(retrying)
  await h.tick()
  write('쓰다 만 글')
  fail()
  await h.tick()
  expect(existsSync(out())).toBe(false)
  expect(readFileSync(previousFile(), 'utf8')).toBe('쓰다 만 글')
  expect(lastBody()).toContain(previousFile())
  expect(lastBody()).toContain(LEFT)
  expect(lastBody()).not.toContain(ACCEPTED)
  expect(complete()).toEqual(refused('report.md'))
})

const CHECKED = [`${DRAFT}, onFail: { retryStep: draft, max: 3 }`, 'id: v, kind: check, needs: [draft], run: v.py, onFail: { retryStep: draft, max: 3 }']
/** 받은 산출물이 검사에서 떨어져 두 번째 시도를 한다. */
async function rejected() {
  h.start(work(CHECKED))
  await h.tick()
  write('받은 글')
  complete()
  await h.tick()
  h.runner.finish(1)
  await h.tick()
}

test('받은 산출물 뒤의 시도가 실패하면 그 파일을, 남긴 것이 없으면 받은 산출물을 준다', async () => {
  await rejected()
  expect(lastBody()).toContain(ACCEPTED)
  expect(lastBody()).not.toContain(LEFT)
  fail()
  await h.tick()
  expect(readFileSync(previousFile(), 'utf8')).toBe('받은 글')
  expect(lastBody()).toContain(ACCEPTED)
  write('쓰다 만 글')
  fail()
  await h.tick()
  expect(readFileSync(previousFile(), 'utf8')).toBe('쓰다 만 글')
  expect(lastBody()).toContain(LEFT)
})

test('실패한 시도가 남긴 파일이 잠깐 잠겨 있어도 다음 시도를 실패로 만들지 않는다', async () => {
  h.start(work([`${DRAFT}, onFail: { retryStep: draft, max: 1 }`]))
  await h.tick()
  write('쓰다 만 글')
  fail()
  locked.times = 2
  await h.tick()
  expect([h.run(), h.step('draft'), h.attempts('draft'), locked.times]).toEqual(['running', 'running', 2, 0])
  expect(readFileSync(previousFile(), 'utf8')).toBe('쓰다 만 글')
})

test('실패가 이어져도 마지막으로 남긴 파일을 준다', async () => {
  h.start(retrying)
  await h.tick()
  write('쓰다 만 글')
  fail()
  await h.tick()
  // 두 번째 시도는 준비하다 실패한다: in/previous에 쓸 수 없다.
  rmSync(previousFile())
  mkdirSync(previousFile())
  fail()
  await h.tick()
  expect([h.run(), h.attempts('draft'), sent().length]).toEqual(['failed', 3, 2])
  expect(readFileSync(join(h.runDir('w'), '.left', 'report.md'), 'utf8')).toBe('쓰다 만 글')
})

test('새로 받은 산출물이 있으면 그 전에 실패한 시도의 파일을 주지 않는다', async () => {
  h.start(work(CHECKED))
  await h.tick()
  write('쓰다 만 글')
  fail()
  await h.tick()
  fail()
  await h.tick()
  expect(readFileSync(previousFile(), 'utf8')).toBe('쓰다 만 글')
  expect(lastBody()).toContain(LEFT)
  write('받은 글')
  complete()
  await h.tick()
  h.runner.finish(1)
  await h.tick()
  expect(readFileSync(previousFile(), 'utf8')).toBe('받은 글')
  fail()
  await h.tick()
  expect(readFileSync(previousFile(), 'utf8')).toBe('받은 글')
  expect(lastBody()).toContain(ACCEPTED)
})

test('지난 파일을 옮긴 뒤 저장하기 전에 꺼져도 잃거나 잘못 알리지 않는다', async () => {
  await rejected()
  write('쓰다 만 글')
  fail()
  for (let i = 0; i < 2; i++) {
    vi.spyOn(h.works, 'versionDir').mockImplementationOnce(() => { h.crash(); throw new Error('꺼짐') })
    await h.tick().catch(() => {})
    h.restart()
    expect([h.step('draft'), existsSync(out())]).toEqual(['pending', false])
  }
  await h.tick()
  expect(sent()).toHaveLength(3)
  expect(readFileSync(previousFile(), 'utf8')).toBe('쓰다 만 글')
  expect(lastBody()).toContain(LEFT)
  expect(lastBody()).not.toContain(ACCEPTED)
})

test('받은 뒤의 시도가 지시 없이 준비에서 실패해도 받은 산출물을 실패한 것으로 알리지 않는다', async () => {
  h.start(work(CHECKED))
  await h.tick()
  write('받은 글')
  complete()
  await h.tick()
  vi.spyOn(h.artifacts, 'verify').mockReturnValueOnce(false)
  h.runner.finish(1)
  await h.tick()
  expect([h.attempts('draft'), sent().length]).toEqual([3, 2])
  expect(readFileSync(previousFile(), 'utf8')).toBe('받은 글')
  expect(lastBody()).toContain(ACCEPTED)
  expect(lastBody()).not.toContain(LEFT)
})

test('긴 의견은 앞과 끝을 남기고 가운데를 뺀다', async () => {
  h.start(work([`${DRAFT}`, 'id: v, kind: check, needs: [draft], run: v.py, onFail: { retryStep: draft, max: 1 }']))
  await h.tick()
  write('1')
  complete()
  await h.tick()
  // 잘리는 두 경계에 이모지가 걸려도 반으로 자르지 않는다.
  const tail = `처음 ${'😀'.repeat(8_000)} 마지막 오류`
  h.runner.finish(1, {}, { tail })
  await h.tick()
  const feedback = /## 지난 실패\n([\s\S]*?)\n\n## /.exec(lastBody())![1]!
  expect(feedback.length).toBeLessThanOrEqual(10_000)
  expect(feedback.startsWith('단계 v 실패: 종료 코드 1\n처음 ')).toBe(true)
  expect(feedback.endsWith(' 마지막 오류')).toBe(true)
  expect(feedback.isWellFormed()).toBe(true)
  const [mark, count] = /\n\[(\d+)자 생략\]\n/.exec(feedback)!
  expect(feedback.length - mark!.length + Number(count)).toBe(`단계 v 실패: 종료 코드 1\n${tail}`.length)
})

test('긴 보고는 잘라서 저장하고 얼마나 뺐는지 적는다', async () => {
  h.start(retrying)
  await h.tick()
  // 경계에 걸린 이모지를 반으로 자르지 않는다.
  const long = `${'가'.repeat(9_900)}${'😀'.repeat(3_000)}`
  expect(fail({ reason: long })).toEqual(OK)
  const { reason } = JSON.parse(h.db.prepare("SELECT result FROM steps WHERE step_key = 'draft' AND attempt = 1").pluck().get() as string) as { reason: string }
  expect(reason.length).toBeLessThanOrEqual(10_000)
  const kept = (text: string) => text.replace(/\n\[\d+자 생략\]$/, '')
  expect(reason).toMatch(/\[\d+자 생략\]$/)
  expect(kept(reason).length + Number(/\[(\d+)자/.exec(reason)![1])).toBe(long.length)
  expect(kept(reason).isWellFormed()).toBe(true)

  await h.tick()
  // 이미 자른 글을 의견으로 다시 줄여도 앞의 표시는 끝에 남는다.
  const feedback = /## 지난 실패\n([\s\S]*?)\n\n## /.exec(lastBody())![1]!
  expect(feedback.length).toBeLessThanOrEqual(10_000)
  expect(feedback.endsWith(reason.slice(-100))).toBe(true)

  write('1')
  expect(complete({ summary: 'x'.repeat(10_001), outputs: ['y'.repeat(1_001), ...Array(149).fill('a')] })).toEqual(OK)
  const { summary, reportedOutputs } = JSON.parse(h.stepRow('draft').result!)
  expect(summary.length).toBeLessThanOrEqual(10_000)
  expect(summary).toMatch(/자 생략\]$/)
  expect(reportedOutputs).toHaveLength(100)
  expect(reportedOutputs[0].length).toBeLessThanOrEqual(1_000)
  expect(reportedOutputs[0]).toMatch(/자 생략\]$/)
  expect(reportedOutputs.at(-1)).toBe('[51개 생략]')
})

test('한도에 맞는 보고는 그대로 저장한다', async () => {
  h.start(work(['id: draft, kind: agent, goal: g']))
  await h.tick()
  const report = { summary: 'x'.repeat(10_000), outputs: Array(100).fill('y'.repeat(1_000)) }
  expect(complete(report)).toEqual(OK)
  // output이 없는 단계에는 받은 산출물도 없다.
  expect(JSON.parse(h.stepRow('draft').result!)).toEqual({ summary: report.summary, reportedOutputs: report.outputs })
})

test('저장만 한 지시는 자리가 있을 때 보낸다', async () => {
  const run = h.start(agentOnly())
  whenQueued(() => h.transport.offline('w'))
  await h.tick()
  const [b] = [h.start(agentOnly('w2')), h.start(agentOnly('w3'))]
  await h.tick()
  expect(sentTo()).toEqual(['w2', 'w3'])
  h.transport.online('w')
  await h.tick()
  expect([sentTo(), h.step('draft', run), messages()[0]!.state]).toEqual([['w2', 'w3'], 'running', 'queued'])
  write('1', out('report.md', b, 'w2'))
  h.engine.completeStep('w2', { ...args(b), outputs: [], summary: '' })
  await h.tick()
  expect(sentTo()).toEqual(['w2', 'w3', 'w'])
})

test('저장만 한 지시끼리 서로 기다리지 않는다', async () => {
  h.close()
  h = setupHub({ limits: { maxActiveSessions: 1, ackTimeoutSec: 120 } })
  for (const [i, id] of ['w', 'w2'].entries()) {
    h.start(agentOnly(id))
    whenQueued(() => h.transport.offline(id), i + 1)
    await h.tick()
  }
  expect(messages().map((m) => m.state)).toEqual(['queued', 'queued'])
  h.transport.online('w')
  h.transport.online('w2')
  await h.tick()
  expect(sentTo()).toEqual(['w'])
})

const CONFIRM = 'show: [report.md], onReject: { retryStep: draft }'
const VERIFY = 'id: v, kind: check, needs: [draft], run: v.py, onFail: { retryStep: draft, max: 3 }'
const reviewed = work([DRAFT, VERIFY, `id: confirm, kind: approval, needs: [v], ${CONFIRM}`])
/** 지시 본문의 한 항목. 없으면 undefined */
const section = (title: string) => new RegExp(`\n## ${title}\n([\\s\\S]*?)\n\n## `).exec(lastBody())?.[1]
const asked = () => section('사용자의 수정 요청')
const failure = () => section('지난 실패')

function decide(verdict: 'approve' | 'changes', reason?: string) {
  const { id, artifact_hash: artifactHash } = h.db.prepare("SELECT id, artifact_hash FROM approvals WHERE state = 'pending'").get() as { id: string; artifact_hash: string }
  expect(h.engine.decide(id, { verdict, reason, artifactHash, by: 'me', via: 'web' }).applied).toBe(true)
}
/** 지금 보낸 지시를 마치고 다음으로 진행한다. */
async function drafted() {
  write(`보고서 ${sent().length}`)
  expect(complete()).toEqual(OK)
  await h.tick()
}
async function checked(exitCode: number, tail = '') {
  h.runner.finish(exitCode, {}, { tail })
  await h.tick()
}
async function requested(reason: string) {
  await h.tick()
  await drafted()
  await checked(0)
  decide('changes', reason)
  await h.tick()
}

test('수정 요청 뒤에 검사가 실패해도 다음 지시에 요청과 실패가 모두 들어간다', async () => {
  h.start(reviewed)
  await requested('표를 꼭 추가')
  expect([asked(), failure()]).toEqual(['표를 꼭 추가', undefined])
  await drafted()
  await checked(1, '합계가 다름')
  expect([h.attempts('draft'), asked()]).toEqual([3, '표를 꼭 추가'])
  expect(failure()).toMatch(/단계 v 실패[\s\S]*합계가 다름/)
  // 꺼졌다 켜져도, 한 번 더 실패해도 남는다.
  h.restart()
  await drafted()
  await checked(1, '또 다름')
  expect(asked()).toBe('표를 꼭 추가')
  expect(failure()).toContain('또 다름')
})

test('실패가 요청받은 단계보다 앞으로 되돌려도 그 단계는 요청을 받는다', async () => {
  h.start(work([
    'id: collect, kind: script, run: c.py', `${DRAFT}, needs: [collect]`, VERIFY.replace('retryStep: draft', 'retryStep: collect'),
    `id: confirm, kind: approval, needs: [v], ${CONFIRM}`,
  ]))
  await h.tick()
  await checked(0)
  await requested('표를 꼭 추가')
  await drafted()
  await checked(1, '합계가 다름')
  expect([h.attempts('collect'), h.step('draft')]).toEqual([2, 'pending'])
  await checked(0)
  expect([h.attempts('draft'), asked()]).toEqual([3, '표를 꼭 추가'])
})

test('요청받은 단계가 스스로 실패해도 다음 지시에 요청이 남는다', async () => {
  h.start(work([`${DRAFT}, onFail: { retryStep: draft, max: 2 }`, 'id: v, kind: check, needs: [draft], run: v.py', `id: confirm, kind: approval, needs: [v], ${CONFIRM}`]))
  await requested('표를 꼭 추가')
  expect(fail()).toEqual(OK)
  await h.tick()
  expect(asked()).toBe('표를 꼭 추가')
  expect(failure()).toContain('자료가 없다')
})

test('새 수정 요청은 앞의 요청을 대신하고, 승인하면 그 뒤의 되돌리기에는 넣지 않는다', async () => {
  h.start(work([DRAFT, VERIFY, `id: confirm, kind: approval, needs: [v], ${CONFIRM}`, 'id: last, kind: check, needs: [confirm], run: l.py, onFail: { retryStep: draft, max: 1 }']))
  await requested('표를 꼭 추가')
  await drafted()
  await checked(0)
  decide('changes', '표를 다시 빼기')
  await h.tick()
  expect(asked()).toBe('표를 다시 빼기')
  await drafted()
  await checked(0)
  decide('approve')
  await h.tick()
  await checked(1, '마지막 검사')
  expect([h.attempts('draft'), asked()]).toEqual([4, undefined])
  expect(failure()).toContain('마지막 검사')
})

test('다른 승인 단계의 요청은 그 단계가 승인될 때까지 따로 남는다', async () => {
  h.start(work([
    DRAFT, 'id: v, kind: check, needs: [draft], run: v.py', `id: first, kind: approval, needs: [v], ${CONFIRM}`,
    `id: second, kind: approval, needs: [first], ${CONFIRM}`,
  ]))
  await h.tick()
  await drafted()
  await checked(0)
  decide('approve')
  await h.tick()
  decide('changes', '둘째의 요청')
  await h.tick()
  await drafted()
  await checked(0)
  decide('changes', '첫째의 요청')
  await h.tick()
  expect(asked()).toBe('[first]\n첫째의 요청\n\n[second]\n둘째의 요청')
})

test('실패 글이 아무리 길어도 수정 요청은 줄이지 않는다', async () => {
  const request = `처음 ${'가'.repeat(9_990)} 끝`
  h.start(reviewed)
  await requested(request)
  await drafted()
  await checked(1, `출력 ${'나'.repeat(50_000)} 마지막 오류`)
  expect(asked()).toBe(request)
  expect(failure()!.length).toBeLessThanOrEqual(10_000)
  expect(failure()!.endsWith(' 마지막 오류')).toBe(true)
})

type Kind = Parameters<typeof queueMessage>[1]['kind']
const queue = (kind: Kind, more: { workId?: string; runId?: string; stepId?: string; requestId?: string; body?: string } = {}) =>
  writeTx(h.ctx, () => queueMessage(h.ctx, { workId: 'w', kind, body: kind, ...more }))
const stateOf = (id: string) => messages().find((m) => m.id === id)!.state
const SIDE: Kind[] = ['cancel', 'note', 'answer', 'nudge']

test('이 단계의 지시는 마지막 instruction이나 continue다', async () => {
  h.start(agentOnly())
  await h.tick()
  const { runId, stepId } = args()
  const current = () => currentInstruction(h.ctx, stepId)?.id
  const first = messages()[0]!.id
  expect(current()).toBe(first)
  queue('note', { runId, stepId })
  h.db.prepare("INSERT INTO messages (id, work_id, run_id, step_id, kind, direction, body, state, created_at) VALUES ('in', 'w', ?, ?, 'continue', 'in', 'b', 'done', 1)").run(runId, stepId)
  expect(current()).toBe(first)
  const next = queue('continue', { runId, stepId })
  expect(current()).toBe(next)
  expect(currentInstruction(h.ctx, '없음')).toBeUndefined()

  // 이어서 진행도 지시와 같은 길로 나가고, 보고를 받으면 끝난다.
  await h.tick()
  expect(sent().at(-1)!.msg).toMatchObject({ messageId: next, kind: 'continue', runId, stepId })
  expect(h.engine.ack('w', next)).toEqual(OK)
  expect(stateOf(next)).toBe('acked')
  write('1')
  expect(complete()).toEqual(OK)
  expect(stateOf(next)).toBe('done')
})

test('메시지는 writeTx 안에서만 넣고, 같은 요청 id로 두 번 넣을 수 없다', () => {
  h.register(agentOnly())
  expect(() => queueMessage(h.ctx, { workId: 'w', kind: 'note', body: 'b' })).toThrow('writeTx')
  const id = queue('note', { requestId: 'q' })
  expect(() => queue('note', { requestId: 'q' })).toThrow(/UNIQUE/)
  expect(messages()).toMatchObject([
    { id, work_id: 'w', run_id: null, step_id: null, kind: 'note', direction: 'out', body: 'note', state: 'queued', request_id: 'q', created_at: h.clock.now() },
  ])
})

test('지시가 아닌 메시지는 넣은 순서대로 한 번씩 보내고, ack가 오면 끝난다', async () => {
  const runId = h.start(agentOnly())
  await h.tick()
  const ids = SIDE.map((kind) => queue(kind, { runId }))
  await h.tick()
  await h.tick()
  expect(sent().slice(1)).toEqual(SIDE.map((kind, i) => ({ workId: 'w', msg: { messageId: ids[i], kind, runId, body: kind } })))
  for (const id of ids) {
    expect(h.engine.ack('w', id)).toEqual(OK)
    const before = eventCount()
    expect(h.engine.ack('w', id)).toEqual(OK)
    expect([stateOf(id), eventCount()]).toEqual(['done', before])
  }
  // 지시는 보고가 와야 끝난다.
  expect(h.engine.ack('w', messages()[0]!.id)).toEqual(OK)
  expect(messages()[0]!.state).toBe('acked')
})

test('ack는 보낼 때 열려 있던 세션의 것이라, 세션이 바뀐 뒤에 늦게 와도 이어서 진행을 보낸다', async () => {
  h.start(agentOnly())
  await h.tick()
  const { id } = messages()[0]!
  expect(messages()[0]!.session_key).toBe('i1:s1')
  h.transport.keys.set('w', 'i1:s2')
  expect(h.engine.ack('w', id)).toEqual(OK)
  expect(messages()[0]).toMatchObject({ state: 'acked', session_key: 'i1:s1' })
  await h.tick()
  expect(sent().map((s) => s.msg.kind)).toEqual(['instruction', 'continue'])
  expect(messages().at(-1)!.session_key).toBe('i1:s2')
})

test('다시 보내면 그때 열려 있는 세션의 것이 된다', async () => {
  h.start(agentOnly())
  await h.tick()
  h.clock.advance(120_000)
  await h.tick()
  h.transport.keys.set('w', 'i2:s2')
  h.engine.resend(messages()[0]!.id)
  expect(messages()[0]).toMatchObject({ state: 'sent', session_key: 'i2:s2' })
})

test('확인 메시지는 엔진이 보내지 않는다', async () => {
  h.register(agentOnly())
  const id = queue('probe')
  await h.tick()
  expect([sent(), stateOf(id)]).toEqual([[], 'queued'])
})

test('지시가 아닌 메시지는 세션 자리를 쓰지 않는다', async () => {
  h.close()
  h = setupHub({ limits: { maxActiveSessions: 1, ackTimeoutSec: 120 } })
  h.register(agentOnly('w3'))
  h.start(agentOnly('w'))
  await h.tick()
  queue('note', { workId: 'w3' })
  await h.tick()
  expect(sentTo()).toEqual(['w', 'w3'])
  write('1')
  complete()
  h.start(agentOnly('w2'))
  await h.tick()
  expect(sentTo()).toEqual(['w', 'w3', 'w2'])
})

test('세션이 없으면 기다렸다가 연결된 뒤에 보낸다', async () => {
  h.register(agentOnly())
  const id = queue('note')
  h.transport.offline('w')
  await h.tick()
  expect([sent().length, stateOf(id)]).toEqual([0, 'queued'])
  h.transport.online('w')
  await h.tick()
  expect([sent().length, stateOf(id)]).toEqual([1, 'sent'])
})

test('활성이 아닌 업무와 끝난 실행에는 취소만 보낸다', async () => {
  h.register(agentOnly())
  h.works.setStatus('w', 'paused')
  const paused = SIDE.map((kind) => queue(kind))
  await h.tick()
  expect(paused.map(stateOf)).toEqual(['sent', 'queued', 'queued', 'queued'])
  h.works.setStatus('w', 'active')
  await h.tick()
  expect(paused.map(stateOf)).toEqual(['sent', 'sent', 'sent', 'sent'])

  const runId = h.startRun('w')
  await h.engine.cancelRun(runId, '그만')
  const ended = SIDE.map((kind) => queue(kind, { runId }))
  await h.tick()
  expect(ended.map(stateOf)).toEqual(['sent', 'queued', 'queued', 'queued'])
})

test('앞의 메시지를 보내는 사이에 일시정지하거나 멈추면 다음 것을 보내지 않는다', async () => {
  h.register(agentOnly())
  const ids = [queue('note'), queue('note'), queue('note')]
  const once = (then: () => void) => {
    h.transport.beforeSend = () => {
      h.transport.beforeSend = undefined
      then()
    }
  }
  once(() => h.works.setStatus('w', 'paused'))
  await h.tick()
  expect(ids.map(stateOf)).toEqual(['sent', 'queued', 'queued'])
  h.works.setStatus('w', 'active')
  once(() => void h.engine.stop())
  await h.tick()
  expect(ids.map(stateOf)).toEqual(['sent', 'sent', 'queued'])
})

test('지시가 아닌 메시지도 전송 실패는 기록만 하고, ack가 없으면 unconfirmed가 되어 사용자가 다시 보낸다', async () => {
  const runId = h.start(agentOnly())
  await h.tick()
  // 취소가 cancel을 넣는다.
  await h.engine.cancelRun(runId, '그만')
  h.transport.failing = true
  const ids = [messages().at(-1)!.id, queue('note')]
  await h.tick()
  await h.tick()
  expect(h.events('messages.send_failed').map((e: { id: string }) => e.id)).toEqual(ids)
  expect(ids.map(stateOf)).toEqual(['sent', 'sent'])
  h.transport.failing = false
  expect(() => h.engine.resend(ids[1]!)).toThrow('sent')
  h.clock.advance(120_000 - 1)
  await h.tick()
  expect(ids.map(stateOf)).toEqual(['sent', 'sent'])
  h.clock.advance(1)
  await h.tick()
  expect([ids.map(stateOf), sent().length]).toEqual([['unconfirmed', 'unconfirmed'], 1])

  h.works.setStatus('w', 'paused')
  expect(() => h.engine.resend(ids[1]!)).toThrow('활성')
  h.engine.resend(ids[0]!)
  h.works.setStatus('w', 'active')
  h.engine.resend(ids[1]!)
  expect(sent().slice(1).map((s) => s.msg.messageId)).toEqual(ids)
  expect(h.engine.ack('w', ids[0]!)).toEqual(OK)
  expect(ids.map(stateOf)).toEqual(['done', 'sent'])
})

test('끝난 실행의 메모는 다시 보내지 않는다', async () => {
  const runId = h.start(agentOnly())
  await h.tick()
  const id = queue('note', { runId })
  await h.tick()
  write('1')
  complete()
  h.clock.advance(120_000)
  await h.tick()
  expect([h.run(), stateOf(id)]).toEqual(['succeeded', 'unconfirmed'])
  expect(() => h.engine.resend(id)).toThrow('끝난 실행입니다 (succeeded)')
})
