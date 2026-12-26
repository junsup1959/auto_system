import { randomUUID } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'
import { type JobRunner, MAX_REQUEST, parseDefinition, type SessionTransport, type WorkDefinition } from '@hub/protocol'
import { type DecideResult, type Decision, decideApproval } from '../approvals/approvals.ts'
import type { ArtifactStore } from '../artifacts/store.ts'
import { appendEvent } from '../db/events.ts'
import { assertLease, type Ctx, LeaseLostError, writeTx } from '../db/lease.ts'
import { settleLeftover } from '../effects/publish.ts'
import { NotFound, Refused } from '../errors.ts'
import { InvalidDefinition, type Works } from '../works/works.ts'
import { readySteps, type StepRow } from './graph.ts'
import { ackMessage, closeInstruction, deliverQueued, resendMessage, storeReply } from './messages.ts'
import { isPrepared, prepareRun, runDir } from './prepare.ts'
import { deliveredInstruction, queueCancel, queueMessage } from './queue.ts'
import {
  type Deps, insertStep, latestSteps, needsCheck, RUN_SQL, type RunRow, type Step, type StepHandler, storeOutput, type Task,
  unreadable, UnsupportedStep,
} from './steps/handler.ts'
import { actionHandler } from './steps/action.ts'
import { acceptReport, agentHandler, syncSession } from './steps/agent.ts'
import { approvalHandler } from './steps/approval.ts'
import { closeUnknownJob, confirmProblem, DEFAULT_INTERPRETERS, jobHandler, killJob, reapJob, reopenJobs } from './steps/job.ts'
import { ENDED_SQL, isEnded, isKnownStatus, transition } from './transition.ts'
import { answerDecision, askDecision, resumeInstruction, toolsBlocked, turnEnded, turnFailed } from './turns.ts'

export interface Limits {
  maxActiveSessions: number
  ackTimeoutSec: number
}

export interface EngineDeps {
  ctx: Ctx
  works: Works
  artifacts: ArtifactStore
  runner: JobRunner
  transport: SessionTransport
  workspaceRoot: string
  /** 확장자(소문자) -> 스크립트 경로 앞에 붙일 명령 */
  interpreters?: Record<string, string[]>
  limits?: Limits
  /** 실행 하나를 진행하지 못했을 때 바로 부른다. 세션 메시지를 보내지 못했으면 id가 없다. 있으면 tick은 이 오류들로 거부하지 않는다. */
  onRunError?: (id: string | undefined, error: unknown) => void
  /** 멈추라고 한 일이 끝나기를 기다리는 시간의 상한(ms) */
  stopMs?: number
}

/** 멈추기를 기다리다 만 일. doing은 단계의 종류나 하던 일의 이름이다. */
export interface Unfinished {
  /** 한 실행의 일이 아니면 없다. */
  runId?: string
  doing: string
}

/** 세션의 도구 호출에 돌려주는 답 */
export type ToolResult = { ok: true } | { ok: false; error: string }

const HANDLERS: Partial<Record<Step['kind'], StepHandler>> = {
  script: jobHandler,
  check: jobHandler,
  agent: agentHandler,
  approval: approvalHandler,
  action: actionHandler,
}

const UNKNOWN_STATUS = '이 버전이 모르는 상태입니다'

/** 끊긴 네트워크 드라이브의 읽기는 끝나지 않을 수 있다. Runner의 제한 시간(5초)과 같다. */
const STOP_MS = 5000
/** Node의 파일 작업은 스레드 4개를 로그인 계산, 저장, 영구 삭제와 함께 쓴다. 입력 복사가 다 차지하지 않게 한다. */
const MAX_COPIES = 2

const inProgress = (row: StepRow): boolean => row.status === 'running' || row.status === 'waiting'

export class Engine {
  private readonly deps: Deps
  private readonly onRunError: EngineDeps['onRunError']
  private readonly stopMs: number
  private stopped = false
  /** 하던 복사를 멈춘다. 멈출 때마다 새로 만든다. */
  private copying = new AbortController()
  private ticking: Promise<void> | undefined
  private again = false
  /** 뒤에서 입력을 복사하는 실행. 거부되지 않는다. loop가 끝난 뒤에 남은 것은 멈추라고 했지만 읽기가 끝나지 않은 것이다. */
  private readonly copies = new Map<string, Promise<void>>()
  /** 마지막 tick() 뒤에 실패한 복사. 다음 tick()이 비우고 다시 한다. */
  private readonly copyErrors = new Map<string, unknown>()
  /** 복사가 끝나 다시 봐야 한다. */
  private copied = false
  private wake: (() => void) | undefined
  /** tick이 지금 하는 일. 한 번에 하나다. */
  private doing: Unfinished | undefined

  constructor({ onRunError, stopMs = STOP_MS, ...deps }: EngineDeps) {
    this.onRunError = onRunError
    this.stopMs = stopMs
    this.deps = {
      ...deps,
      interpreters: deps.interpreters ?? DEFAULT_INTERPRETERS,
      limits: deps.limits ?? { maxActiveSessions: 2, ackTimeoutSec: 120 },
    }
  }

  /** 실행을 대기열에 넣는다. 진행은 tick이 한다. 같은 requestId로 다시 부르면 처음 만든 실행이다. */
  startRun(workId: string, opts: { request?: string; requestId: string }): string {
    const { requestId } = opts
    const request = opts.request ?? null
    return writeTx(this.deps.ctx, (): string => {
      const work = this.work(workId)
      // 상태를 보기 전에 돌려준다. 첫 요청 뒤에 일시정지했어도 그 요청은 이미 받은 것이다.
      const made = this.madeRun(workId, requestId, request)
      if (made !== undefined) return made
      if (work.status !== 'active') throw new Refused(`활성 업무만 실행할 수 있습니다: ${workId}`)
      return this.insertRun(workId, work.version, this.definition(workId, work.version), { request, requestId })
    })
  }

  /**
   * 사용자가 업무에 보낸 지시. 끝나지 않은 실행이 있으면 그 실행의 메모로 넣고, 없으면 이 글을 request로 새 실행을 만든다.
   * 고르는 것과 넣는 것이 한 트랜잭션이라 그사이 끝난 실행에 붙지 않는다. 메모는 승인으로 세지 않는다.
   * 같은 requestId로 다시 부르면 처음의 답이다.
   */
  instruct(workId: string, { text, requestId }: { text: string; requestId: string }): { messageId: string } | { runId: string } {
    const { ctx } = this.deps
    return writeTx(ctx, (): { messageId: string } | { runId: string } => {
      const work = this.work(workId)
      const note = ctx.db.prepare('SELECT id, work_id, kind, body FROM messages WHERE request_id = ?').get(requestId) as
        | { id: string; work_id: string; kind: string; body: string }
        | undefined
      if (note) {
        if (note.work_id !== workId || note.kind !== 'note' || note.body !== text) throw new Refused(`다른 지시에 이미 쓴 요청 id입니다: ${requestId}`)
        return { messageId: note.id }
      }
      const made = this.madeRun(workId, requestId, text)
      if (made !== undefined) return { runId: made }
      if (work.status !== 'active') throw new Refused(`활성 업무에만 지시할 수 있습니다: ${workId}`)

      const noAgent = () => new Refused(`세션이 하는 단계가 없어 지시를 받을 수 없는 업무입니다: ${workId}`)
      // 하고 있는 실행이 먼저이고, 없으면 다음에 시작할 실행이다.
      const runId = ctx.db
        .prepare(`SELECT id FROM runs WHERE work_id = ? AND status NOT IN ${ENDED_SQL} ORDER BY status = 'queued', created_at, rowid LIMIT 1`)
        .pluck()
        .get(workId) as string | undefined
      if (runId !== undefined) {
        if (!ctx.db.prepare("SELECT 1 FROM steps WHERE run_id = ? AND kind = 'agent'").get(runId)) throw noAgent()
        return { messageId: queueMessage(ctx, { workId, runId, kind: 'note', body: text, requestId }) }
      }
      const def = this.definition(workId, work.version)
      if (!def.steps.some((step) => step.kind === 'agent')) throw noAgent()
      return { runId: this.insertRun(workId, work.version, def, { request: text, requestId }) }
    })
  }

  private work(workId: string): { status: string; version: number } {
    const work = this.deps.ctx.db.prepare('SELECT status, current_version AS version, purged_at FROM works WHERE id = ?').get(workId) as
      | { status: string; version: number; purged_at: number | null }
      | undefined
    if (!work || work.purged_at !== null) throw new NotFound(`업무가 없습니다: ${workId}`)
    return work
  }

  /** 이 requestId로 이미 만든 실행 */
  private madeRun(workId: string, requestId: string, request: string | null): string | undefined {
    const made = this.deps.ctx.db.prepare('SELECT id, work_id, request FROM runs WHERE request_id = ?').get(requestId) as
      | { id: string; work_id: string; request: string | null }
      | undefined
    if (made && (made.work_id !== workId || made.request !== request)) throw new Refused(`다른 실행에 이미 쓴 요청 id입니다: ${requestId}`)
    return made?.id
  }

  /**
   * 보내기 전에 실행이 성공한 사용자의 메모를 다음 실행의 request로 넘긴다. 받았다고 답한 지시라 버리지 않는다.
   * 합쳐서 MAX_REQUEST를 넘으면 자르지 않고 메모 단위로 실행을 나눈다. 넘길 수 없으면 전하지 못했다고 남긴다.
   * 실행을 끝내는 트랜잭션에서, 끝내기 전에 부른다.
   */
  private carryNotes(run: RunRow): void {
    const { ctx } = this.deps
    const notes = ctx.db
      .prepare(`SELECT id, body FROM messages WHERE run_id = ? AND kind = 'note' AND state = 'queued' AND request_id IS NOT NULL ORDER BY rowid`)
      .all(run.id) as { id: string; body: string }[]
    if (notes.length === 0) return
    const { version, def, problem } = this.nextFor(run.work_id)
    if (def === undefined) {
      const reason = `실행이 끝났습니다. 세션에 전하지 못했습니다: ${problem}`
      for (const { id } of notes) transition(ctx, 'message', id, 'cancelled', { reason })
      return
    }
    const groups: { ids: string[]; request: string }[] = []
    for (const { id, body } of notes) {
      const last = groups.at(-1)
      const joined = last && `${last.request}\n\n${body}`
      // API와 같이 코드 포인트로 센다.
      if (last && joined !== undefined && [...joined].length <= MAX_REQUEST) {
        last.ids.push(id)
        last.request = joined
      } else groups.push({ ids: [id], request: body })
    }
    const link = ctx.db.prepare('UPDATE messages SET next_run_id = ? WHERE id = ?')
    for (const { ids, request } of groups) {
      // 같은 키로 다시 오면 메모의 답을 준다. 실행에는 키를 적지 않는다.
      const next = this.insertRun(run.work_id, version, def, { request, requestId: null })
      for (const id of ids) {
        link.run(next, id)
        transition(ctx, 'message', id, 'cancelled', { reason: '보내기 전에 실행이 끝나 다음 실행의 요청으로 넘겼습니다', data: { nextRunId: next } })
      }
    }
  }

  /** 지시를 받을 새 실행의 정의. 만들 수 없으면 이유 */
  private nextFor(workId: string): { version: number; def?: WorkDefinition; problem?: string } {
    const { status, version } = this.work(workId)
    if (status !== 'active') return { version, problem: '활성 업무가 아닙니다' }
    try {
      const def = this.definition(workId, version)
      return def.steps.some((step) => step.kind === 'agent') ? { version, def } : { version, problem: '세션이 하는 단계가 없는 업무입니다' }
    } catch (error) {
      if (!(error instanceof InvalidDefinition)) throw error
      return { version, problem: '업무 정의를 읽을 수 없습니다' }
    }
  }

  /** writeTx 안에서만 부른다. */
  private insertRun(workId: string, version: number, def: WorkDefinition, a: { request: string | null; requestId: string | null }): string {
    const { ctx } = this.deps
    const runId = randomUUID()
    ctx.db
      .prepare(
        `INSERT INTO runs (id, work_id, version, trigger_kind, request, status, created_at, request_id)
         VALUES (?, ?, ?, 'manual', ?, 'queued', ?, ?)`,
      )
      .run(runId, workId, version, a.request, ctx.clock.now(), a.requestId)
    for (const step of def.steps) insertStep(ctx, runId, step)
    appendEvent(ctx.db, { type: 'runs.created', workId, runId, payload: { version } }, ctx.clock.now())
    return runId
  }

  /** 할 일이 없고 시작한 복사도 모두 끝날 때까지 진행한다. 도는 중이나 복사를 기다리는 중에 부르면 같은 tick이 바로 한 번 더 본다. */
  tick(): Promise<void> {
    if (this.stopped) return this.ticking ?? Promise.resolve()
    this.again = true
    this.wake?.()
    this.ticking ??= this.loop()
    return this.ticking
  }

  /**
   * 하던 복사를 멈추고 더는 아무것도 시작하지 않는다. 진행 중인 tick도 하던 단계까지만 하고 끝난다.
   * 끝나지 않는 일은 stopMs까지만 기다린다. 그 뒤에 끝난 복사는 DB를 쓰지 않는다.
   * 끝나지 않아 두고 가는 일을 돌려준다. 거부되지 않는다.
   */
  async stop(): Promise<Unfinished[]> {
    this.stopped = true
    this.wake?.()
    if (await this.stopCopies(this.ticking?.catch(() => {}))) return []
    const copies = [...this.copies.keys()].map((runId) => ({ runId, doing: '입력 복사' }))
    return this.doing ? [this.doing, ...copies] : copies
  }

  /** 하던 복사를 멈추고, 멈추기를 상한까지 기다린다. 모두 멈췄으면 true */
  private async stopCopies(also?: Promise<void>): Promise<boolean> {
    this.copying.abort()
    this.copying = new AbortController()
    const waited = new AbortController()
    const limit = setTimeout(this.stopMs, undefined, { signal: waited.signal }).then(() => false, () => false)
    const ended = await Promise.race([Promise.all([also, ...this.copies.values()]).then(() => true), limit])
    waited.abort()
    return ended
  }

  /** 취소를 먼저 저장하고 작업을 죽인다. 죽이지 못한 작업은 tick이 이어서 정리한다. */
  async cancelRun(runId: string, reason: string): Promise<void> {
    const { ctx } = this.deps
    const { db } = ctx
    const ids = (sql: string) => db.prepare(sql).pluck().all(runId) as string[]
    const run = writeTx(ctx, () => {
      const row = this.run(runId)
      // 모르는 상태에서는 needs_check로만 갈 수 있다. 남은 단계는 transition이 함께 취소한다.
      if (!isKnownStatus('run', row.status)) transition(ctx, 'run', runId, 'needs_check', { reason: UNKNOWN_STATUS })
      transition(ctx, 'run', runId, 'cancelled', { reason })
      reopenJobs(ctx, row)
      return row
    })
    const jobs = ids(`SELECT j.id FROM jobs j JOIN steps s ON s.id = j.step_id WHERE s.run_id = ? AND j.state = 'running'`)
    for (const jobId of jobs) await killJob(this.deps, run, jobId)
  }

  /** 사용자가 needs_check의 결과를 확정한다. 스크립트를 성공으로 확정할 때는 아직 돌거나 결과가 있는지 Runner에 먼저 묻는다. */
  async resolveStep(stepId: string, outcome: 'succeeded' | 'failed'): Promise<void> {
    const { ctx } = this.deps
    const refuse = (problem: string | undefined) => {
      if (problem !== undefined) throw new Refused(`확정할 수 없습니다. ${problem}`)
    }
    // 받을 수 없는 요청은 Runner에 묻지 않고 거절한다.
    this.confirmable(stepId, outcome)
    if (outcome === 'succeeded') refuse(await confirmProblem(this.deps, stepId))
    writeTx(ctx, () => {
      // 묻는 사이에 취소됐을 수 있다.
      const { kind, run, row, task } = this.confirmable(stepId, outcome)
      const why = { reason: '사용자가 확정' }
      const resolved = HANDLERS[kind]?.resolve?.(this.deps, { run, row }, task, outcome) ?? {}
      refuse('problem' in resolved ? resolved.problem : task && outcome === 'succeeded' ? storeOutput(this.deps, task) : undefined)
      // 위에서 Runner도 모른다고 답했다. 도는 중이라고 남겨 두지 않는다.
      if (outcome === 'succeeded') {
        closeUnknownJob(ctx, run, stepId)
        closeInstruction(ctx, stepId, why)
      }
      const record = 'record' in resolved ? resolved.record : undefined
      const result = JSON.stringify({ confirmedBy: 'user', outcome, ...record })
      ctx.db.prepare('UPDATE steps SET result = ? WHERE id = ?').run(result, stepId)
      transition(ctx, 'step', stepId, outcome, why)
      transition(ctx, 'run', run.id, outcome === 'succeeded' ? 'running' : 'failed', why)
      if (outcome === 'failed') {
        reopenJobs(ctx, run)
        // 보고하지 않은 세션은 이 일을 아직 하고 있을 수 있다.
        if (deliveredInstruction(ctx, stepId)) queueCancel(ctx, { workId: run.work_id, runId: run.id, stepId })
      }
    })
  }

  /** 이 결과로 확정할 수 있는 단계를 읽는다. 확정할 수 없으면 이유를 던진다. */
  private confirmable(stepId: string, outcome: 'succeeded' | 'failed') {
    const { ctx } = this.deps
    const found = ctx.db.prepare('SELECT run_id, kind FROM steps WHERE id = ?').get(stepId) as
      | { run_id: string; kind: Step['kind'] }
      | undefined
    if (!found) throw new NotFound(`단계가 없습니다: ${stepId}`)
    const { run_id: runId, kind } = found
    const run = this.run(runId)
    const row = latestSteps(ctx, runId).find((r) => r.id === stepId)
    if (row?.status !== 'needs_check' || run.status !== 'needs_check') {
      throw new Refused(`확인을 기다리는 단계가 아닙니다: ${stepId}`)
    }
    // 승인은 decide로만 받는다. 확정으로 건너뛰면 보지 않은 것이 통과한다.
    if (outcome === 'succeeded' && kind === 'approval') {
      throw new Refused(`승인 단계는 성공으로 확정할 수 없습니다: ${stepId}`)
    }
    // 실패는 정의를 읽을 수 없어도 확정할 수 있다. 성공은 산출물을 알아야 한다.
    let task: Task | undefined
    try {
      task = this.task(runId, row)
    } catch (error) {
      if (!(error instanceof InvalidDefinition)) throw error
      if (outcome === 'succeeded') throw new Refused(`성공으로 확정하려면 이 버전이 업무 정의를 읽을 수 있어야 합니다. ${error.message}`)
    }
    return { kind, run, row, task }
  }

  /**
   * 사용자가 needs_check나 waiting_limit인 실행을 멈춘 자리에서 다시 진행하게 한다. agent 단계에는 "이어서 진행"을 보낸다.
   * 결과를 정하지 않으므로, 여전히 알 수 없으면 다음 tick이 다시 needs_check로 둔다.
   */
  resumeRun(runId: string): void {
    const { ctx } = this.deps
    writeTx(ctx, () => {
      const run = this.run(runId)
      if (run.status !== 'needs_check' && run.status !== 'waiting_limit') {
        throw new Refused(`확인이나 재개를 기다리는 실행이 아닙니다: ${runId} (${run.status})`)
      }
      const why = { reason: '사용자가 이어서 진행' }
      const kindOf = ctx.db.prepare('SELECT kind FROM steps WHERE id = ?').pluck()
      for (const { id, status } of latestSteps(ctx, runId)) {
        // 한도에 걸린 단계는 running 그대로다.
        if (status !== 'needs_check' && status !== 'running') continue
        const kind = kindOf.get(id) as string
        if (kind === 'agent') resumeInstruction(ctx, run, id, why.reason)
        if (status === 'running') continue
        transition(ctx, 'step', id, 'running', why)
        // 다음 tick이 새 승인을 만든다.
        if (kind === 'approval') transition(ctx, 'step', id, 'waiting', why)
      }
      transition(ctx, 'run', runId, 'running', why)
    })
  }

  /** 사용자의 승인 판정. 다음 tick이 이어 간다. */
  decide(approvalId: string, d: Decision): DecideResult {
    return decideApproval(this.deps, this.task, approvalId, d)
  }

  /** 세션이 메시지를 받았다고 알렸다. */
  ack(workId: string, messageId: string): ToolResult {
    return ackMessage(this.deps, workId, messageId)
  }

  /** 세션이 메시지에 답했다. text는 비밀값을 가린 것이다. 같은 메시지에 같은 답이 또 오면 하나만 남긴다. */
  reply(workId: string, a: { messageId: string; text: string }): ToolResult {
    return storeReply(this.deps.ctx, workId, a)
  }

  /** 세션의 완료 보고. outputs는 reportedOutputs로 기록만 하고, 받을지는 정의의 output 파일로 정한다. */
  completeStep(workId: string, a: { runId: string; stepId: string; outputs: string[]; summary: string }): ToolResult {
    return acceptReport(this.deps, this.task, workId, { ...a, done: 'succeeded' })
  }

  /** 세션이 수행할 수 없다고 보고했다. onFail을 따른다. */
  failStep(workId: string, a: { runId: string; stepId: string; reason: string }): ToolResult {
    return acceptReport(this.deps, this.task, workId, { ...a, done: 'failed' })
  }

  /** 사용자가 unconfirmed 메시지를 다시 보낸다. 보낼 수 없으면 이유를 던진다. */
  resend(messageId: string): void {
    resendMessage(this.deps, messageId)
  }

  /**
   * 세션의 턴이 끝났다(Stop). ask가 있으면 Stop hook이 그 글로 턴을 이어 가게 한다.
   * 백그라운드 서브에이전트나 명령이 아직 돌 때의 Stop과 서브에이전트의 이벤트는 부르는 쪽이 거른다.
   */
  turnEnded(workId: string): { ask?: string } {
    return turnEnded(this.deps, workId)
  }

  /** 세션의 턴이 오류로 끝났다(StopFailure). rate_limit이면 waiting_limit, 나머지는 needs_check다. */
  turnFailed(workId: string, error: string): void {
    turnFailed(this.deps, workId, error)
  }

  /** 세션의 질문. 같은 callId로 다시 불러도 질문은 하나다. */
  askDecision(workId: string, a: { callId: string; runId: string; stepId: string; question: string; options: string[] }): ToolResult {
    return askDecision(this.deps, workId, a)
  }

  /** 질문에 대한 사용자의 답. 보내는 것은 tick이 한다. */
  answerDecision(approvalId: string, answer: string, by: { user: string }): DecideResult {
    return answerDecision(this.deps, approvalId, answer, by)
  }

  /** 이 업무의 세션이 bridge 도구 외의 도구를 쓰면 안 되는 이유. 없으면 써도 된다. */
  toolsBlocked(workId: string): string | undefined {
    return toolsBlocked(this.deps, workId)
  }

  /** 세션이 연결되거나 끊겼다. 상태만 맞추고 보내는 것은 tick이 한다. */
  sessionChanged(workId: string): void {
    if (typeof workId !== 'string') return
    const runs = this.deps.ctx.db.prepare(`${RUN_SQL} WHERE r.work_id = ? AND r.status IN ('running', 'waiting_session')`).all(workId)
    for (const run of runs as RunRow[]) syncSession(this.deps, run)
  }

  private async loop(): Promise<void> {
    // ticking이 채워진 뒤에 시작한다.
    await Promise.resolve()
    // 여러 번 돌면 마지막에 본 결과만 알린다. 앞의 오류는 그사이 풀렸을 수 있다.
    let failed = new Map<string | undefined, unknown>()
    try {
      while (!this.stopped && (this.again || this.copied || this.copies.size > 0)) {
        if (!this.again && !this.copied) {
          await new Promise<void>((resolve) => { this.wake = resolve })
          this.wake = undefined
          continue
        }
        if (this.again) this.copyErrors.clear()
        this.again = false
        this.copied = false
        failed = await this.pass()
      }
    } catch (error) {
      // 복사가 모두 끝나기를 기다리면 그동안 오류를 아무도 모른다. 멈춘 실행은 다음 tick이 처음부터 다시 복사한다.
      await this.stopCopies()
      throw error
    } finally {
      this.ticking = undefined
    }
    if (this.onRunError) return
    const errors = [...new Map([...failed, ...this.copyErrors]).values()]
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, `실행 ${errors.length}건을 진행하지 못했습니다`)
  }

  /**
   * 실행 폴더를 준비한다. 입력이 있으면 얼마나 걸릴지 몰라 뒤에서 복사를 시작만 하고 false를 돌려준다.
   * 입력이 없으면 양식만 복사하므로 기다린다. 그래야 이번에 준비한 실행도 세션 자리를 우선순위대로 받는다.
   */
  private async prepare(run: RunRow, def: WorkDefinition): Promise<boolean> {
    if (def.inputs.length === 0) {
      await prepareRun(this.deps, run, def, this.copying.signal)
      return true
    }
    // 자리가 없으면 시작하지 않는다. 하던 복사가 끝나면 loop가 다시 본다.
    if (this.copies.size < MAX_COPIES && !this.copies.has(run.id) && !this.copyErrors.has(run.id)) {
      this.copies.set(run.id, this.copy(run, def))
    }
    return false
  }

  private async copy(run: RunRow, def: WorkDefinition): Promise<void> {
    try {
      await prepareRun(this.deps, run, def, this.copying.signal)
    } catch (error) {
      this.copyErrors.set(run.id, error)
      // lease를 잃은 것은 이 실행의 문제가 아니다. 곧 loop가 알아채고 끝난다.
      if (!(error instanceof LeaseLostError)) this.onRunError?.(run.id, error)
    }
    this.copies.delete(run.id)
    this.copied = true
    this.wake?.()
  }

  /** 모든 실행을 한 번씩 보고 실행마다 마지막 오류를 돌려준다. 한 실행의 오류가 다른 실행을 막지 않는다. */
  private async pass(): Promise<Map<string | undefined, unknown>> {
    const { ctx } = this.deps
    const { db } = ctx
    assertLease(ctx)
    const errors = new Map<string | undefined, unknown>()
    const attempt = async (runId: string | undefined, work: () => Promise<void>, doing = '준비나 정리') => {
      if (this.stopped) return
      this.doing = { runId, doing }
      try {
        await work()
      } catch (error) {
        // lease를 잃었으면 더 할 수 있는 일이 없다.
        if (error instanceof LeaseLostError) throw error
        errors.set(runId, error)
        this.onRunError?.(runId, error)
      } finally {
        this.doing = undefined
      }
    }

    await attempt(undefined, () => deliverQueued(this.deps, () => this.stopped), '세션 메시지 보내기')

    const orphans = db
      .prepare(
        `SELECT j.id AS job_id, r.id, r.work_id FROM jobs j JOIN steps s ON s.id = j.step_id JOIN runs r ON r.id = s.run_id
         WHERE j.state = 'running' AND r.status IN ${ENDED_SQL}`,
      )
      .all() as { job_id: string; id: string; work_id: string }[]
    for (const job of orphans) await attempt(job.id, () => reapJob(this.deps, job, job.job_id))

    // 저장하는 도중에 꺼진 뒤 취소된 것. 저장은 tick 안에서만 하므로 지금 진행 중인 것은 없다.
    const leftovers = db
      .prepare(`SELECT e.key, r.id FROM effects e JOIN runs r ON r.id = e.run_id WHERE e.action = 'file.publish' AND e.state = 'planned' AND r.status IN ${ENDED_SQL}`)
      .all() as { key: string; id: string }[]
    for (const effect of leftovers) await attempt(effect.id, () => settleLeftover(ctx, effect.key))

    const openRuns = (order: string) =>
      db
        .prepare(
          `SELECT r.id FROM runs r JOIN works w ON w.id = r.work_id
           WHERE r.status NOT IN ('queued', 'needs_check') AND r.status NOT IN ${ENDED_SQL} ORDER BY ${order} r.created_at, r.rowid`,
        )
        .pluck()
        .all() as string[]
    /** 세션을 쓰는 단계를 시작할 차례인 실행 */
    const waiting = new Set<string>()
    for (const id of openRuns('')) await attempt(id, () => this.advance(id, waiting))

    // 앞 실행이 끝나면 같은 업무의 다음 실행이 나온다. 준비하지 못한 실행은 이번에 다시 보지 않는다.
    const seen = new Set<string>()
    for (;;) {
      const next = this.nextRuns().filter((run) => !seen.has(run.id))
      if (next.length === 0) {
        if (waiting.size === 0) return errors
        const ids = openRuns('w.priority DESC,').filter((id) => waiting.has(id))
        waiting.clear()
        for (const id of ids) await attempt(id, () => this.advance(id))
        continue
      }
      for (const run of next) {
        seen.add(run.id)
        await attempt(run.id, async () => {
          await this.orNeedsCheck(run.id, async () => {
            await this.prepare(run, this.definition(run.work_id, run.version))
          })
          await this.advance(run.id, waiting)
        })
      }
    }
  }

  /** 진행 중인 실행도 복사 중인 대기 실행도 없는 활성 업무마다 가장 먼저 만든 대기 실행 */
  private nextRuns(): RunRow[] {
    const queued = this.deps.ctx.db
      .prepare(
        `${RUN_SQL} WHERE r.status = 'queued' AND w.status = 'active' AND NOT EXISTS (
           SELECT 1 FROM runs o WHERE o.work_id = r.work_id AND o.status <> 'queued' AND o.status NOT IN ${ENDED_SQL})
         ORDER BY r.created_at, r.rowid`,
      )
      .all() as RunRow[]
    const works = new Set(queued.filter((run) => this.copies.has(run.id)).map((run) => run.work_id))
    return queued.filter((run) => !works.has(run.work_id) && works.add(run.work_id))
  }

  private advance(runId: string, waiting?: Set<string>): Promise<void> {
    return this.orNeedsCheck(runId, () => this.proceed(runId, waiting))
  }

  /** 이 버전이 다룰 수 없는 정의나 단계를 만나면 실행을 needs_check로 둔다(16.4). 다른 오류는 그대로 던진다. */
  private async orNeedsCheck(runId: string, work: () => Promise<void>): Promise<void> {
    const { ctx } = this.deps
    try {
      await work()
    } catch (error) {
      const reason = unreadable(error)
      if (reason === undefined) throw error
      writeTx(ctx, () => {
        const run = this.run(runId)
        // 기다리는 사이에 취소됐을 수 있다.
        if (run.status === 'needs_check' || isEnded(run.status)) return
        // 시작하지 않은 단계는 pending으로 둔다. resumeRun 뒤에 처음부터 한다.
        needsCheck(ctx, { run, row: latestSteps(ctx, runId).find(inProgress) }, reason)
      })
    }
  }

  /** 기다려야 할 때까지 한 단계씩 진행한다. 매번 DB를 다시 읽는다. waiting을 넘기면 세션을 쓰는 단계는 시작하지 않고 거기에 넣는다. */
  private async proceed(runId: string, waiting?: Set<string>): Promise<void> {
    const { ctx } = this.deps
    while (!this.stopped) {
      const run = this.run(runId)
      if (run.status === 'queued' || run.status === 'needs_check' || isEnded(run.status)) return
      const rows = latestSteps(ctx, runId)

      const unknown = rows.find((r) => !isKnownStatus('step', r.status))
      if (unknown || !isKnownStatus('run', run.status)) {
        const row = unknown ?? rows.find(inProgress)
        writeTx(ctx, () => needsCheck(ctx, { run, row }, UNKNOWN_STATUS))
        return
      }
      if (syncSession(this.deps, run)) continue
      if (rows.every((r) => r.status === 'succeeded')) {
        writeTx(ctx, () => {
          this.carryNotes(run)
          transition(ctx, 'run', runId, 'succeeded')
        })
        return
      }

      const def = this.definition(run.work_id, run.version)
      const current = rows.find(inProgress)
      if (!current && run.work_status !== 'active') return
      // 준비하기 전에 needs_check가 됐다가 이어 가는 실행
      if (!current && !isPrepared(ctx, runId)) {
        if (!(await this.prepare(run, def))) return
        continue
      }
      const key = current?.stepKey ?? readySteps(def, rows)[0]
      const row = rows.find((r) => r.stepKey === key)
      const step = def.steps.find((s) => s.id === key)
      if (!row || !step) throw new Error(`진행할 단계를 찾을 수 없습니다: 실행 ${runId}`)

      const handler = HANDLERS[step.kind]
      if (!handler) throw new UnsupportedStep(step.kind, step.id)
      if (!current && handler.usesSession && waiting) {
        waiting.add(runId)
        return
      }
      const task = { run, def, step, row, dir: runDir(this.deps, run) }
      this.doing = { runId, doing: step.kind }
      const changed = current ? await handler.resume(this.deps, task) : await handler.start(this.deps, task)
      if (!changed) return
    }
  }

  private readonly task = (runId: string, row: StepRow): Task => {
    const run = this.run(runId)
    const def = this.definition(run.work_id, run.version)
    return { run, def, step: def.steps.find((s) => s.id === row.stepKey)!, row, dir: runDir(this.deps, run) }
  }

  private run(runId: string): RunRow {
    const row = this.deps.ctx.db.prepare(`${RUN_SQL} WHERE r.id = ?`).get(runId) as RunRow | undefined
    if (!row) throw new NotFound(`실행이 없습니다: ${runId}`)
    return row
  }

  /** 실행이 시작할 때의 정의 */
  private definition(workId: string, version: number): WorkDefinition {
    const text = this.deps.ctx.db
      .prepare('SELECT definition FROM work_versions WHERE work_id = ? AND version = ?')
      .pluck()
      .get(workId, version) as string
    const parsed = parseDefinition(text)
    if (!parsed.ok) throw new InvalidDefinition(parsed.problems)
    return parsed.value
  }
}
