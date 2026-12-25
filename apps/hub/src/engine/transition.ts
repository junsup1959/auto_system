import type { ApprovalState, MessageState, RunStatus, StepStatus, WorkStatus } from '@hub/protocol'
import { appendEvent } from '../db/events.ts'
import { type Ctx, inWriteTx } from '../db/lease.ts'

export class ForbiddenTransition extends Error {
  constructor(kind: string, id: string, from: string, to: string) {
    super(`허용하지 않는 상태 전이입니다: ${kind} ${id} ${from} -> ${to}`)
    this.name = 'ForbiddenTransition'
  }
}

interface Statuses {
  run: RunStatus
  step: StepStatus
  work: WorkStatus
  message: MessageState
  approval: ApprovalState
}
type Kind = keyof Statuses

// @hub/protocol에 상태를 더하면 여기에 행이 없어 타입 검사가 실패한다.
const TABLE: { [K in Kind]: Record<Statuses[K], readonly Statuses[K][]> } = {
  run: {
    queued: ['running', 'cancelled'],
    running: [
      'waiting_approval', 'waiting_input', 'waiting_session', 'waiting_work', 'waiting_limit',
      'needs_check', 'succeeded', 'failed', 'cancelled',
    ],
    waiting_approval: ['running', 'needs_check', 'cancelled'],
    waiting_input: ['running', 'cancelled'],
    waiting_session: ['running', 'cancelled'],
    waiting_work: ['running', 'cancelled'],
    waiting_limit: ['running', 'cancelled'],
    needs_check: ['running', 'failed', 'cancelled'],
    succeeded: [],
    failed: [],
    cancelled: [],
  },
  step: {
    pending: ['running', 'cancelled'],
    running: ['waiting', 'succeeded', 'failed', 'needs_check', 'cancelled'],
    waiting: ['running', 'succeeded', 'failed', 'needs_check', 'cancelled'],
    needs_check: ['running', 'succeeded', 'failed', 'cancelled'],
    succeeded: [],
    failed: [],
    cancelled: [],
  },
  work: {
    draft: ['active', 'trashed'],
    active: ['paused', 'archived'],
    paused: ['active', 'archived'],
    archived: ['active', 'trashed'],
    // 지우기 전 상태로만 복원한다(아래에서 trashed_from을 확인한다).
    trashed: ['draft', 'archived'],
  },
  message: {
    queued: ['sent', 'cancelled'],
    sent: ['acked', 'unconfirmed', 'cancelled'],
    unconfirmed: ['sent', 'acked', 'cancelled'],
    acked: ['done', 'cancelled'],
    done: [],
    cancelled: [],
  },
  approval: {
    pending: ['approved', 'changes_requested', 'rejected', 'invalidated'],
    approved: [],
    changes_requested: [],
    rejected: [],
    invalidated: [],
  },
}

const SELECT: Record<Kind, string> = {
  run: 'SELECT status, work_id, id AS run_id FROM runs WHERE id = ?',
  step: 'SELECT s.status, r.work_id, s.run_id FROM steps s JOIN runs r ON r.id = s.run_id WHERE s.id = ?',
  work: 'SELECT status, id AS work_id, NULL AS run_id, trashed_from FROM works WHERE id = ?',
  message: 'SELECT state AS status, work_id, run_id FROM messages WHERE id = ?',
  approval: 'SELECT state AS status, work_id, run_id FROM approvals WHERE id = ?',
}

interface Row {
  status: string
  work_id: string
  run_id: string | null
  trashed_from?: string | null
}

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])

function isAllowed(kind: Kind, row: Row, to: string): boolean {
  const table: Record<string, readonly string[]> = TABLE[kind]
  // 새 버전이 쓴 모르는 상태(16.4). 실행과 단계만 사용자 확인으로 넘긴다.
  if (!Object.hasOwn(table, row.status)) return (kind === 'run' || kind === 'step') && to === 'needs_check'
  if (kind === 'work' && row.status === 'trashed' && to !== row.trashed_from) return false
  return table[row.status]!.includes(to)
}

/** 이 버전이 아는 상태인가. 새 버전이 쓴 값이면 false다(16.4). */
export function isKnownStatus(kind: Kind, status: string): boolean {
  return Object.hasOwn(TABLE[kind], status)
}

/** 상태를 바꾸는 유일한 통로. writeTx 안에서만 부른다. 실행이 실패나 취소로 끝나면 끝나지 않은 메시지를 취소한다. 기다리던 승인은 그때와 needs_check가 될 때 무효로 한다. */
export function transition(
  ctx: Ctx,
  kind: Kind,
  id: string,
  to: string,
  why: { reason?: string; data?: unknown } = {},
): void {
  const { db, clock } = ctx
  if (!inWriteTx(db)) throw new Error('transition은 writeTx 안에서만 부를 수 있습니다')

  // 안쪽 트랜잭션(savepoint): 호출한 쪽이 오류를 잡아도 이벤트 없는 상태 변경이 남지 않는다.
  db.transaction(() => {
    const row = db.prepare(SELECT[kind]).get(id) as Row | undefined
    if (!row) throw new Error(`대상이 없습니다: ${kind} ${id}`)
    const from = row.status
    if (!isAllowed(kind, row, to)) throw new ForbiddenTransition(kind, id, from, to)

    const now = clock.now()
    if (kind === 'run' || kind === 'step') {
      const table = kind === 'run' ? 'runs' : 'steps'
      db.prepare(`UPDATE ${table} SET status = ? WHERE id = ?`).run(to, id)
      if (to === 'running') db.prepare(`UPDATE ${table} SET started_at = COALESCE(started_at, ?) WHERE id = ?`).run(now, id)
      if (TERMINAL.has(to)) db.prepare(`UPDATE ${table} SET ended_at = ? WHERE id = ?`).run(now, id)
    } else if (kind === 'work') {
      db.prepare('UPDATE works SET status = ? WHERE id = ?').run(to, id)
      if (to === 'trashed') db.prepare('UPDATE works SET trashed_at = ?, trashed_from = ? WHERE id = ?').run(now, from, id)
      if (from === 'trashed') db.prepare('UPDATE works SET trashed_at = NULL, trashed_from = NULL WHERE id = ?').run(id)
    } else if (kind === 'approval') {
      db.prepare('UPDATE approvals SET state = ? WHERE id = ?').run(to, id)
    } else {
      db.prepare('UPDATE messages SET state = ? WHERE id = ?').run(to, id)
      if (to === 'sent') db.prepare('UPDATE messages SET sent_at = ? WHERE id = ?').run(now, id)
    }

    appendEvent(
      db,
      {
        type: `${kind}.status`,
        workId: row.work_id,
        runId: row.run_id ?? undefined,
        payload: { id, from, to, reason: why.reason, data: why.data },
      },
      now,
    )

    if (kind !== 'run') return
    const ended = `실행이 끝났습니다 (${to})`
    if (to === 'failed' || to === 'cancelled') {
      const open = db
        .prepare(`SELECT id FROM messages WHERE run_id = ? AND state IN ('queued', 'sent', 'unconfirmed', 'acked') ORDER BY rowid`)
        .pluck()
        .all(id) as string[]
      for (const message of open) transition(ctx, 'message', message, 'cancelled', { reason: ended })
    }
    // 상태를 알 수 없는 동안에는 승인할 수 없다.
    if (to === 'failed' || to === 'cancelled' || to === 'needs_check') {
      const reason = to === 'needs_check' ? '실행을 확인해야 합니다' : ended
      const pending = db.prepare(`SELECT id FROM approvals WHERE run_id = ? AND state = 'pending' ORDER BY rowid`).pluck().all(id)
      for (const approval of pending as string[]) transition(ctx, 'approval', approval, 'invalidated', { reason })
    }
  })()
}
