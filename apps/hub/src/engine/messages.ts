// 세션과 주고받는 메시지의 조회, 보내기, 수신 확인(9.3). 지시를 언제 보낼지는 steps/agent.ts가, 이어서 진행은 turns.ts가 정한다.
import { randomUUID } from 'node:crypto'
import type { MessageKind, MessageState, OutboundMessage } from '@hub/protocol'
import { appendEvent } from '../db/events.ts'
import { type Ctx, inWriteTx, writeTx } from '../db/lease.ts'
import { NotFound, Refused } from '../errors.ts'
import type { ToolResult } from './engine.ts'
import { type Deps, unreadable } from './steps/handler.ts'
import { ENDED_SQL, ForbiddenTransition, isEnded, transition } from './transition.ts'

export interface MessageRow {
  id: string
  work_id: string
  run_id: string | null
  step_id: string | null
  kind: MessageKind
  body: string
  state: MessageState
  sent_at: number | null
  /** ack한 세션 */
  session_key: string | null
  nudged_at: number | null
}

const OK: ToolResult = { ok: true }
export const NO_SESSION = '세션이 연결되어 있지 않습니다'
export const MALFORMED = '요청의 형식이 맞지 않습니다'

/** 단계를 시키는 메시지. 보고가 와야 끝난다. */
const isInstruction = (kind: string): boolean => kind === 'instruction' || kind === 'continue'
/** 단계를 시키는 메시지만 고르는 조건. 보낸 것만 본다. */
export const INSTRUCTION_SQL = `direction = 'out' AND kind IN ('instruction', 'continue')`

/** 보고가 뒤따르지 않아 수신 확인으로 끝나는 메시지 */
const SIDE_KINDS: readonly string[] = ['cancel', 'note', 'answer', 'nudge'] satisfies MessageKind[]
const SIDE_SQL = `direction = 'out' AND kind IN (${SIDE_KINDS.map((k) => `'${k}'`).join(', ')})`

export const connected = ({ transport }: Deps, workId: string): boolean => transport.status(workId) === 'connected'

function findMessage({ db }: Ctx, id: string): MessageRow | undefined {
  return db.prepare(`SELECT * FROM messages WHERE id = ? AND direction = 'out'`).get(id) as MessageRow | undefined
}

/** 이 단계의 마지막 지시. 이어서 진행을 보냈으면 그것이다. */
export function currentInstruction({ db }: Ctx, stepId: string): MessageRow | undefined {
  return db
    .prepare(`SELECT * FROM messages WHERE step_id = ? AND ${INSTRUCTION_SQL} ORDER BY rowid DESC LIMIT 1`)
    .get(stepId) as MessageRow | undefined
}

/** 이 단계의 지시를 하나라도 보냈는가. 이어서 진행이 아직 나가지 않았어도 세션은 앞의 지시로 일하고 있을 수 있다. */
export function wasDelivered({ db }: Ctx, stepId: string): boolean {
  return db.prepare(`SELECT 1 FROM messages WHERE step_id = ? AND ${INSTRUCTION_SQL} AND sent_at IS NOT NULL`).get(stepId) !== undefined
}

/** 보낼 메시지를 저장하고 id를 돌려준다. 보내는 것은 tick이 한다. writeTx 안에서만 부른다. */
export function queueMessage(
  { db, clock }: Ctx,
  m: { workId: string; runId?: string; stepId?: string; kind: Exclude<MessageKind, 'reply'>; body: string; requestId?: string },
): string {
  if (!inWriteTx(db)) throw new Error('queueMessage는 writeTx 안에서만 부를 수 있습니다')
  const id = randomUUID()
  db.prepare(
    `INSERT INTO messages (id, work_id, run_id, step_id, kind, direction, body, state, request_id, created_at)
     VALUES (?, ?, ?, ?, ?, 'out', ?, 'queued', ?, ?)`,
  ).run(id, m.workId, m.runId ?? null, m.stepId ?? null, m.kind, m.body, m.requestId ?? null, clock.now())
  return id
}

/** 끝낸 실행의 일을 아직 하고 있을 수 있는 세션에 멈추라고 알린다. ack가 올 때까지 도구도 막힌다. writeTx 안에서만 부른다. */
export function queueCancel(ctx: Ctx, m: { workId: string; runId: string; stepId: string }): void {
  const body = `사용자가 실행을 끝냈다 (run_id: ${m.runId}). 이 실행의 일을 멈추고 더 하지 않는다. 이 메시지에 \`ack\`한 뒤에 다른 도구를 쓸 수 있다.`
  queueMessage(ctx, { ...m, kind: 'cancel', body })
}

/** sent로 저장한 뒤에 부른다. 실패해도 나갔을 수 있으므로 기록만 하고 다시 보내지 않는다. */
export async function sendMessage({ ctx, transport }: Deps, m: MessageRow): Promise<void> {
  const out: OutboundMessage = {
    messageId: m.id, kind: m.kind, runId: m.run_id ?? undefined, stepId: m.step_id ?? undefined, body: m.body,
  }
  try {
    await transport.send(m.work_id, out)
  } catch (error) {
    const event = { type: 'messages.send_failed', workId: m.work_id, runId: m.run_id ?? undefined, payload: { id: m.id, message: String(error) } }
    writeTx(ctx, () => appendEvent(ctx.db, event, ctx.clock.now()))
  }
}

/** 보낸 뒤 기한 안에 ack가 없으면 unconfirmed로 둔다. */
export function expireAck({ ctx, limits }: Deps, m: MessageRow): void {
  if (m.state !== 'sent' || ctx.clock.now() - m.sent_at! < limits.ackTimeoutSec * 1000) return
  writeTx(ctx, () => transition(ctx, 'message', m.id, 'unconfirmed', { reason: `${limits.ackTimeoutSec}초 안에 ack가 없습니다` }))
}

/**
 * 지시가 아닌 메시지를 넣은 순서대로 한 번씩 보내고 ack 기한을 본다. 세션 자리(maxActiveSessions)를 쓰지 않는다.
 * 멈춘 업무와 끝난 실행의 세션도 하던 일을 멈춰야 하므로 취소는 언제나 보낸다. stopped가 true면 다음 것을 보내지 않는다.
 */
export async function deliverQueued(deps: Deps, stopped: () => boolean = () => false): Promise<void> {
  const { ctx } = deps
  const inState = ctx.db.prepare(`SELECT * FROM messages WHERE state = ? AND ${SIDE_SQL} ORDER BY rowid`)
  for (const message of inState.all('sent') as MessageRow[]) expireAck(deps, message)

  const mayReceive = ctx.db.prepare(
    `SELECT 1 FROM messages m JOIN works w ON w.id = m.work_id LEFT JOIN runs r ON r.id = m.run_id
     WHERE m.id = ? AND m.state = 'queued'
       AND (m.kind = 'cancel' OR (w.status = 'active' AND (r.id IS NULL OR r.status NOT IN ${ENDED_SQL})))`,
  )
  for (const message of inState.all('queued') as MessageRow[]) {
    if (stopped()) return
    // 앞의 메시지를 보내는 사이에 세션이 끊기거나 상태가 바뀌었을 수 있어 하나마다 다시 본다.
    if (!connected(deps, message.work_id) || !mayReceive.get(message.id)) continue
    writeTx(ctx, () => transition(ctx, 'message', message.id, 'sent'))
    await sendMessage(deps, message)
  }
}

export const endedReason = (status: string | undefined): string | undefined =>
  status !== undefined && isEnded(status) ? `이미 끝난 실행입니다 (${status})` : undefined

export const runStatus = ({ db }: Ctx, runId: string | null): string | undefined =>
  db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(runId) as string | undefined

/** 잘못된 요청은 던지지 않고 이유를 돌려준다. lease를 잃은 것과 DB 오류는 던진다. */
export function answer(ctx: Ctx, work: () => void): ToolResult {
  try {
    writeTx(ctx, work)
    return OK
  } catch (error) {
    // 허용하지 않는 전이는 위에서 상태를 확인했으므로 버그다. 세션의 잘못으로 답하지 않고 던진다.
    // 파일 오류(StoreError)도 Refused다. 세션이 고치고 다시 보고할 수 있다.
    if (error instanceof Refused && !(error instanceof ForbiddenTransition)) return { ok: false, error: error.message }
    const reason = unreadable(error)
    if (reason !== undefined) return { ok: false, error: reason }
    throw error
  }
}

/** 받은 세션을 함께 적는다. ack 없이 온 보고와 질문도 지시를 받았다는 뜻이다. writeTx 안에서만 부른다. */
export function markAcked({ ctx, transport }: Deps, { id, work_id: workId }: Pick<MessageRow, 'id' | 'work_id'>): void {
  transition(ctx, 'message', id, 'acked')
  ctx.db.prepare('UPDATE messages SET session_key = ? WHERE id = ?').run(transport.sessionKey(workId) ?? null, id)
}

export function ackMessage(deps: Deps, workId: string, messageId: string): ToolResult {
  const { ctx } = deps
  return answer(ctx, () => {
    if (typeof workId !== 'string' || typeof messageId !== 'string') throw new Refused(MALFORMED)
    const message = findMessage(ctx, messageId)
    if (!message || message.work_id !== workId) throw new Refused(`이 업무에 없는 메시지입니다: ${messageId}`)
    if (message.state === 'acked' || message.state === 'done') return
    if (message.state === 'cancelled') throw new Refused(endedReason(runStatus(ctx, message.run_id)) ?? `취소한 메시지입니다: ${messageId}`)
    if (message.state !== 'sent' && message.state !== 'unconfirmed') {
      throw new Refused(`수신 확인을 받을 수 없는 메시지입니다: ${messageId} (${message.state})`)
    }
    markAcked(deps, message)
    if (SIDE_KINDS.includes(message.kind)) transition(ctx, 'message', messageId, 'done')
  })
}

/** 사용자가 고른 재전송. 같은 id와 본문을 보낸다. */
export function resendMessage(deps: Deps, messageId: string): void {
  const { ctx } = deps
  if (typeof messageId !== 'string') throw new Refused(MALFORMED)
  const message = writeTx(ctx, () => {
    const cannot = (why: string) => new Refused(`다시 보낼 수 없습니다: ${messageId} (${why})`)
    const found = findMessage(ctx, messageId)
    if (!found) throw new NotFound(`다시 보낼 수 없습니다: ${messageId} (없는 메시지)`)
    const run = runStatus(ctx, found.run_id)
    const over = endedReason(run)
    // 취소는 끝난 실행과 멈춘 업무의 세션에도 보낸다.
    const always = found.kind === 'cancel'
    if (over && !always) throw cannot(over)
    if (found.state !== 'unconfirmed') throw cannot(`메시지 상태 ${found.state}`)
    if (isInstruction(found.kind)) {
      if (currentInstruction(ctx, found.step_id!)?.id !== found.id) throw cannot('새 지시로 바뀐 메시지')
      const step = ctx.db.prepare('SELECT status FROM steps WHERE id = ?').pluck().get(found.step_id) as string
      if (step !== 'running') throw cannot(`단계 상태 ${step}`)
      if (run !== 'running' && run !== 'waiting_session') throw cannot(`실행 상태 ${run}`)
    }
    const work = ctx.db.prepare('SELECT status FROM works WHERE id = ?').pluck().get(found.work_id)
    if (work !== 'active' && !always) throw cannot('활성 업무가 아님')
    if (!connected(deps, found.work_id)) throw cannot(NO_SESSION)
    transition(ctx, 'message', messageId, 'sent', { reason: '사용자가 다시 보냄' })
    return found
  })
  // 전송 실패의 기록까지 실패했으면(lease를 잃음 등) 다음 tick이 알린다.
  sendMessage(deps, message).catch(() => {})
}
