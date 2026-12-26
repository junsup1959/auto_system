import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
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
    'auth_sessions', 'schema_migrations', 'subagent_runs', 'tool_calls', 'usage',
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
    INSERT INTO runs (id, work_id, version, trigger_kind, status, created_at) VALUES ('r', 'w', 1, 'manual', 'queued', 1);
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

const withFile = (sql: string) => {
  const dir = copyMigrations()
  writeFileSync(join(dir, '0002_x.sql'), sql)
  return dir
}
const applied = () => db.prepare('SELECT name FROM schema_migrations').pluck().all()

test.each([
  ['COMMIT', 'CREATE TABLE half (id TEXT);\nCOMMIT;'],
  ['COMMIT', 'CREATE TABLE half (id TEXT);\nCOMMIT;\n오류;'],
  ['ROLLBACK', 'ROLLBACK; CREATE TABLE half (id TEXT);'],
  ['END', 'CREATE TABLE half (id TEXT);\nEND;'],
  ['BEGIN', 'BEGIN;\nCREATE TABLE half (id TEXT);'],
  ['SAVEPOINT', 'CREATE TABLE half (id TEXT); SAVEPOINT a;'],
  ['RELEASE', 'CREATE TABLE half (id TEXT); RELEASE a;'],
  ['COMMIT', '\uFEFF-- 설명\n/* 설명 */ commit transaction;\nCREATE TABLE half (id TEXT);'],
  ['COMMIT', 'CREATE TABLE half (id TEXT);\nCREATE TEMP TRIGGER t AFTER INSERT ON half BEGIN SELECT 1; END;\nCOMMIT'],
])('트랜잭션 문장(%s)이 있는 파일은 실행하지 않고 거부한다', (word, sql) => {
  migrate(db)
  const dir = withFile(sql)
  expect(() => migrate(db, dir)).toThrow(`트랜잭션 문장을 쓸 수 없습니다: 0002_x.sql (${word})`)
  expect(tables()).not.toContain('half')
  expect(applied()).toEqual(['0001_init.sql'])
  expect(() => migrate(db, dir)).toThrow()
})

test('트리거의 BEGIN ... END와 주석, 문자열, 이름 속의 단어는 받는다', () => {
  const dir = withFile(`
    -- COMMIT;
    /* ; ROLLBACK; */
    CREATE TABLE "commit; end" ([rollback;] TEXT DEFAULT 'it''s; COMMIT;', \`;end\` TEXT);
    CREATE TRIGGER IF NOT EXISTS t AFTER INSERT ON "commit; end"
    BEGIN
      SELECT CASE WHEN 1 THEN 'x;' END;
      DELETE FROM "commit; end" WHERE 0;
    END;
  `)
  expect(migrate(db, dir)).toEqual(['0001_init.sql', '0002_x.sql'])
})

test('실행 중에 트랜잭션이 끝나면 적용 기록을 남기지 않는다', () => {
  const exec = db.exec.bind(db)
  const spy = vi.spyOn(db, 'exec').mockImplementation((sql) => {
    exec(sql)
    if (sql.includes('CREATE TRIGGER')) exec('COMMIT')
    return db
  })
  expect(() => migrate(db)).toThrow(/트랜잭션이 끝났습니다/)
  spy.mockRestore()
  expect(applied()).toEqual([])
})

test('적용 시각은 받은 값을 쓴다', () => {
  migrate(db, undefined, 1234)
  expect(db.prepare('SELECT applied_at FROM schema_migrations').pluck().all()).toEqual([1234])
})

test('실행에는 만든 시각이 있어야 한다', () => {
  migrate(db)
  insertRun()
  expect(() => db.exec("INSERT INTO runs (id, work_id, version, trigger_kind, status) VALUES ('r2', 'w', 1, 'manual', 'queued')")).toThrow(/NOT NULL/)
})

test('다른 연결이 새 파일을 잠그고 있으면 기다렸다가 WAL로 연다', async () => {
  const file = join(tmp, 'locked.db')
  const holder = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads')
     const db = new (require(workerData.lib))(workerData.file)
     db.exec('BEGIN IMMEDIATE')
     parentPort.postMessage('locked')
     setTimeout(() => { db.exec('COMMIT'); db.close() }, 200)`,
    { eval: true, workerData: { file, lib: createRequire(import.meta.url).resolve('better-sqlite3') } },
  )
  const exited = new Promise((resolve) => holder.once('exit', resolve))
  await new Promise((resolve) => holder.once('message', resolve))
  const second = openDb(file)
  expect(second.pragma('journal_mode', { simple: true })).toBe('wal')
  expect(second.pragma('busy_timeout', { simple: true })).toBe(5000)
  second.close()
  await exited
})

test('로그인과 실행 요청, 영구 삭제에 쓸 컬럼이 있다', () => {
  migrate(db)
  insertRun()
  expect(() => db.exec("INSERT INTO users (id, name, password_hash, created_at) VALUES ('u', 'n', 'h', 1)")).toThrow(/totp_secret/)
  db.exec("INSERT INTO users (id, name, password_hash, created_at, totp_secret) VALUES ('u', 'n', 'h', 1, 's')")
  expect(db.prepare('SELECT totp_last_step FROM users').pluck().get()).toBe(0)
  db.exec("UPDATE runs SET request_id = 'q'")
  expect(() =>
    db.exec("INSERT INTO runs (id, work_id, version, trigger_kind, status, created_at, request_id) VALUES ('r2', 'w', 1, 'manual', 'queued', 1, 'q')"),
  ).toThrow(/UNIQUE/)
  expect(db.prepare('SELECT files_removed_at FROM works').pluck().get()).toBeNull()
  expect(db.prepare("SELECT name FROM pragma_index_info('runs_by_work')").pluck().all()).toEqual(['work_id', 'created_at'])
})

test('메시지에는 종류와 만든 시각이 있어야 하고, 메시지와 사용량의 요청 id는 고유하다', () => {
  migrate(db)
  insertRun()
  const message = (id: string, more: string, values: string) =>
    db.exec(`INSERT INTO messages (id, work_id, direction, body, state${more}) VALUES ('${id}', 'w', 'out', 'b', 'queued'${values})`)
  expect(() => message('a', ', created_at', ', 1')).toThrow(/NOT NULL.*kind/)
  expect(() => message('a', ', kind', ", 'note'")).toThrow(/NOT NULL.*created_at/)
  message('a', ', kind, created_at, request_id', ", 'note', 1, 'q'")
  expect(() => message('b', ', kind, created_at, request_id', ", 'note', 1, 'q'")).toThrow(/UNIQUE/)
  expect(db.prepare('SELECT session_key, nudged_at FROM messages').get()).toEqual({ session_key: null, nudged_at: null })
  const usage = (id: string) =>
    db.exec(`INSERT INTO usage (id, work_id, source, input, output, cache_read, cache_creation, request_id, at) VALUES ('${id}', 'w', 'main', 1, 1, 1, 1, 'q', 1)`)
  usage('a')
  expect(() => usage('b')).toThrow(/UNIQUE/)
  db.exec("INSERT INTO sessions (work_id, status) VALUES ('w', 'offline')")
  expect(db.prepare('SELECT instance_id, ready_at, usage_seq FROM sessions').get()).toEqual({ instance_id: null, ready_at: null, usage_seq: null })
})

test.each([
  ['1초마다 찾는 남은 작업', "SELECT j.id FROM jobs j JOIN steps s ON s.id = j.step_id JOIN runs r ON r.id = s.run_id WHERE j.state = 'running' AND r.status = 'failed'"],
  ['실행의 작업', "SELECT j.id FROM jobs j JOIN steps s ON s.id = j.step_id WHERE s.run_id = 'x' ORDER BY j.rowid"],
  ['단계의 산출물', "SELECT path FROM artifacts WHERE step_id = 'x' ORDER BY rowid DESC LIMIT 1"],
  ['단계의 승인', "SELECT state FROM approvals WHERE step_id = 'x'"],
  ['실행의 메시지', "SELECT id FROM messages WHERE run_id = 'x' ORDER BY rowid"],
  ['1초마다 찾는 보낼 메시지', "SELECT id FROM messages WHERE state = 'queued' ORDER BY rowid"],
  ['단계의 지시', "SELECT id FROM messages WHERE step_id = 'x' ORDER BY rowid DESC LIMIT 1"],
  ['업무의 삭제 실패', "SELECT 1 FROM events WHERE work_id = 'x' AND type = 'works.purge_failed'"],
])('쌓여도 느려지지 않게 색인으로 찾는다: %s', (_, sql) => {
  migrate(db)
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]
  expect(plan.filter(({ detail }) => detail.startsWith('SCAN'))).toEqual([])
})
