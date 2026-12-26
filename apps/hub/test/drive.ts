import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import type { JobSpec } from '@hub/protocol'
import { expect } from 'vitest'
import type { Decision } from '../src/approvals/approvals.ts'
import { type Hub, HubCrashed, setupHub } from './fakes.ts'

/** ARCHITECTURE.md 5장의 예 1 */
const WEEKLY = readFileSync(new URL('../../../packages/protocol/test/fixtures/weekly-report.yaml', import.meta.url), 'utf8')

export interface Scenario {
  /** 첫 초안의 숫자가 틀렸다. 검사가 잡거나(check), 사용자가 수정을 요청하고 고친 초안을 검사가 또 잡는다(changes). */
  wrongDraft?: 'check' | 'changes'
  /** 첫 지시의 전송이 실패해 사용자가 다시 보낸다. */
  firstSendFails?: boolean
  /** 첫 지시에 ack한 직후 세션이 닫히고 새 세션이 열린다. 새 세션은 앞의 지시를 모른다. */
  sessionReopens?: boolean
  /** false면 스크립트를 다시 실행할 수 없다. */
  idempotent?: false
  /** Hub가 꺼질 때 Runner도 함께 꺼져 작업과 결과를 잊는다. */
  runnerForgets?: boolean
  /** needs_check를 사용자가 확정하는 결과. 없으면 실제로 일어난 대로 정한다. */
  confirmAs?: 'succeeded' | 'failed'
  /** 이어받은 Hub도 첫 쓰기 직후에 한 번 더 꺼진다. */
  crashesAgain?: boolean
}

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
/** 스크립트를 실행하는 단계의 id */
export const scriptOf = ({ command }: JobSpec): string => basename(command.at(-1)!).split(/[_.]/)[0]!
const DONE = ['succeeded', 'failed', 'cancelled']
const WRONG = '틀린 숫자'
const BROKEN = '고치다 빠뜨린 숫자'
const FIXED = '고친 숫자'

function replaced(text: string, from: string | RegExp, to: string): string {
  const next = text.replace(from, () => to)
  if (next === text) throw new Error(`예시에 없는 내용입니다: ${from}`)
  return next
}

/** 주간 보고서 업무와, 거기에 필요한 사용자, 세션, Runner의 작업을 흉내 낸다. 어느 쪽도 Hub와 함께 꺼지지 않는다. */
export function weeklyReport(scenario: Scenario = {}) {
  const h: Hub = setupHub()
  // 예시 업무(weekly-report.yaml)의 프로젝트
  h.db.prepare("INSERT INTO projects (id, name) VALUES ('project-a', 'project-a')").run()
  const reports = join(h.tmp, '보고서 폴더')
  const daily = join(h.tmp, '일일 기록')
  mkdirSync(reports)
  mkdirSync(daily)
  writeFileSync(join(daily, '월요일.txt'), '일했다')

  let yaml = replaced(WEEKLY, /triggers:\r?\n.*\r?\n/, 'triggers: []\n')
  yaml = replaced(yaml, '"C:/work/a/daily"', JSON.stringify(daily))
  yaml = replaced(yaml, '"C:/work/a/reports"', JSON.stringify(reports))
  if (scenario.wrongDraft) yaml = replaced(yaml, 'run: verify_numbers.py', 'run: verify_numbers.py, onFail: { retryStep: draft, max: 1 }')
  if (scenario.wrongDraft === 'changes') yaml = replaced(yaml, 'show: [report.docx, verify]', 'show: [report.docx, verify], onReject: { retryStep: draft }')
  if (scenario.idempotent === false) yaml = replaced(yaml, /, idempotent: true/g, '')
  const workId = h.register(yaml)
  /** 세션이 쓰는 초안. 순서대로 */
  const drafts = { none: [FIXED], check: [WRONG, FIXED], changes: [WRONG, BROKEN, FIXED] }[scenario.wrongDraft ?? 'none']

  if (scenario.firstSendFails) {
    h.transport.beforeSend = () => {
      h.transport.beforeSend = undefined
      throw new Error('연결이 끊겼습니다')
    }
  }

  /** 세션이 받은 지시. 메시지마다 답을 받은 데까지 적는다. dropped는 그 지시를 받은 세션이 닫힌 것이다. */
  const received = new Map<string, { content: string; step: 'received' | 'acked' | 'written' | 'done' | 'dropped' }>()
  const kept = () => [...received.values()].filter((r) => r.step !== 'dropped')
  /** 사용자가 고른 판정과 받은 답. 답을 받지 못했으면 같은 판정을 다시 보낸다. */
  const decisions = new Map<string, { decision: Decision; answered: boolean }>()
  /** 사용자가 메시지마다 다시 보내기를 누른 횟수 */
  const resends = new Map<string, number>()
  /** 끝난 작업 */
  const finished = new Set<string>()
  let confirmed: 'succeeded' | 'failed' | undefined
  let needsCheckAt: string | undefined
  let crashes = 0

  const rows = <T>(sql: string) => h.db.prepare(sql).all() as T[]
  const outFile = (name: string) => join(h.runDir(workId), 'out', name)

  /** Hub에 요청 하나를 보낸다. 답을 받기 전에 Hub가 꺼지면 새 Hub를 띄우고 undefined를 돌려준다. */
  async function call<T>(request: () => T | Promise<T>): Promise<{ answer: T } | undefined> {
    try {
      // 쓰기 직후에 꺼졌으면 요청이 곧 실패하고, 기다리다 꺼졌으면 답이 오지 않는다.
      const answer = await Promise.race([(async () => request())(), h.died.then(() => setTimeout(30)).then(() => { throw new HubCrashed() })])
      if (!h.dead) return { answer }
    } catch (error) {
      if (!h.dead) throw error
    }
    expect(h.lateFiles(), '꺼진 Hub가 파일을 바꿨다').toEqual([])
    if (scenario.runnerForgets) for (const { jobId } of h.runner.started) h.runner.forget(jobId)
    h.takeOver()
    crashes++
    if (scenario.crashesAgain && crashes === 1) h.crashAfterWrite(1)
    return undefined
  }

  async function start(): Promise<void> {
    await call(() => h.startRun(workId))
    // 답을 받지 못했어도 만든 실행은 화면에 보이므로 다시 누르지 않는다.
    h.follow(rows<{ id: string }>('SELECT id FROM runs')[0]!.id)
  }

  /** 받은 지시마다 수신 확인, 산출물 쓰기, 완료 보고를 한 번씩 한다. 답을 받지 못한 호출만 되풀이한다. */
  async function session(): Promise<boolean> {
    let worked = false
    for (const { msg } of [...h.transport.sent]) {
      if (!received.has(msg.messageId)) {
        const content = drafts[kept().length]!
        received.set(msg.messageId, { content, step: 'received' })
        // 사용자의 요청은 그 뒤에 검사가 실패해도 남는다.
        expect(msg.body.includes('숫자를 고쳐 주세요')).toBe(scenario.wrongDraft === 'changes' && content !== WRONG)
        expect(msg.body.includes('숫자가 맞지 않습니다')).toBe(scenario.wrongDraft !== undefined && content === FIXED)
      }
      const mine = received.get(msg.messageId)!
      if (mine.step === 'done' || mine.step === 'dropped') continue
      worked = true
      if (mine.step === 'received') {
        const reply = await call(() => h.engine.ack(workId, msg.messageId))
        if (!reply) return true
        expect(reply.answer).toEqual({ ok: true })
        mine.step = 'acked'
        if (scenario.sessionReopens && received.size === 1) {
          h.transport.keys.set(workId, 'i2:s2')
          mine.step = 'dropped'
          continue
        }
      }
      if (mine.step === 'acked') {
        writeFileSync(outFile('report.md'), mine.content)
        mine.step = 'written'
      }
      const report = { runId: msg.runId!, stepId: msg.stepId!, outputs: ['report.md'], summary: '다 썼습니다' }
      const reply = await call(() => h.engine.completeStep(workId, report))
      if (!reply) return true
      expect(reply.answer).toEqual({ ok: true })
      mine.step = 'done'
    }
    return worked
  }

  function runScripts(): boolean {
    const jobs = h.runner.running()
    for (const spec of jobs) {
      const { exitCode, outputs, tail } = execute(spec)
      h.runner.finish(exitCode, outputs, { jobId: spec.jobId, tail })
      finished.add(spec.jobId)
    }
    return jobs.length > 0
  }

  /** Runner가 작업을 잃지 않았을 때 시작하는 스크립트 전부. 실패로 확정한 단계는 시작하지 못한 것이다. */
  function expectedScripts(): string[] {
    const all = {
      none: ['collect', 'verify', 'render'],
      check: ['collect', 'verify', 'verify', 'render'],
      changes: ['collect', 'verify', 'render', 'verify', 'verify', 'render'],
    }[scenario.wrongDraft ?? 'none']
    return confirmed === 'failed' ? all.slice(0, all.indexOf(needsCheckAt!)) : all
  }

  function execute(spec: JobSpec): { exitCode: number; outputs?: Record<string, string>; tail?: string } {
    const script = scriptOf(spec)
    if (script === 'collect') {
      return { exitCode: readdirSync(join(spec.env.HUB_IN!, 'logs')).length === 1 ? 0 : 1 }
    }
    const draft = readFileSync(join(spec.env.HUB_OUT!, 'report.md'), 'utf8')
    if (script === 'verify') {
      return draft === BROKEN || (scenario.wrongDraft === 'check' && draft === WRONG) ? { exitCode: 1, tail: '숫자가 맞지 않습니다' } : { exitCode: 0 }
    }
    return { exitCode: 0, outputs: { 'report.docx': `문서: ${draft}` } }
  }

  /** 확인되지 않은 지시를 다시 보내고 승인을 판정한다. */
  async function user(): Promise<boolean> {
    let worked = false
    for (const { id } of rows<{ id: string }>(`SELECT id FROM messages WHERE state = 'unconfirmed'`)) {
      worked = true
      resends.set(id, (resends.get(id) ?? 0) + 1)
      if (!(await call(() => h.engine.resend(id)))) return true
    }
    for (const a of rows<{ id: string; artifact_hash: string; payload: string }>(`SELECT * FROM approvals WHERE state = 'pending'`)) {
      if (decisions.has(a.id)) continue
      const { shown } = JSON.parse(a.payload) as { shown: { name: string; path?: string }[] }
      const seen = readFileSync(shown.find((s) => s.name === 'report.docx')!.path!, 'utf8')
      const wrong = seen.includes(WRONG)
      decisions.set(a.id, {
        decision: { verdict: wrong ? 'changes' : 'approve', reason: wrong ? '숫자를 고쳐 주세요' : undefined, artifactHash: a.artifact_hash, by: 'me', via: 'web' },
        answered: false,
      })
    }
    for (const [id, mine] of decisions) {
      if (mine.answered) continue
      worked = true
      const reply = await call(() => h.engine.decide(id, mine.decision))
      if (!reply) return true
      expect(reply.answer.state).toBe(mine.decision.verdict === 'approve' ? 'approved' : 'changes_requested')
      mine.answered = true
    }
    return worked
  }

  /** 사용자가 확정한다. 따로 정하지 않았으면 끝난 작업은 성공, 끝나지 않은 작업은 실패다. */
  async function confirm(): Promise<void> {
    const step = rows<{ id: string; step_key: string }>(`SELECT id, step_key FROM steps WHERE status = 'needs_check'`)[0]!
    needsCheckAt = step.step_key
    confirmed = scenario.confirmAs ?? (finished.has(step.id) ? 'succeeded' : 'failed')
    // 만들지 않은 산출물은 성공으로 확정할 수 없다.
    if (!finished.has(step.id) && step.step_key === 'render') await expect(h.engine.resolveStep(step.id, 'succeeded')).rejects.toThrow('산출물이 없습니다')
    await call(() => h.engine.resolveStep(step.id, confirmed!))
  }

  const w = {
    h, reports, received,
    /** 실행 중인 스크립트를 끝까지 돌린다. */
    runScripts,
    get crashes() { return crashes },
    get confirmed() { return confirmed },
    get needsCheckAt() { return needsCheckAt },
    get resends() { return [...resends.values()].reduce((sum, n) => sum + n, 0) },

    /** 실행이 끝날 때까지 사용자, 세션, Runner의 몫을 모두 한다. needs_check는 스크립트를 되풀이할 수 없는 업무에서만 받는다. */
    async driveToEnd(): Promise<void> {
      await start()
      let idle = 0
      for (let round = 0; round < 100; round++) {
        if (!(await call(() => h.tick()))) continue
        const status = h.run()
        if (DONE.includes(status)) return
        if (status === 'needs_check') {
          if (scenario.idempotent !== false) throw new Error(`needs_check가 됐습니다: ${JSON.stringify(h.events('step.status').at(-1))}`)
          await confirm()
          continue
        }
        const worked = [runScripts(), await session(), await user()].some(Boolean)
        if (worked) {
          idle = 0
          continue
        }
        // 전송하지 못한 지시는 ack 제한 시간이 지나야 사용자에게 보인다.
        if (++idle > 2) break
        h.clock.advance(120_000)
      }
      const open = rows('SELECT step_key, attempt, status FROM steps')
      throw new Error(`실행이 멈췄습니다: ${h.run()} ${JSON.stringify(open)} ${JSON.stringify(rows('SELECT id, state FROM messages'))}`)
    },

    /** 끝난 실행이 남긴 것을 모두 확인한다. 성공이든 실패든 지켜야 하는 것이다. started는 Runner가 실제로 시작해야 하는 스크립트다. */
    async expectSettled(started = expectedScripts()): Promise<void> {
      expect(h.runner.started.map(scriptOf), '실제로 시작한 스크립트').toEqual(started)

      // 끝난 뒤에는 할 일이 남지 않는다.
      const events = () => h.db.prepare('SELECT COUNT(*) FROM events').pluck().get()
      const before = events()
      await h.tick()
      expect(events(), '끝난 뒤의 tick이 기록을 남겼다').toBe(before)

      const steps = rows<{ id: string; step_key: string; kind: string; status: string }>('SELECT * FROM steps ORDER BY rowid')
      expect(rows('SELECT id FROM runs')).toHaveLength(1)
      expect(steps.filter((s) => !DONE.includes(s.status)), '끝나지 않은 단계').toEqual([])
      expect(rows(`SELECT * FROM jobs WHERE state = 'running'`), '끝나지 않은 작업').toEqual([])
      expect(rows(`SELECT * FROM messages WHERE state NOT IN ('done', 'cancelled')`), '끝나지 않은 메시지').toEqual([])
      expect(rows(`SELECT * FROM approvals WHERE state = 'pending'`), '끝나지 않은 승인').toEqual([])
      expect(rows(`SELECT * FROM effects WHERE state <> 'done'`), '끝나지 않은 저장').toEqual([])

      // 작업 id는 단계의 시도마다 하나다. Runner까지 잊은 경우에만 되풀이할 수 있는 작업을 한 번 더 한다.
      const rerun = (s: { kind: string }) => scenario.runnerForgets && (s.kind === 'check' || scenario.idempotent !== false)
      for (const s of steps.filter((s) => s.kind === 'script' || s.kind === 'check')) {
        const starts = h.runner.startsOf(s.id)
        expect(starts, `${s.step_key}을 실행한 횟수`).toBeLessThanOrEqual(rerun(s) ? 2 : 1)
        if (s.status === 'succeeded') expect(finished.has(s.id), `실행하지 않고 성공한 ${s.step_key}`).toBe(true)
      }

      // 지시는 한 번만 보내고, 더 보낸 것은 모두 사용자가 고른 것이다.
      for (const id of received.keys()) {
        const deliveries = h.transport.sent.filter((s) => s.msg.messageId === id).length
        expect(deliveries, '지시를 보낸 횟수').toBeLessThanOrEqual(1 + (resends.get(id) ?? 0))
      }

      // 저장한 파일은 승인한 그 내용이다. 승인하지 않았으면 아무것도 저장하지 않는다.
      const approved = rows<{ payload: string }>(`SELECT payload FROM approvals WHERE state = 'approved'`)
      const names = readdirSync(reports)
      if (h.run() !== 'succeeded') {
        expect([approved, rows('SELECT key FROM effects'), names]).toEqual([[], [], []])
        return
      }
      expect(approved).toHaveLength(1)
      expect(names).toEqual(['report.docx'])
      const { shown } = JSON.parse(approved[0]!.payload) as { shown: { name: string; sha256: string }[] }
      const saved = readFileSync(join(reports, 'report.docx'))
      expect(sha(saved)).toBe(shown.find((s) => s.name === 'report.docx')!.sha256)
      expect(saved.toString('utf8')).toBe(`문서: ${FIXED}`)
      expect(rows('SELECT key FROM effects')).toHaveLength(1)

      expect(kept().map((r) => r.step)).toEqual(drafts.map(() => 'done'))
      expect(rows(`SELECT id FROM messages WHERE kind = 'continue'`), '이어서 진행').toHaveLength(scenario.sessionReopens ? 1 : 0)
      const attempts = (key: string) => steps.filter((s) => s.step_key === key).length
      expect(['collect', 'draft', 'verify', 'render', 'confirm', 'publish'].map(attempts)).toEqual(
        // 검사가 실패하면 뒤 단계는 아직 시작하지 않아 새 시도를 만들지 않는다.
        { none: [1, 1, 1, 1, 1, 1], check: [1, 2, 2, 1, 1, 1], changes: [1, 3, 3, 2, 2, 1] }[scenario.wrongDraft ?? 'none'],
      )
    },
  }
  return w
}

export type Weekly = ReturnType<typeof weeklyReport>

export async function using<T>(scenario: Scenario, work: (w: Weekly) => Promise<T>): Promise<T> {
  const w = weeklyReport(scenario)
  try {
    return await work(w)
  } finally {
    w.h.close()
  }
}

/** 처음 꺼진 자리와 그 순간의 모습, 그리고 실행이 끝난 상태 */
export interface CrashPoint {
  /** 마지막으로 커밋한 쓰기의 마지막 이벤트 */
  write: string
  savedFiles: number
  delivered: number
  /** Hub가 꺼진 횟수 */
  crashes: number
  /** 실행이 끝날 때까지 사용자가 다시 보낸 횟수 */
  resends: number
  needsCheckAt: string | undefined
  confirmed: string | undefined
}

/** 꺼지지 않은 실행의 쓰기를 세고, 실행마다 그 쓰기 하나의 직후에 꺼 본다. 꺼진 자리를 순서대로 돌려준다. */
export async function crashEverywhere(scenario: Scenario): Promise<CrashPoint[]> {
  const writes = await using(scenario, async (w) => {
    const before = w.h.writes
    await w.driveToEnd()
    const total = w.h.writes - before
    expect(w.h.run()).toBe('succeeded')
    await w.expectSettled()
    return total
  })
  const failures: string[] = []
  const crashAt = async (n: number, w: Weekly): Promise<CrashPoint> => {
    let seen = { write: '꺼지지 않음', savedFiles: 0, delivered: 0 }
    w.h.crashAfterWrite(n)
    void w.h.died.then(() => {
      seen = { write: w.h.lastWrite, savedFiles: readdirSync(w.reports).length, delivered: w.h.transport.sent.length }
    })
    try {
      await w.driveToEnd()
      expect(seen.write).not.toBe('꺼지지 않음')
      // 실행하지 않은 스크립트를 사용자가 실패로 확정한 때만 실패로 끝난다.
      expect(w.h.run()).toBe(w.confirmed ?? 'succeeded')
      await w.expectSettled()
    } catch (error) {
      failures.push(`n=${n} (${seen.write}): ${(error as Error).stack}`)
    }
    return { ...seen, crashes: w.crashes, resends: w.resends, needsCheckAt: w.needsCheckAt, confirmed: w.confirmed }
  }
  const points = await Promise.all(Array.from({ length: writes }, (_, i) => using(scenario, (w) => crashAt(i + 1, w))))
  expect(failures).toEqual([])
  return points
}

/** 쓰기마다 한 번씩 실행하는 시험의 제한 시간(ms) */
export const MATRIX_LIMIT = 60_000
