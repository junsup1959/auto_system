// 세션의 턴이 끝나거나 멈추거나 새로 열렸을 때 하던 단계를 잇는 방법과, 단계 도중의 질문과 답(9.3, 9.4)
import { randomUUID } from 'node:crypto'
import type { DecideResult } from '../approvals/approvals.ts'
import { appendEvent } from '../db/events.ts'
import { type Ctx, writeTx } from '../db/lease.ts'
import { NotFound, Refused } from '../errors.ts'
import type { ToolResult } from './engine.ts'
import type { StepRow } from './graph.ts'
import {
  answer, connected, currentInstruction, endedReason, MALFORMED, markAcked, reopened, requireInstructed, runStatus,
} from './messages.ts'
import { deliveredInstruction, type MessageRow, queueMessage } from './queue.ts'
import { type Deps, latestSteps, needsCheck, RUN_SQL, type RunRow } from './steps/handler.ts'
import { isKnownStatus, transition } from './transition.ts'

/** 이만큼 hook이 없으면 채널로 한 번 묻는다. (자체 결정) */
const QUIET_MS = 30 * 60_000
/** 질문과 선택지를 합친 글자 수, 그리고 답의 글자 수의 한도 (자체 결정) */
const MAX_QUESTION = 10_000
/** Claude Code가 알린 오류의 종류(server_error 등). 다른 글은 지울 수 없는 이벤트에 넣지 않는다. */
const ERROR_KIND = /^\w{1,50}$/

export const ANSWER_FIRST = '이 단계에서 앞서 한 질문이 이미 등록되어 답을 기다리는 중입니다. 같은 질문을 다시 하지 마세요. 답은 채널로 메시지가 옵니다. 답을 받은 뒤에 이어서 하세요'

interface Question {
  question: string
  options: string[]
}

const howToReport = (runId: string, stepId: string): string =>
  `아직 하는 중이면 이어서 한다. 끝났으면 run_id ${runId}, step_id ${stepId}로 \`complete_step\`을, 할 수 없으면 \`fail_step\`을, 사용자가 정해야 하면 \`request_decision\`을 부른다.`

/** 세션이 말한 단계. 다른 업무의 것이면 거절한다. */
export function ownStep({ db }: Ctx, workId: string, runId: string, stepId: string): { status: string; result: string | null } {
  const step = db
    .prepare(
      `SELECT s.status, s.result FROM steps s JOIN runs r ON r.id = s.run_id
       WHERE s.id = ? AND s.run_id = ? AND r.work_id = ? AND s.kind = 'agent'`,
    )
    .get(stepId, runId, workId) as { status: string; result: string | null } | undefined
  if (!step) throw new Refused(`이 업무에 없는 단계입니다: ${stepId}`)
  return step
}

// 이어서 진행

/** 이 단계의 질문과 답. 확인으로 넘어가면서 무효가 된 질문은 답이 없다. */
function answered({ db }: Ctx, stepId: string): string {
  const rows = db
    .prepare(`SELECT payload, state, reason FROM approvals WHERE step_id = ? AND kind = 'decision' AND state <> 'pending' ORDER BY rowid`)
    .all(stepId) as { payload: string; state: string; reason: string | null }[]
  return rows
    .map(({ payload, state, reason }) => {
      const { question } = JSON.parse(payload) as Question
      return `질문: ${question}\n답: ${state === 'approved' ? reason : '(답을 받지 못했다. 아직 필요하면 다시 묻는다)'}`
    })
    .join('\n\n')
}

/** 이어서 진행의 본문에 답이 있으므로 따로 보내지 않는다. */
function cancelAnswers(ctx: Ctx, stepId: string): void {
  const queued = ctx.db
    .prepare(`SELECT id FROM messages WHERE step_id = ? AND direction = 'out' AND kind = 'answer' AND state = 'queued' ORDER BY rowid`)
    .pluck()
    .all(stepId) as string[]
  for (const id of queued) transition(ctx, 'message', id, 'cancelled', { reason: '이어서 진행에 넣습니다' })
}

/**
 * 지금 지시를 "이어서 진행"으로 바꾼다. 취소와 넣기를 한 트랜잭션에서 해야 하므로 writeTx 안에서만 부른다.
 * 본문은 보낼 때 쓴다. 자리를 기다리는 동안 질문과 답이 더 생길 수 있다.
 */
export function queueContinue(ctx: Ctx, run: Pick<RunRow, 'id' | 'work_id'>, stepId: string, reason: string): void {
  const current = currentInstruction(ctx, stepId)
  if (!current) throw new Error(`이어서 진행할 지시가 없습니다: ${stepId}`)
  // done이면 취소할 것이 없다.
  if (current.state !== 'done') transition(ctx, 'message', current.id, 'cancelled', { reason })
  cancelAnswers(ctx, stepId)
  queueMessage(ctx, { workId: run.work_id, runId: run.id, stepId, kind: 'continue', body: '' })
}

/** 이어서 진행의 본문을 지금까지의 질문과 답으로 쓰고 돌려준다. sent로 바꾸는 트랜잭션에서 부른다. 다시 보낼 때는 저장한 글을 쓴다. */
export function writeContinue(ctx: Ctx, messageId: string, stepId: string): string {
  // 이어서 진행을 또 이어 가도 원래 지시는 한 번만 들어간다.
  const original = ctx.db
    .prepare(`SELECT body FROM messages WHERE step_id = ? AND direction = 'out' AND kind = 'instruction' ORDER BY rowid LIMIT 1`)
    .pluck()
    .get(stepId) as string | undefined
  if (original === undefined) throw new Error(`원래 지시가 없습니다: ${stepId}`)
  cancelAnswers(ctx, stepId)
  const answers = answered(ctx, stepId)
  const body = [
    '# 이어서 진행',
    '하던 단계를 이어서 한다. 이미 일부를 했을 수 있으니 실행 폴더를 먼저 확인한다. 끝난 일은 되풀이하지 않는다.',
    ...(answers ? [`## 이 단계의 질문과 답\n${answers}`] : []),
    `## 원래 지시\n${original}`,
  ].join('\n\n')
  ctx.db.prepare('UPDATE messages SET body = ? WHERE id = ?').run(body, messageId)
  return body
}

/** 사용자가 멈춘 실행을 이어 갈 때 agent 단계에 할 일. writeTx 안에서만 부른다. */
export function resumeInstruction(ctx: Ctx, run: Pick<RunRow, 'id' | 'work_id'>, stepId: string, reason: string): void {
  const current = currentInstruction(ctx, stepId)
  if (!current) throw new Refused(`지시를 만든 기록이 없어 이어 갈 수 없습니다: ${stepId}`)
  // 모르는 상태면 다음 tick이 다시 확인으로 넘긴다.
  if (!isKnownStatus('message', current.state)) return
  // 보낸 적이 없는 지시는 그대로 보내면 된다.
  if (current.state === 'queued' && !deliveredInstruction(ctx, stepId)) return
  queueContinue(ctx, run, stepId, reason)
}

// 턴의 끝과 조용한 세션

/** 지금 이 세션이 하고 있어야 하는 단계. 시킨 일이 없거나, 멈췄거나, 새 세션이 아직 이어받지 않았으면 없다. */
function working(deps: Deps, workId: string): { run: RunRow; row: StepRow; message: MessageRow } | undefined {
  const { ctx } = deps
  const run = ctx.db.prepare(`${RUN_SQL} WHERE r.work_id = ? AND r.status IN ('running', 'waiting_session')`).get(workId) as RunRow | undefined
  const row = run && latestSteps(ctx, run.id).find((r) => r.status === 'running')
  const message = row && currentInstruction(ctx, row.id)
  if (!message || reopened(deps, message)) return undefined
  return { run, row, message }
}

/** 보고 없이 턴이 끝났다. 지시마다 한 번만 묻고, 물은 것은 이벤트로 남겨 Hub가 다시 떠도 안다. */
export function turnEnded(deps: Deps, workId: string): { ask?: string } {
  const { ctx } = deps
  return writeTx(ctx, () => {
    const now = working(deps, workId)
    if (now?.message.state !== 'acked') return {}
    const { run, row, message } = now
    // 답이 세션에 닿기 전에 끝난 턴이다. 답을 받으면 새 턴이 열리고, 그 턴의 끝을 본다.
    const coming = ctx.db
      .prepare(`SELECT 1 FROM messages WHERE step_id = ? AND direction = 'out' AND kind = 'answer' AND state IN ('queued', 'sent')`)
      .get(row.id)
    if (coming) return {}
    const asked = ctx.db
      .prepare(`SELECT 1 FROM events WHERE run_id = ? AND type = 'messages.report_asked' AND json_extract(payload, '$.id') = ?`)
      .get(run.id, message.id)
    if (asked) {
      needsCheck(ctx, { run, row }, '세션이 보고하지 않고 턴을 끝냈습니다')
      return {}
    }
    const event = { type: 'messages.report_asked', workId, runId: run.id, payload: { id: message.id, stepId: row.id } }
    appendEvent(ctx.db, event, ctx.clock.now())
    return { ask: `이 단계의 보고가 아직 없다. ${howToReport(run.id, row.id)}` }
  })
}

/** 턴이 API 오류로 끝났다. ack하기 전에 한도에 걸릴 수 있어 보낸 지시면 모두 해당한다. */
export function turnFailed(deps: Deps, workId: string, error: string): void {
  const { ctx } = deps
  writeTx(ctx, () => {
    const now = working(deps, workId)
    if (!now || now.message.state === 'queued') return
    const { run, row } = now
    if (error !== 'rate_limit') {
      return needsCheck(ctx, { run, row }, `세션의 턴이 오류로 끝났습니다: ${ERROR_KIND.test(error) ? error : '알 수 없는 오류'}`)
    }
    const why = { reason: '구독 한도에 걸렸습니다' }
    if (run.status !== 'running') transition(ctx, 'run', run.id, 'running', why)
    transition(ctx, 'run', run.id, 'waiting_limit', why)
  })
}

/** Stop을 놓치면(Hub가 꺼져 있던 때 등) 멈춘 단계가 진행 중으로 보인다. 오래 조용하면 지시마다 한 번 묻는다. */
export function nudgeQuiet(deps: Deps, run: RunRow, message: MessageRow): void {
  const { ctx } = deps
  if (message.state !== 'acked' || message.nudged_at !== null) return
  if (run.status !== 'running' || run.work_status !== 'active' || !connected(deps, run.work_id)) return
  const now = ctx.clock.now()
  const quietSince = (at: number | null) => now - (at ?? 0) >= QUIET_MS
  const seen = ctx.db.prepare('SELECT last_seen_at FROM sessions WHERE work_id = ?').pluck().get(run.work_id) as number | null | undefined
  if (!quietSince(message.sent_at) || !quietSince(seen ?? null)) return
  // 답이나 세션을 기다리던 시간은 세지 않는다.
  const changed = ctx.db.prepare(`SELECT MAX(created_at) FROM events WHERE run_id = ? AND type = 'run.status'`).pluck().get(run.id) as number | null
  if (!quietSince(changed)) return
  writeTx(ctx, () => {
    ctx.db.prepare('UPDATE messages SET nudged_at = ? WHERE id = ?').run(now, message.id)
    const body = `${QUIET_MS / 60_000}분 동안 소식이 없다. ${howToReport(run.id, message.step_id!)}`
    queueMessage(ctx, { workId: run.work_id, runId: run.id, stepId: message.step_id!, kind: 'nudge', body })
  })
}

/** 취소하거나 실패로 확정한 일을 세션이 아직 할 수 있으면 도구를 막는 이유. 취소에 ack가 오면 풀린다. */
export function toolsBlocked({ ctx }: Deps, workId: string): string | undefined {
  const cancel = ctx.db
    .prepare(
      `SELECT id, run_id, state FROM messages WHERE work_id = ? AND direction = 'out' AND kind = 'cancel'
       AND state IN ('queued', 'sent', 'unconfirmed') ORDER BY rowid LIMIT 1`,
    )
    .get(workId) as { id: string; run_id: string | null; state: string } | undefined
  if (!cancel) return undefined
  // 채널에서 사라진 취소도 이 이유를 읽고 ack할 수 있게 id를 알려 준다. 보내기 전의 것은 ack를 받지 않는다.
  const how = cancel.state === 'queued' ? '곧 오는 취소 메시지에' : `message_id ${cancel.id}로`
  return `사용자가 실행 ${cancel.run_id ?? ''}을(를) 끝냈습니다. 그 일을 멈추고 ${how} \`ack\`를 부르세요. 그때까지 다른 도구는 쓸 수 없습니다`
}

// 질문과 답

const filled = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

/** 질문을 승인(decision)으로 등록하고 바로 돌아간다. 답은 answer 메시지로 간다. */
export function askDecision(
  deps: Deps,
  workId: string,
  a: { callId: string; runId: string; stepId: string } & Question,
): ToolResult {
  const { ctx } = deps
  return answer(ctx, () => {
    const { callId, runId, stepId, question, options } = a
    if (!filled(callId) || typeof runId !== 'string' || typeof stepId !== 'string') throw new Refused(MALFORMED)
    if (!filled(question) || !Array.isArray(options) || !options.every(filled)) {
      throw new Refused('질문(question)과 선택지(options)는 빈 글이 아니어야 합니다. 선택지가 없으면 빈 목록을 보내세요')
    }
    if (question.length + options.join('').length > MAX_QUESTION) throw new Refused(`질문과 선택지는 합쳐서 ${MAX_QUESTION}자까지 쓸 수 있습니다`)
    const { status: stepStatus } = ownStep(ctx, workId, runId, stepId)

    const payload = JSON.stringify({ question, options } satisfies Question)
    const same = ctx.db
      .prepare(`SELECT step_id, payload FROM approvals WHERE work_id = ? AND kind = 'decision' AND request_id = ?`)
      .get(workId, callId) as { step_id: string; payload: string } | undefined
    if (same) {
      if (same.step_id !== stepId || same.payload !== payload) throw new Refused(`다른 질문에 이미 쓴 요청 id입니다: ${callId}`)
      return
    }

    const status = runStatus(ctx, runId)
    const over = endedReason(status)
    if (over) throw new Refused(over)
    if (status === 'waiting_input') throw new Refused(ANSWER_FIRST)
    if (stepStatus !== 'running' || (status !== 'running' && status !== 'waiting_session')) {
      throw new Refused(`질문을 받을 수 있는 단계가 아닙니다: ${stepId} (단계 ${stepStatus}, 실행 ${status})`)
    }
    const message = requireInstructed(deps, workId, stepId)
    if (message.state === 'sent' || message.state === 'unconfirmed') markAcked(deps, message)

    if (status === 'waiting_session') transition(ctx, 'run', runId, 'running', { reason: '세션이 질문했습니다' })
    transition(ctx, 'run', runId, 'waiting_input', { reason: '세션이 질문했습니다' })
    const id = randomUUID()
    const now = ctx.clock.now()
    ctx.db
      .prepare(
        `INSERT INTO approvals (id, work_id, run_id, step_id, kind, request_id, payload, state, created_at)
         VALUES (?, ?, ?, ?, 'decision', ?, ?, 'pending', ?)`,
      )
      .run(id, workId, runId, stepId, callId, payload, now)
    // 질문의 내용은 지울 수 없는 이벤트에 넣지 않는다.
    appendEvent(ctx.db, { type: 'approvals.created', workId, runId, payload: { id, stepId, kind: 'decision' } }, now)
  })
}

/** 사용자의 답. 이미 답했거나 무효가 된 질문이면 바꾸지 않고 그 상태를 알린다. */
export function answerDecision({ ctx }: Deps, approvalId: string, text: string, by: { user: string }): DecideResult {
  return writeTx(ctx, (): DecideResult => {
    const found = ctx.db.prepare('SELECT work_id, run_id, step_id, kind, payload, state FROM approvals WHERE id = ?').get(approvalId) as
      | { work_id: string; run_id: string; step_id: string; kind: string; payload: string; state: DecideResult['state'] | 'pending' }
      | undefined
    if (!found) throw new NotFound(`승인이 없습니다: ${approvalId}`)
    if (found.kind !== 'decision') throw new Refused(`질문이 아닌 승인에는 답할 수 없습니다: ${approvalId}`)
    if (found.state !== 'pending') return { applied: false, state: found.state }
    const status = runStatus(ctx, found.run_id)
    if (status !== 'waiting_input') throw new Refused(`답을 기다리는 실행이 아닙니다: ${found.run_id} (${status})`)

    const { question, options } = JSON.parse(found.payload) as Question
    if (!filled(text)) throw new Refused('답을 적어야 합니다')
    if (text.length > MAX_QUESTION) throw new Refused(`답은 ${MAX_QUESTION}자까지 적을 수 있습니다`)
    if (options.length > 0 && !options.includes(text)) throw new Refused('질문의 선택지에 없는 답입니다')

    transition(ctx, 'approval', approvalId, 'approved')
    ctx.db
      .prepare(`UPDATE approvals SET reason = ?, decided_by = ?, decided_via = 'web', decided_at = ? WHERE id = ?`)
      .run(text, by.user, ctx.clock.now(), approvalId)
    const body = `run_id ${found.run_id}, step_id ${found.step_id}에서 물은 것의 답이다. 이 답으로 단계를 이어서 한다.\n\n질문: ${question}\n답: ${text}`
    queueMessage(ctx, { workId: found.work_id, runId: found.run_id, stepId: found.step_id, kind: 'answer', body })
    // 답을 받지 못하고 멈출 수 있으므로 조용할 때 묻는 것을 한 번 더 할 수 있게 한다.
    ctx.db.prepare(`UPDATE messages SET nudged_at = NULL WHERE step_id = ? AND direction = 'out' AND kind = 'instruction'`).run(found.step_id)
    transition(ctx, 'run', found.run_id, 'running', { reason: '사용자가 답했습니다' })
    return { applied: true, state: 'approved' }
  })
}
