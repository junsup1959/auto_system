import Database from 'better-sqlite3'

export type Db = import('better-sqlite3').Database

export function openDb(file: string): Db {
  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  // better-sqlite3의 WAL 기본값(NORMAL)은 전원이 꺼지면 마지막 커밋이 사라질 수 있다.
  // 외부 반영을 두 번 하지 않으려면 커밋한 기록이 남아야 한다.
  db.pragma('synchronous = FULL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  return db
}
