import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { dirname } from 'node:path'
import { runnerPipe, runnerTokenPath } from '@hub/protocol'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { type Db, eventsAfter, hubPaths, LeaseLostError, openDb, startHub } from '../src/index.ts'
import { until } from './processes.ts'
import { call, HOST, internal, makeRoot, makeUser, NAME, openStream, ORIGIN, PASSWORD, signIn, web } from './server-client.ts'

/** 비밀번호 계산을 붙잡는다. 없으면 바로 계산한다. */
const argon = vi.hoisted(() => ({ held: undefined as Promise<void> | undefined, waiting: 0 }))
vi.mock('node:crypto', async (original) => {
  const real = await original<typeof import('node:crypto')>()
  const argon2: typeof real.argon2 = (algorithm, params, done) => {
    if (!argon.held) return real.argon2(algorithm, params, done)
    argon.waiting++
    void argon.held.then(() => real.argon2(algorithm, params, done))
  }
  return { ...real, argon2 }
})

type Running = Awaited<ReturnType<typeof startHub>>

let place: ReturnType<typeof makeRoot>
let code: () => string
let log: string
let lost: unknown[]
let hubs: Running[]
let pipe: Server | undefined

beforeEach(async () => {
  Object.assign(argon, { held: undefined, waiting: 0 })
  place = makeRoot()
  code = await makeUser(place.root)
  log = ''
  lost = []
  hubs = []
})
afterEach(async () => {
  for (const hub of hubs) await hub.close()
  pipe?.close()
  pipe = undefined
  // Hub가 DB를 닫지 않았으면 Windows에서 지울 수 없다.
  rmSync(place.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

async function start(leaseMs = 60_000): Promise<Running> {
  const hub = await startHub({ root: place.root, leaseMs, log: { write: (line) => void (log += line) }, onLost: (error) => void lost.push(error) })
  hubs.push(hub)
  return hub
}
function read<T>(look: (db: Db) => T): T {
  const db = openDb(hubPaths(place.root).db)
  try {
    return look(db)
  } finally {
    db.close()
  }
}

test('닫으면 lease를 바로 넘기고, 두 번 닫아도 한 번만 한다', async () => {
  const first = await start()
  const closed = first.close()
  expect(first.close()).toBe(closed)
  await closed
  // lease가 60초라 넘기지 않았으면 제한 시간에 걸린다.
  await start()
  expect(read((db) => db.prepare('SELECT epoch FROM leases').pluck().get())).toBe(3)
})

test('lease를 잃으면 한 번 알리고, 닫을 때까지 오는 요청과 연결에 503을 주며, 남의 lease를 건드리지 않는다', async () => {
  const { port, close } = await start()
  const cookie = await signIn(port, code())
  expect((await call(port, 'GET', '/api/me', { ...web, cookie })).status).toBe(200)
  read((db) => db.prepare("UPDATE leases SET holder = 'other', epoch = epoch + 1, expires_at = 9e15").run())
  await until('lease를 잃은 알림', () => lost.length > 0)

  expect(lost).toEqual([expect.any(LeaseLostError)])
  const taken = { status: 503, body: { error: expect.stringContaining('다른 Hub') } }
  expect(await call(port, 'GET', '/api/me', { ...web, cookie })).toMatchObject(taken)
  expect(await internal(port, 'health')).toMatchObject(taken)
  expect(await call(port, 'POST', '/api/auth/login', web, { name: NAME, password: PASSWORD, code: '123456' })).toMatchObject(taken)
  await expect(openStream(port, cookie)).rejects.toThrow('503')
  // 받지 않을 요청은 여전히 이유를 알리지 않는다.
  expect((await call(port, 'GET', '/api/me', web)).status).toBe(401)
  expect((await call(port, 'GET', '/api/me', { host: 'evil.example' })).status).toBe(403)

  await close()
  expect(read((db) => db.prepare('SELECT holder, expires_at FROM leases').get())).toEqual({ holder: 'other', expires_at: 9e15 })
})

test('서버가 닫힌 뒤에 끝난 요청이 닫은 DB를 만나도 Hub는 죽지 않고 기록만 남긴다', async () => {
  const { port, close } = await start()
  const gate = Promise.withResolvers<void>()
  argon.held = gate.promise
  const cut = expect(call(port, 'POST', '/api/auth/login', web, { name: NAME, password: PASSWORD, code: code() })).rejects.toThrow()
  await until('비밀번호 계산', () => argon.waiting === 1)
  await close()
  await cut
  // 처리하지 못한 오류가 나면 Vitest가 이 시험을 실패로 본다.
  gate.resolve()
  await until('오류 기록', () => log.includes('요청을 처리하지 못했습니다'))
  expect(log).not.toContain(PASSWORD)
  expect(read((db) => db.prepare('SELECT COUNT(*) FROM auth_sessions').pluck().get())).toBe(0)
})

test('Runner가 답하면 준비된 것이고, 내부 오류는 로그에 질의 없이 남는다', async () => {
  const { port } = await start()
  expect((await internal(port, 'ready')).body.problems).toMatchObject([{ path: 'runner' }])

  const { dataDir } = hubPaths(place.root)
  mkdirSync(dirname(runnerTokenPath(dataDir)), { recursive: true })
  writeFileSync(runnerTokenPath(dataDir), 'token')
  const body = JSON.stringify({ protocol: 1, pid: 1, running: 0 })
  pipe = createServer((socket) => {
    socket.on('error', () => {})
    socket.once('data', () => socket.end(`HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`))
  })
  await new Promise<void>((resolve) => pipe!.listen(runnerPipe(dataDir), resolve))
  expect(await internal(port, 'ready')).toMatchObject({ status: 200, body: { ok: true } })

  read((db) => db.exec('ALTER TABLE users RENAME TO users_away'))
  const cookie = '__Host-hub=secret-cookie'
  expect((await call(port, 'GET', '/api/me?token=secret-query', { ...web, cookie })).status).toBe(500)
  read((db) => db.exec('ALTER TABLE users_away RENAME TO users'))
  expect(log).toContain('no such table')
  expect(log).toContain('/api/me')
  for (const secret of ['secret-query', 'secret-cookie', HOST, ORIGIN]) expect(log).not.toContain(secret)
})

test('뜰 때 끝난 로그인을 지우고 업무 폴더의 저장소를 맞춘다', async () => {
  read((db) => {
    const user = db.prepare('SELECT id FROM users').pluck().get()
    db.prepare("INSERT INTO auth_sessions (id, user_id, secret_hash, created_at, expires_at) VALUES ('old', ?, 'x', 0, 1)").run(user)
    // 앞의 Hub가 저장한 뒤 복사하기 전에 꺼졌다.
    db.prepare("INSERT INTO projects (id, name) VALUES ('p', 'p')").run()
    db.prepare(`INSERT INTO works (id, project_id, type, lifetime, name, status, data_policy, current_version)
                VALUES ('w', 'p', 'document', 'recurring', 'w', 'draft', 'external_ok', 1)`).run()
    db.prepare("INSERT INTO work_versions (work_id, version, definition, files_hash) VALUES ('w', 1, '', 'x')").run()
  })
  await start()
  await until('지운 로그인', () => read((db) => db.prepare('SELECT COUNT(*) FROM auth_sessions').pluck().get() === 0))
  // 버전 폴더가 없어 맞출 수 없다는 것까지 알린다. 맞추는 일은 works.test.ts가 확인한다.
  await until('맞춘 기록', () => read((db) => eventsAfter(db, 0).some((e) => e.type === 'works.copy_failed' && e.work_id === 'w')))
})
