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
