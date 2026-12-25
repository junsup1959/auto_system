import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { appendEvent, eventsAfter } from '../src/db/events.ts'
import { migrate } from '../src/db/migrate.ts'
import { type Db, openDb } from '../src/db/open.ts'

const migrations = fileURLToPath(new URL('../src/db/migrations/', import.meta.url))
const sqlFiles = readdirSync(migrations).filter((f) => f.endsWith('.sql'))
const allSql = sqlFiles.map((f) => readFileSync(join(migrations, f), 'utf8'))

let tmp: string
let db: Db

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'hub-db-'))
  db = openDb(join(tmp, 'hub.db'))
})

afterEach(() => {
  db.close()
  rmSync(tmp, { recursive: true, force: true })
})

function copyMigrations(): string {
  const dir = mkdtempSync(join(tmp, 'migrations-'))
  for (const f of sqlFiles) copyFileSync(join(migrations, f), join(dir, f))
  return dir
}

const tables = () =>
  db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[]

test('WAL, 외래 키, 대기 시간, 커밋마다 디스크 반영을 켠다', () => {
  const pragma = (name: string) => db.pragma(name, { simple: true })
  expect(pragma('journal_mode')).toBe('wal')
  expect(pragma('foreign_keys')).toBe(1)
  expect(pragma('busy_timeout')).toBe(5000)
  expect(pragma('synchronous')).toBe(2)
})

test('두 번 실행해도 한 번만 적용한다', () => {
  expect(migrate(db)).toEqual(['0001_init.sql'])
  expect(migrate(db)).toEqual([])
})

test('1단계 테이블을 모두 만든다', () => {
  migrate(db)
  expect(tables()).toEqual(expect.arrayContaining([
    'projects', 'works', 'work_versions', 'work_tokens', 'sessions', 'runs', 'steps', 'jobs',
    'artifacts', 'approvals', 'effects', 'messages', 'leases', 'events', 'users',
    'auth_sessions', 'schema_migrations',
  ]))
})

test('적용한 파일이 바뀌면 거부한다', () => {
  const dir = copyMigrations()
  migrate(db, dir)
  writeFileSync(join(dir, '0001_init.sql'), '-- 바뀜\n', { flag: 'a' })
  expect(() => migrate(db, dir)).toThrow(/바뀌었습니다/)
})

test('줄 끝 문자만 다르면 같은 파일로 본다', () => {
  const dir = copyMigrations()
  const file = join(dir, '0001_init.sql')
  const lf = readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
  writeFileSync(file, lf)
  migrate(db, dir)
  writeFileSync(file, lf.replaceAll('\n', '\r\n'))
  expect(migrate(db, dir)).toEqual([])
})

test('폴더에 없는 적용 기록이 있어도 동작한다', () => {
  const dir = copyMigrations()
  writeFileSync(join(dir, '0002_new.sql'), 'CREATE TABLE newer (id TEXT);')
  migrate(db, dir)
  expect(migrate(db)).toEqual([])
})

test('파일을 이름순으로 적용한다', () => {
  const dir = copyMigrations()
  writeFileSync(join(dir, '0003_b.sql'), 'ALTER TABLE added ADD COLUMN x TEXT;')
  writeFileSync(join(dir, '0002_a.sql'), 'CREATE TABLE added (id TEXT);')
  expect(migrate(db, dir)).toEqual(['0001_init.sql', '0002_a.sql', '0003_b.sql'])
})

test('마이그레이션 파일은 추가만 한다', () => {
  expect(allSql.length).toBeGreaterThan(0)
  for (const sql of allSql) expect(sql).not.toMatch(/\b(DROP|RENAME)\b/i)
})

test('도중에 실패한 마이그레이션은 흔적을 남기지 않는다', () => {
  const dir = copyMigrations()
  writeFileSync(join(dir, '0002_half.sql'), 'CREATE TABLE half (id TEXT);\n이것은 SQL이 아니다;')
  expect(() => migrate(db, dir)).toThrow()
  expect(tables()).not.toContain('half')
  expect(db.prepare('SELECT name FROM schema_migrations').pluck().all()).toEqual(['0001_init.sql'])
})

test('이벤트를 순서대로 저장하고 지정한 번호 뒤부터 읽는다', () => {
  migrate(db)
  const first = appendEvent(db, { type: 'a' }, 10)
  const second = appendEvent(db, { type: 'b', workId: 'w', runId: 'r', payload: { n: 1 } }, 20)
  const third = appendEvent(db, { type: 'c' }, 30)
  expect(second).toBeGreaterThan(first)
  expect(eventsAfter(db, first, 1)).toEqual([
    { seq: second, type: 'b', work_id: 'w', run_id: 'r', payload: '{"n":1}', created_at: 20 },
  ])
  expect(eventsAfter(db, first).map((e) => e.seq)).toEqual([second, third])
  expect(eventsAfter(db, 0)[0]).toMatchObject({ work_id: null, run_id: null, payload: null })
})

test('이벤트는 고치거나 지울 수 없다', () => {
  migrate(db)
  const seq = appendEvent(db, { type: 'a' }, 1)
  expect(() => db.prepare("UPDATE events SET type='b'").run()).toThrow()
  expect(() => db.prepare('DELETE FROM events').run()).toThrow()
  const replace = db.prepare("INSERT OR REPLACE INTO events (seq, type, created_at) VALUES (?, 'b', 2)")
  expect(() => replace.run(seq)).toThrow()
  expect(eventsAfter(db, 0).map((e) => e.type)).toEqual(['a'])
})

function insertRun(): void {
  db.exec(`
    INSERT INTO works (id, project_id, type, lifetime, name, status, data_policy, current_version)
      VALUES ('w', 'p', 'document', 'once', '업무', 'active', 'external_ok', 1);
    INSERT INTO runs (id, work_id, version, trigger_kind, status) VALUES ('r', 'w', 1, 'manual', 'queued');
    INSERT INTO steps (id, run_id, step_key, kind, status, attempt) VALUES ('s', 'r', 'draft', 'agent', 'pending', 1);
  `)
}

test('같은 단계의 같은 시도는 하나이고, 외부 반영 키는 고유하다', () => {
  migrate(db)
  insertRun()
  const step = db.prepare(
    "INSERT INTO steps (id, run_id, step_key, kind, status, attempt) VALUES (?, 'r', 'draft', 'agent', 'pending', ?)",
  )
  expect(() => step.run('s2', 1)).toThrow(/UNIQUE/)
  step.run('s2', 2)
  const effect = db.prepare("INSERT INTO effects (key, run_id, action, target, state) VALUES ('k', 'r', 'file.publish', 't', 'planned')")
  effect.run()
  expect(() => effect.run()).toThrow(/UNIQUE/)
})

test('없는 실행의 단계는 거부하고, 딸린 기록이 있는 업무는 지워지지 않는다', () => {
  migrate(db)
  insertRun()
  expect(() => db.exec("INSERT INTO steps (id, run_id, step_key, kind, status) VALUES ('x', 'none', 'a', 'agent', 'pending')")).toThrow(/FOREIGN KEY/)
  expect(() => db.exec("DELETE FROM works WHERE id = 'w'")).toThrow(/FOREIGN KEY/)
  expect(db.prepare('SELECT count(*) FROM steps').pluck().get()).toBe(1)
})

test('새 버전이 쓴 상태 값도 저장할 수 있다', () => {
  migrate(db)
  insertRun()
  db.exec("UPDATE runs SET status = 'future_state'; UPDATE steps SET status = 'future_state', kind = 'future_kind';")
  expect(db.prepare('SELECT status FROM runs').pluck().get()).toBe('future_state')
})
