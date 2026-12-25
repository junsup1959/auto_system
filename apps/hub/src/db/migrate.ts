import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Db } from './open.ts'

const DEFAULT_DIR = fileURLToPath(new URL('./migrations', import.meta.url))

// 공백, 주석, 문자열과 따옴표 이름, 단어, 그 밖의 한 글자. BOM은 SQLite처럼 공백으로 본다.
const TOKEN =
  /([\s\uFEFF]+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|('(?:[^']|'')*'?|"(?:[^"]|"")*"?|`(?:[^`]|``)*`?|\[[^\]]*\]?)|([\w$\u0080-\uFFFF]+)|([\s\S])/g

const TRANSACTION_WORDS = new Set(['BEGIN', 'COMMIT', 'END', 'ROLLBACK', 'SAVEPOINT', 'RELEASE'])

/** 문장 맨 앞에 온 트랜잭션 단어를 찾는다. */
function findTransactionStatement(sql: string): string | undefined {
  let words: string[] = [] // 지금 문장의 토큰. 문자열과 따옴표 이름은 빈 값이다.
  for (const [, skip, quoted, word, char] of sql.matchAll(TOKEN)) {
    if (skip !== undefined) continue
    if (char === ';') {
      const trigger = words[0] === 'CREATE' && (words[1] === 'TRIGGER' || words[2] === 'TRIGGER')
      // 트리거는 본문 안의 ;가 아니라 ";END;"에서 끝난다(sqlite3_complete와 같은 규칙).
      if (!trigger || (words.at(-1) === 'END' && words.at(-2) === ';')) words = []
      else words.push(';')
      continue
    }
    const token = quoted === undefined ? (word ?? char!).toUpperCase() : ''
    if (words.length === 0 && TRANSACTION_WORDS.has(token)) return token
    words.push(token)
  }
  return undefined
}

/** 새로 적용한 파일 이름을 돌려준다. lease 없이 쓰는 유일한 경로다. */
export function migrate(db: Db, dir: string = DEFAULT_DIR, now: number = Date.now()): string[] {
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
    // 파일 안의 트랜잭션 문장은 원자성을 깬다. 실패한 파일이 적용된 것으로 남을 수 있다.
    const word = findTransactionStatement(sql)
    if (word) throw new Error(`마이그레이션 파일에 트랜잭션 문장을 쓸 수 없습니다: ${name} (${word})`)
    db.exec(sql)
    if (!db.inTransaction) throw new Error(`마이그레이션 도중에 트랜잭션이 끝났습니다: ${name}`)
    record.run(name, sha256, now)
    return true
  })

  // IMMEDIATE: 두 프로세스가 동시에 실행해도 한 번만 적용한다.
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .filter((name) => apply.immediate(name))
}
