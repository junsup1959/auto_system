import type { Db } from './open.ts'

export interface EventInput {
  type: string
  workId?: string
  runId?: string
  payload?: unknown
}

export interface EventRow {
  seq: number
  type: string
  work_id: string | null
  run_id: string | null
  /** JSON 문자열 */
  payload: string | null
  created_at: number
}

export function appendEvent(db: Db, e: EventInput, now: number): number {
  const result = db
    .prepare('INSERT INTO events (type, work_id, run_id, payload, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(
      e.type,
      e.workId ?? null,
      e.runId ?? null,
      e.payload === undefined ? null : JSON.stringify(e.payload),
      now,
    )
  return Number(result.lastInsertRowid)
}

export function eventsAfter(db: Db, seq: number, limit = 1000): EventRow[] {
  return db
    .prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?')
    .all(seq, limit) as EventRow[]
}

/**
 * 밖으로 보낼 이벤트를 한 건씩 읽는다. 다 읽기 전에 그만둬도 된다. 도는 동안 같은 DB에 쓸 수 없다.
 * 영구 삭제한 업무의 내용은 비운다. 반려 사유, 경로, 파일 이름이 들어 있고 이벤트는 지울 수 없다.
 */
export function visibleEventsAfter(db: Db, seq: number, limit: number): IterableIterator<EventRow> {
  return db
    .prepare(
      `SELECT e.seq, e.type, e.work_id, e.run_id, CASE WHEN w.purged_at IS NULL THEN e.payload END AS payload, e.created_at
       FROM events e LEFT JOIN works w ON w.id = e.work_id WHERE e.seq > ? ORDER BY e.seq LIMIT ?`,
    )
    .iterate(seq, limit) as IterableIterator<EventRow>
}

export const lastSeq = (db: Db): number => db.prepare('SELECT COALESCE(MAX(seq), 0) FROM events').pluck().get() as number
