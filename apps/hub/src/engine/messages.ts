// 세션과 주고받는 메시지의 조회, 보내기, 수신 확인(9.3). 지시를 언제 보낼지는 steps/agent.ts가, 이어서 진행은 turns.ts가 정한다.
import { randomUUID } from 'node:crypto'
import type { MessageKind, OutboundMessage } from '@hub/protocol'
import { appendEvent } from '../db/events.ts'
import { type Ctx, writeTx } from '../db/lease.ts'
import { NotFound, Refused } from '../errors.ts'
import type { ToolResult } from './engine.ts'
import { deliveredInstruction, INSTRUCTION_SQL, type MessageRow } from './queue.ts'
import { type Deps, unreadable } from './steps/handler.ts'
import { ENDED_SQL, ForbiddenTransition, isEnded, transition } from './transition.ts'

const OK: ToolResult = { ok: true }
export const NO_SESSION = '세션이 연결되어 있지 않습니다'
export const MALFORMED = '요청의 형식이 맞지 않습니다'

/** 단계를 시키는 메시지. 보고가 와야 끝난다. */
const isInstruction = (kind: string): boolean => kind === 'instruction' || kind === 'continue'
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

/** 지시를 받은 세션이 아닌 다른 세션이 열려 있다. 새 세션은 앞의 내용을 모를 수 있다. */
export function reopened({ transport }: Deps, message: MessageRow): boolean {
  return message.state === 'acked' && toOther(transport, message)
}

/** 지금 열린 세션이 아닌 세션에 보낸 메시지인가 */
function toOther(transport: Deps['transport'], message: MessageRow): boolean {
  const key = transport.sessionKey(message.work_id)
  return key !== undefined && key !== message.session_key
}

/** 지시나 이어서 진행이 먼저 가야 하는 메시지인가. 세션이 지시보다 답이나 메모를 먼저 받으면 무슨 일인지 모른다. */
function mustFollow(deps: Deps, { kind, run_id: runId, step_id: stepId }: MessageRow): boolean {
  if (kind === 'cancel') return false
  if (kind === 'note' && runId !== null && stepId === null) {
    // 실행에 붙은 메모는 세션이 그 실행의 지시를 받은 뒤에 보낸다.
    const last = deps.ctx.db
      .prepare(`SELECT * FROM messages WHERE run_id = ? AND ${INSTRUCTION_SQL} ORDER BY rowid DESC LIMIT 1`)
      .get(runId) as MessageRow | undefined
    if (last === undefined || last.state === 'queued') return true
    // 확인되지 않은 지시는 자동으로 다시 보내지 않으므로, 사용자가 다시 보내거나 앞 세션의 ack가 올 때까지 메모도 기다린다.
    return ['sent', 'unconfirmed', 'acked'].includes(last.state) && toOther(deps.transport, last)
  }
  if (stepId === null) return false
  const current = currentInstruction(deps.ctx, stepId)
  return current !== undefined && (reopened(deps, current) || (current.kind === 'continue' && current.state === 'queued'))
}

/** 보고하거나 질문한 세션이 받은 지시로 일하는지 확인하고 지금 지시를 돌려준다. 아니면 던진다. */
export function requireInstructed({ ctx, transport }: Deps, workId: string, stepId: string): MessageRow {
  const current = currentInstruction(ctx, stepId)
  const delivered = deliveredInstruction(ctx, stepId)
  if (!current || !delivered) throw new Refused(`아직 보내지 않은 지시입니다: ${stepId}`)
  const key = transport.sessionKey(workId)
  // ack가 없으면 어느 세션이 받았는지 모르므로 받는다.
  const acked = delivered.state !== 'sent' && delivered.state !== 'unconfirmed'
  if (acked && key !== undefined && delivered.session_key !== null && delivered.session_key !== key) {
    const status = runStatus(ctx, current.run_id)
    const first = status === 'needs_check' || status === 'waiting_limit' ? '실행이 멈춰 있어 사용자가 먼저 이어서 진행을 골라야 합니다. 그 뒤에 ' : ''
    throw new Refused(`새로 열린 세션은 아직 이 단계의 지시를 받지 않았습니다: ${stepId}. ${first}채널로 오는 지시를 기다리세요`)
  }
  return current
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
    if (!connected(deps, message.work_id) || !mayReceive.get(message.id) || mustFollow(deps, message)) continue
    writeTx(ctx, () => markSent(deps, message))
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

/** 어느 세션에 보내는지 함께 적는다. writeTx 안에서만 부른다. */
export function markSent({ ctx, transport }: Deps, { id, work_id: workId }: Pick<MessageRow, 'id' | 'work_id'>, why?: { reason: string }): void {
  transition(ctx, 'message', id, 'sent', why)
  ctx.db.prepare('UPDATE messages SET session_key = ? WHERE id = ?').run(transport.sessionKey(workId) ?? null, id)
}

/**
 * ack 없이 온 보고와 질문도 지시를 받았다는 뜻이다. writeTx 안에서만 부른다.
 * 받은 세션은 보낼 때 적은 그대로 둔다. bridge가 붙잡아 둔 ack는 /clear로 세션이 바뀐 뒤에 올 수 있다.
 */
export function markAcked({ ctx, transport }: Deps, { id, work_id: workId }: Pick<MessageRow, 'id' | 'work_id'>): void {
  transition(ctx, 'message', id, 'acked')
  ctx.db.prepare('UPDATE messages SET session_key = COALESCE(session_key, ?) WHERE id = ?').run(transport.sessionKey(workId) ?? null, id)
}

/** 세션의 보고 없이 끝낸 단계의 지시를 끝낸다. 남겨 두면 그 뒤의 메모가 오지 않을 이어서 진행을 기다린다. writeTx 안에서만 부른다. */
export function closeInstruction(ctx: Ctx, stepId: string, why: { reason: string }): void {
  const current = currentInstruction(ctx, stepId)
  if (current?.state === 'acked') transition(ctx, 'message', current.id, 'done', why)
  else if (current && ['queued', 'sent', 'unconfirmed'].includes(current.state)) transition(ctx, 'message', current.id, 'cancelled', why)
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
    if (SIDE_KINDS.includes(message.kind) || message.kind === 'probe') transition(ctx, 'message', messageId, 'done')
  })
}

/**
 * 세션의 답을 저장한다. bridge는 60초 안에 답을 못 받으면 새 요청 id로 다시 부를 수 있어 내용으로 같은 답인지 본다.
 * 답은 보여 주기만 한다. 수신 확인이나 승인으로 세지 않는다.
 */
export function storeReply(ctx: Ctx, workId: string, { messageId, text }: { messageId: string; text: string }): ToolResult {
  return answer(ctx, () => {
    if (text.trim() === '') throw new Refused('답(text)이 비어 있습니다')
    const message = findMessage(ctx, messageId)
    if (!message || message.work_id !== workId) throw new Refused(`이 업무에 없는 메시지입니다: ${messageId}`)
    if (message.sent_at === null) throw new Refused(`아직 보내지 않은 메시지입니다: ${messageId}`)
    if (ctx.db.prepare("SELECT 1 FROM messages WHERE reply_to = ? AND kind = 'reply' AND body = ?").get(messageId, text)) return
    const id = randomUUID()
    const now = ctx.clock.now()
    ctx.db
      .prepare(
        `INSERT INTO messages (id, work_id, run_id, step_id, kind, direction, body, state, reply_to, created_at)
         VALUES (?, ?, ?, ?, 'reply', 'in', ?, 'done', ?, ?)`,
      )
      .run(id, workId, message.run_id, message.step_id, text, messageId, now)
    // 답의 내용은 지울 수 없는 이벤트에 넣지 않는다.
    appendEvent(ctx.db, { type: 'messages.replied', workId, runId: message.run_id ?? undefined, payload: { id, messageId } }, now)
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
    if (mustFollow(deps, found)) throw cannot('새로 열린 세션이 지시를 받은 뒤에 보낼 수 있음')
    markSent(deps, found, { reason: '사용자가 다시 보냄' })
    return found
  })
  // 전송 실패의 기록까지 실패했으면(lease를 잃음 등) 다음 tick이 알린다.
  sendMessage(deps, message).catch(() => {})
}
