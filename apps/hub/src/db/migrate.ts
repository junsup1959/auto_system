import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Db } from './open.ts'

const DEFAULT_DIR = fileURLToPath(new URL('./migrations', import.meta.url))

/** 새로 적용한 파일 이름을 돌려준다. lease 없이 쓰는 유일한 경로다. */
export function migrate(db: Db, dir: string = DEFAULT_DIR): string[] {
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY NOT NULL, sha256 TEXT NOT NULL, applied_at INTEGER NOT NULL)',
  )
  const find = db.prepare('SELECT sha256 FROM schema_migrations WHERE name = ?').pluck()
  const record = db.prepare('INSERT INTO schema_migrations (name, sha256, applied_at) VALUES (?, ?, ?)')

  // 폴더에 없는 적용 기록은 그대로 둔다. 직전 버전의 Hub가 새 DB에서 동작해야 한다.
  const apply = db.transaction((name: string): boolean => {
    const sql = readFileSync(join(dir, name), 'utf8').replaceAll('\r\n', '\n')
    const sha256 = createHash('sha256').update(sql).digest('hex')
    const applied = find.get(name)
    if (applied !== undefined) {
      if (applied !== sha256) throw new Error(`이미 적용한 마이그레이션 파일이 바뀌었습니다: ${name}`)
      return false
    }
    db.exec(sql)
    record.run(name, sha256, Date.now())
    return true
  })

  // IMMEDIATE: 두 프로세스가 동시에 실행해도 한 번만 적용한다.
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .filter((name) => apply.immediate(name))
}
