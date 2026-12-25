import Database from 'better-sqlite3'

export type Db = import('better-sqlite3').Database

export function openDb(file: string): Db {
  const db = new Database(file)
  // 아래 재시도가 전체 대기 시간을 정하도록 처음에는 기다리지 않는다.
  db.pragma('busy_timeout = 0')
  enableWal(db)
  // better-sqlite3의 WAL 기본값(NORMAL)은 전원이 꺼지면 마지막 커밋이 사라질 수 있다.
  // 외부 반영을 두 번 하지 않으려면 커밋한 기록이 남아야 한다.
  db.pragma('synchronous = FULL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  return db
}

/** 두 프로세스가 새 파일을 동시에 열면 busy handler 없이 바로 SQLITE_BUSY가 난다. */
function enableWal(db: Db): void {
  const deadline = performance.now() + 5000
  const sleeper = new Int32Array(new SharedArrayBuffer(4))
  for (;;) {
    try {
      db.pragma('journal_mode = WAL')
      return
    } catch (error) {
      const busy = (error as { code?: string }).code?.startsWith('SQLITE_BUSY')
      if (!busy || performance.now() >= deadline) {
        db.close()
        throw error
      }
      Atomics.wait(sleeper, 0, 0, 10)
    }
  }
}
