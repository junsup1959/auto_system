// 메시지를 넣고 지시를 보냈는지 보는 것만 둔다. transition.ts도 쓰므로 여기서 transition.ts나 messages.ts를 가져오지 않는다.
import { randomUUID } from 'node:crypto'
import type { MessageKind, MessageState } from '@hub/protocol'
import { type Ctx, inWriteTx } from '../db/lease.ts'

export interface MessageRow {
  id: string
  work_id: string
  run_id: string | null
  step_id: string | null
  kind: MessageKind
  body: string
  state: MessageState
  sent_at: number | null
  /** 보낼 때 열려 있던 세션. ack도 이 세션의 것으로 본다. */
  session_key: string | null
  nudged_at: number | null
}

/** 단계를 시키는 메시지만 고르는 조건. 보낸 것만 본다. */
export const INSTRUCTION_SQL = `direction = 'out' AND kind IN ('instruction', 'continue')`

/**
 * 이 단계에서 마지막으로 보낸 지시. 없으면 세션에 이 단계를 시킨 적이 없다.
 * 이어서 진행이 아직 나가지 않았으면 앞의 지시다. 세션은 그것으로 일하고 있을 수 있다.
 */
export function deliveredInstruction({ db }: Ctx, stepId: string): MessageRow | undefined {
  return db
    .prepare(`SELECT * FROM messages WHERE step_id = ? AND ${INSTRUCTION_SQL} AND sent_at IS NOT NULL ORDER BY rowid DESC LIMIT 1`)
    .get(stepId) as MessageRow | undefined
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
