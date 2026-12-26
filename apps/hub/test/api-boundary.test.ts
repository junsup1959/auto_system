import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { InjectOptions } from 'fastify'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { checkRequest, clientIp, type RequestHead } from '../src/api/boundary.ts'
import { buildServer, type Ready, type ServerDeps } from '../src/api/server.ts'
import { Auth } from '../src/auth/auth.ts'
import { base32Decode, newEnrolment, stepAt, totpCode } from '../src/auth/totp.ts'
import { LeaseLostError } from '../src/db/lease.ts'
import { UnsupportedStep } from '../src/engine/steps/handler.ts'
import { NotFound, Refused } from '../src/errors.ts'
import { InvalidDefinition, VersionConflict } from '../src/works/works.ts'
import { Permissions } from '../src/session/permissions.ts'
import { Records } from '../src/session/records.ts'
import { type Hub, setupHub } from './fakes.ts'

const ORIGIN = 'https://hub.example:8443'
const HOST = 'hub.example:8443'
const LOCAL = '127.0.0.1:47801'
const PASSWORD = 'correct horse battery'
const COOKIE = 'cookie-secret-value'

let hub: Hub
let auth: Auth
let deps: ServerDeps
let app: ReturnType<typeof buildServer>
let ready: Ready
let log: string

beforeEach(() => {
  hub = setupHub()
  hub.clock.advance(1_800_000_000_000)
  auth = new Auth(hub.ctx)
  ready = { problems: [] }
  log = ''
  deps = {
    ctx: hub.ctx, auth, tokens: hub.tokens, works: hub.works, engine: hub.engine, artifacts: hub.artifacts,
    settings: {
      hub: { port: 47801 }, web: { origins: ['http://localhost:47801', ORIGIN] }, workspaceRoot: hub.dirs.workspaces,
      limits: { maxOpenSessions: 6, maxActiveSessions: 2, maxSubagentsPerWork: 2, ackTimeoutSec: 120 },
      sessions: { model: 'opus' },
    },
    permissions: new Permissions({ ctx: hub.ctx, transport: hub.transport, engine: hub.engine, records: new Records(hub.ctx) }),
    kick: () => {}, ready: async () => ready, log: { write: (line) => void (log += line) },
  }
  app = buildServer(deps)
  // 로그인한 상태를 만든다. 비밀번호 계산을 거치지 않아 빠르다.
  hub.db.prepare("INSERT INTO users (id, name, password_hash, created_at, totp_secret) VALUES ('u', 'someone', '-', 0, '-')").run()
  hub.db.prepare("INSERT INTO auth_sessions (id, user_id, secret_hash, created_at, expires_at) VALUES ('s', 'u', ?, 0, ?)")
    .run(createHash('sha256').update(COOKIE).digest('hex'), hub.clock.now() + 1000)
})

afterEach(async () => {
  await app.close()
  hub.close()
})

type Headers = Record<string, string | string[]>
const cookie = `__Host-hub=${COOKIE}`
const web: Headers = { host: HOST, origin: ORIGIN }
const signedIn: Headers = { ...web, cookie }
const credentials = { name: 'me', password: PASSWORD, code: '123456' }

const inject = (opts: InjectOptions) => app.inject(opts)
const get = (url: string, headers: Headers) => inject({ method: 'GET', url, headers })
const login = (payload: InjectOptions['payload'], opts: InjectOptions = {}) =>
  inject({ method: 'POST', url: '/api/auth/login', headers: web, payload, ...opts })

/** 소켓으로 온 요청의 머리 부분 */
function head(method: string, url: string, headers: Headers, socket: RequestHead['socket'] = {}): RequestHead {
  const rawHeaders = Object.entries(headers).flatMap(([name, value]) => [value].flat().flatMap((v) => [name, v]))
  return { method, url, rawHeaders, socket }
}
const status = (...args: Parameters<typeof head>) => {
  const verdict = checkRequest(head(...args), deps)
  return verdict.ok ? 'ok' : verdict.status
}

describe('경로마다의 표 (checkRequest)', () => {
  const evil = 'https://evil.example'

  test.each<[string, string, string, Headers, number | 'ok']>([
    ['로그인', 'POST', '/api/auth/login', web, 'ok'],
    ['로그인: 두 번째 웹 주소', 'POST', '/api/auth/login', { host: 'localhost:47801', origin: 'http://localhost:47801' }, 'ok'],
    ['로그인: 대문자 Host', 'POST', '/api/auth/login', { host: HOST.toUpperCase(), origin: ORIGIN }, 'ok'],
    ['로그인: 질의가 붙음', 'POST', '/api/auth/login?x=/ws', web, 'ok'],
    ['로그인: 다른 Host', 'POST', '/api/auth/login', { host: 'evil.example', origin: ORIGIN }, 403],
    ['로그인: 포트만 다른 Host', 'POST', '/api/auth/login', { host: 'hub.example:8444', origin: ORIGIN }, 403],
    ['로그인: 포트를 뺀 Host', 'POST', '/api/auth/login', { host: 'hub.example', origin: ORIGIN }, 403],
    ['로그인: 내부 주소', 'POST', '/api/auth/login', { host: LOCAL, origin: ORIGIN }, 403],
    ['로그인: Host 없음', 'POST', '/api/auth/login', { origin: ORIGIN }, 403],
    ['로그인: Host 두 개', 'POST', '/api/auth/login', { host: [HOST, HOST], origin: ORIGIN }, 403],
    ['로그인: Host와 다른 웹 주소의 Origin', 'POST', '/api/auth/login', { host: HOST, origin: 'http://localhost:47801' }, 403],
    ['로그인: Origin과 다른 웹 주소의 Host', 'POST', '/api/auth/login', { host: 'localhost:47801', origin: ORIGIN }, 403],
    ['API 읽기: Host와 다른 웹 주소의 Origin', 'GET', '/api/me', { ...signedIn, origin: 'http://localhost:47801' }, 403],
    ['로그인: Origin 없음', 'POST', '/api/auth/login', { host: HOST }, 403],
    ['로그인: Origin null', 'POST', '/api/auth/login', { host: HOST, origin: 'null' }, 403],
    ['로그인: 다른 Origin', 'POST', '/api/auth/login', { host: HOST, origin: evil }, 403],
    ['로그인: 포트만 다른 Origin', 'POST', '/api/auth/login', { host: HOST, origin: 'https://hub.example' }, 403],
    ['로그인: 방식만 다른 Origin', 'POST', '/api/auth/login', { host: HOST, origin: 'http://hub.example:8443' }, 403],
    ['로그인: Origin 두 개', 'POST', '/api/auth/login', { host: HOST, origin: [ORIGIN, evil] }, 403],

    ['API 읽기', 'GET', '/api/me', { host: HOST, cookie }, 'ok'],
    ['API 읽기: 맞는 Origin', 'GET', '/api/me', signedIn, 'ok'],
    ['API 읽기: 다른 Origin', 'GET', '/api/me', { ...signedIn, origin: evil }, 403],
    ['API 읽기: Origin null', 'HEAD', '/api/me', { ...signedIn, origin: 'null' }, 403],
    ['API 읽기: 다른 Host', 'GET', '/api/me', { host: 'evil.example', cookie }, 403],
    ['API 읽기: 로그인 안 함', 'GET', '/api/me', { host: HOST }, 401],
    ['API 읽기: 다른 쿠키', 'GET', '/api/me', { host: HOST, cookie: '__Host-hub=x; hub=y' }, 401],
    ['API 읽기: 접두사 없는 쿠키', 'GET', '/api/me', { host: HOST, cookie: `hub=${COOKIE}` }, 401],
    ['API 읽기: 쿠키가 여러 개', 'GET', '/api/me', { host: HOST, cookie: `a=1; ${cookie};b=2` }, 'ok'],
    ['API 읽기: 같은 이름의 쿠키 두 개', 'GET', '/api/me', { host: HOST, cookie: [cookie, '__Host-hub=x'] }, 401],
    ['API 바꾸기', 'DELETE', '/api/works/1', signedIn, 'ok'],
    ['API 바꾸기: Origin 없음', 'POST', '/api/works', { host: HOST, cookie }, 403],
    ['API 바꾸기: 로그인 안 함', 'POST', '/api/works', web, 401],
    ['API: OPTIONS도 바꾸는 요청처럼', 'OPTIONS', '/api/auth/login', { host: HOST, cookie }, 403],
    ['API: 로그인 경로의 다른 방식', 'GET', '/api/auth/login', web, 401],
    ['API: 로그인 경로의 HEAD', 'HEAD', '/api/auth/login', web, 401],
    ['API: 로그인 경로의 OPTIONS', 'OPTIONS', '/api/auth/login', web, 401],
    ['API: 로그인 경로 뒤의 빗금', 'POST', '/api/auth/login/', web, 401],
    ['API: 로그인 경로를 다르게 적음', 'POST', '/api/auth/%6cogin', web, 401],
    ['API: 로그인 경로 뒤의 #', 'POST', '/api/auth/login#', web, 401],
    ['API: 빗금 없는 /api', 'GET', '/api', web, 401],
    ['API: /api 뒤의 질의', 'GET', '/api?x', web, 401],
    ['API: 예외 경로로 돌아감', 'GET', '/api/../internal/health', web, 401],

    ['/ws', 'GET', '/ws?after=1', signedIn, 'ok'],
    ['/ws: Origin 없음', 'GET', '/ws', { host: HOST, cookie }, 403],
    ['/ws: 다른 Origin', 'GET', '/ws', { ...signedIn, origin: evil }, 403],
    ['/ws: 다른 Host', 'GET', '/ws', { ...signedIn, host: LOCAL }, 403],
    ['/ws: 로그인 안 함', 'GET', '/ws', web, 401],

    ['내부', 'GET', '/internal/health', { host: LOCAL }, 'ok'],
    ['내부: 웹 주소', 'GET', '/internal/health', { host: HOST }, 403],
    ['내부: 로그인해도 웹 주소', 'GET', '/internal/ready', signedIn, 403],
    ['내부: localhost', 'GET', '/internal/health', { host: 'localhost:47801' }, 403],
    ['내부: 다른 포트', 'GET', '/internal/health', { host: '127.0.0.1:47802' }, 403],
    ['내부: Host 두 개', 'GET', '/internal/health', { host: [LOCAL, LOCAL] }, 403],
    ['내부: Origin이 있음', 'GET', '/internal/health', { host: LOCAL, origin: `http://${LOCAL}` }, 403],
    ['내부: Origin null', 'GET', '/internal/health', { host: LOCAL, origin: 'null' }, 403],
    ['내부: 빈 Origin', 'GET', '/internal/health', { host: LOCAL, origin: '' }, 403],
    ['내부: API로 돌아감', 'GET', '/internal/../api/me', web, 403],
    ['내부: X-Forwarded-For', 'GET', '/internal/health', { host: LOCAL, 'x-forwarded-for': '203.0.113.9' }, 403],
    ['내부: X-Forwarded-Proto', 'GET', '/internal/health', { host: LOCAL, 'X-Forwarded-Proto': 'https' }, 403],
    ['내부: 빈 X-Forwarded-Host', 'GET', '/internal/ready', { host: LOCAL, 'x-forwarded-host': '' }, 403],
    ['내부: Forwarded', 'GET', '/internal/health', { host: LOCAL, forwarded: 'for=203.0.113.9' }, 403],
    ['내부: Sec-Fetch-Site', 'GET', '/internal/health', { host: LOCAL, 'sec-fetch-site': 'same-origin' }, 403],

    ['나머지', 'GET', '/', web, 404],
    ['나머지: 로그인해도', 'GET', '/internal', signedIn, 404],
    ['나머지: 비슷한 이름', 'GET', '/apix', signedIn, 404],
    ['나머지: /ws 아래', 'GET', '/ws/x', signedIn, 404],
    ['나머지: 빗금 두 개', 'GET', '//api/me', signedIn, 404],
    ['나머지: 대문자', 'GET', '/API/me', signedIn, 404],
    ['나머지: 다르게 적은 /api', 'GET', '/%61pi/me', signedIn, 404],
    ['나머지: 다르게 적은 /internal', 'GET', '/%69nternal/health', { host: LOCAL }, 404],
    ['나머지: 다르게 적은 빗금', 'GET', '/api%2Fme', signedIn, 404],
    ['나머지: 주소 전체', 'GET', `${ORIGIN}/api/me`, signedIn, 404],
    ['나머지: 주소 전체로 적은 내부', 'GET', `http://${LOCAL}/internal/health`, { host: LOCAL }, 404],
    ['나머지: *', 'OPTIONS', '*', web, 404],
  ])('%s', (_name, method, url, headers, expected) => {
    expect(status(method, url, headers)).toBe(expected)
  })

  test('내부의 Host는 요청이 실제로 들어온 포트와 비교한다', () => {
    const socket = { localPort: 50123 }
    expect(status('GET', '/internal/health', { host: '127.0.0.1:50123' }, socket)).toBe('ok')
    expect(status('GET', '/internal/health', { host: LOCAL }, socket)).toBe(403)
  })

  test('로그인한 사용자를 돌려주고, 기한이 지난 로그인은 받지 않는다', () => {
    expect(checkRequest(head('GET', '/api/me', signedIn), deps)).toMatchObject({ ok: true, session: { sessionId: 's', name: 'someone' } })
    hub.clock.advance(1000)
    expect(status('GET', '/api/me', signedIn)).toBe(401)
  })
})

describe('요청한 쪽의 IP (clientIp)', () => {
  test.each<[string, string, Headers, string]>([
    ['Caddy가 적은 값', '127.0.0.1', { 'x-forwarded-for': '203.0.113.9' }, '203.0.113.9'],
    ['IPv6', '127.0.0.1', { 'x-forwarded-for': '2001:db8::1' }, '2001:db8::1'],
    ['여럿이면 마지막', '127.0.0.1', { 'x-forwarded-for': '198.51.100.1, 203.0.113.9' }, '203.0.113.9'],
    ['헤더가 두 개면 마지막', '127.0.0.1', { 'x-forwarded-for': ['198.51.100.1', '203.0.113.9'] }, '203.0.113.9'],
    ['마지막이 IP가 아님', '127.0.0.1', { 'x-forwarded-for': '203.0.113.9, unknown' }, '127.0.0.1'],
    ['포트가 붙음', '127.0.0.1', { 'x-forwarded-for': '203.0.113.9:1234' }, '127.0.0.1'],
    ['헤더가 없음', '127.0.0.1', {}, '127.0.0.1'],
    ['Caddy가 아닌 곳에서 옴', '192.0.2.5', { 'x-forwarded-for': '203.0.113.9' }, '192.0.2.5'],
  ])('%s', (_name, remoteAddress, headers, ip) => {
    expect(clientIp(head('GET', '/', headers, { remoteAddress }))).toBe(ip)
  })
})

describe('서버', () => {
  test('로그인하지 않으면 있는 경로와 없는 경로의 응답이 같다', async () => {
    app.get('/api/real', async () => 'secret')
    const answers = await Promise.all(['/api/real', '/api/none', '/api', '/ws', '/api/%zz', `/api/${'x'.repeat(500)}`].map((url) => get(url, web)))
    for (const res of answers) {
      expect(res.statusCode).toBe(401)
      expect(res.json()).toEqual({ error: expect.any(String) })
      expect(res.body).toBe(answers[0]!.body)
    }
    expect((await get('/api/real', signedIn)).body).toBe('secret')
    expect((await get('/api/none', signedIn)).statusCode).toBe(404)
    expect((await get('/api/%zz', signedIn)).statusCode).toBe(400)
  })

  test('표에 없는 경로는 등록돼 있어도 닫혀 있다', async () => {
    app.get('/forgotten', async () => 'secret')
    app.get('/internal/x', async () => 'inside')
    const res = await get('/forgotten', signedIn)
    expect([res.statusCode, res.json()]).toEqual([404, { error: '없는 주소입니다' }])
    expect((await get('/internal/x', web)).statusCode).toBe(403)
    expect((await get('/internal/x', { host: LOCAL })).body).toBe('inside')
  })

  test('내부 주소로 health와 ready에 답한다', async () => {
    const health = await get('/internal/health', { host: LOCAL })
    expect([health.statusCode, health.json()]).toEqual([200, { ok: true }])
    expect((await inject({ method: 'HEAD', url: '/internal/health', headers: { host: LOCAL } })).statusCode).toBe(200)
    expect((await get('/internal/ready', { host: LOCAL })).statusCode).toBe(200)
    ready = { problems: [{ path: 'runner', message: 'Runner와 통신할 수 없습니다' }] }
    const notReady = await get('/internal/ready', { host: LOCAL })
    expect(notReady.statusCode).toBe(503)
    expect(notReady.json()).toEqual({ error: expect.any(String), problems: ready.problems })
    expect((await get('/internal/none', { host: LOCAL })).statusCode).toBe(404)
  })

  test('거절은 본문을 읽기 전에 한다', async () => {
    const body = new PassThrough()
    // 끝나지 않는 본문이어도 답하고, 받은 것은 읽지 않은 채로 있다.
    body.write('{')
    const res = await login(body, { headers: { host: HOST, origin: 'https://evil.example', 'content-type': 'application/json' } })
    expect(res.statusCode).toBe(403)
    expect(body.readableLength).toBe(1)
  })

  test('JSON이 아닌 본문은 415, 1 MiB를 넘으면 413, 깨졌으면 400이고 본문을 되돌려 주지 않는다', async () => {
    const attempt = vi.spyOn(auth, 'login')
    const as = (type: string, payload: string) => login(payload, { headers: { ...web, 'content-type': type } })
    const answers = [
      [415, await as('text/plain', JSON.stringify(credentials))],
      [415, await as('application/x-www-form-urlencoded', `password=${PASSWORD}`)],
      [415, await as('multipart/form-data; boundary=x', PASSWORD)],
      [415, await login(PASSWORD)],
      [413, await as('application/json', JSON.stringify({ ...credentials, password: PASSWORD.repeat(60_000) }))],
      [400, await as('application/json', `{"password": ${PASSWORD}`)],
      [400, await as('application/json', `{"__proto__": "${PASSWORD}"}`)],
      [400, await as('application/json', '')],
    ] as const
    for (const [expected, res] of answers) {
      expect(res.statusCode).toBe(expected)
      expect(res.json()).toEqual({ error: expect.any(String) })
      expect(res.body + log).not.toContain('horse')
    }
    expect(attempt).not.toHaveBeenCalled()
  })

  test.each<[string, unknown]>([
    ['본문이 없음', undefined],
    ['목록', []],
    ['빠진 값', { name: 'me', password: PASSWORD }],
    ['글자가 아닌 값', { ...credentials, password: 1 }],
    ['모르는 키', { ...credentials, [PASSWORD]: 1 }],
    ['긴 이름', { ...credentials, name: 'x'.repeat(101) }],
    ['긴 비밀번호', { ...credentials, password: 'x'.repeat(1025) }],
    ['5자리 코드', { ...credentials, code: '12345' }],
    ['줄바꿈이 붙은 코드', { ...credentials, code: '123456\n' }],
    ['다른 문자의 숫자', { ...credentials, code: '１２３４５６' }],
  ])('로그인 형식 오류는 400이고 시도로 세지 않는다: %s', async (_name, payload) => {
    const attempt = vi.spyOn(auth, 'login')
    const res = await login(payload as object)
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ error: expect.any(String), problems: expect.any(Array) })
    expect(res.body).not.toContain('horse')
    expect(attempt).not.toHaveBeenCalled()
  })

  test('이모지 100자의 이름과 1024자의 비밀번호는 받는다', async () => {
    vi.spyOn(auth, 'login').mockResolvedValue({ ok: false, reason: 'invalid' })
    expect((await login({ ...credentials, name: '😀'.repeat(100), password: 'x'.repeat(1024) })).statusCode).toBe(401)
  })

  test('로그인하면 받은 쿠키로 들어갈 수 있다', async () => {
    app.get('/api/who', async (request) => request.session)
    const { secret } = newEnrolment('me')
    const code = () => totpCode(base32Decode(secret), stepAt(hub.clock.now()))
    await auth.createUser('me', PASSWORD, secret, code())
    hub.clock.advance(60_000)

    const wrong = await login({ ...credentials, password: 'wrong password!', code: code() })
    expect(wrong.statusCode).toBe(401)
    expect(wrong.headers['set-cookie']).toBeUndefined()

    const res = await login({ ...credentials, code: code() })
    expect(res.statusCode).toBe(204)
    const set = res.headers['set-cookie'] as string
    expect(set).toMatch(/^__Host-hub=[\w-]{43}; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=1209600$/)
    expect((await get('/api/who', { host: HOST, cookie: set.split(';')[0]! })).json()).toMatchObject({ name: 'me' })
  })

  test('막힌 로그인은 429와 Retry-After다', async () => {
    vi.spyOn(auth, 'login').mockResolvedValue({ ok: false, reason: 'limited', retryAfterSec: 61 })
    const res = await login(credentials)
    expect([res.statusCode, res.headers['retry-after']]).toEqual([429, '61'])
    expect(res.headers['set-cookie']).toBeUndefined()
  })

  test('X-Forwarded-For는 127.0.0.1에서 온 것만 시도한 IP로 쓴다', async () => {
    const attempt = vi.spyOn(auth, 'login').mockResolvedValue({ ok: false, reason: 'invalid' })
    const headers = { ...web, 'x-forwarded-for': '203.0.113.9' }
    await login(credentials, { headers })
    await login(credentials, { headers, remoteAddress: '192.0.2.5' })
    expect(attempt.mock.calls.map(([a]) => a.ip)).toEqual(['203.0.113.9', '192.0.2.5'])
  })

  test.each<[string, () => Error, number, string]>([
    ['NotFound', () => new NotFound('없는 업무입니다'), 404, '없는 업무입니다'],
    ['Refused', () => new Refused('지금은 안 됩니다'), 409, '지금은 안 됩니다'],
    ['VersionConflict', () => new VersionConflict('w', 1, 2), 409, '먼저 저장'],
    ['UnsupportedStep', () => new UnsupportedStep('collab', 'a'), 409, '아직 처리할 수 없는'],
    ['LeaseLostError', () => new LeaseLostError({ holder: 'secret-holder', epoch: 1 }), 503, '다시'],
    ['다른 오류', () => new Error('secret-detail'), 500, '내부 오류'],
    ['상태 코드를 가진 다른 오류', () => Object.assign(new Error('secret-detail'), { statusCode: 400 }), 500, '내부 오류'],
    ['오류가 아닌 값', () => 'secret-detail' as never, 500, '내부 오류'],
  ])('%s의 응답', async (_name, make, expected, message) => {
    app.get('/api/fail', async () => {
      throw make()
    })
    const res = await get('/api/fail', signedIn)
    expect(res.statusCode).toBe(expected)
    expect(res.json()).toEqual({ error: expect.stringContaining(message) })
    expect(res.body).not.toContain('secret')
  })

  test('InvalidDefinition은 문제 목록과 함께 400이다', async () => {
    const problems = [{ path: 'steps.0', message: '틀렸습니다' }]
    app.get('/api/fail', async () => {
      throw new InvalidDefinition(problems)
    })
    const res = await get('/api/fail', signedIn)
    expect([res.statusCode, res.json()]).toEqual([400, { error: expect.any(String), problems }])
  })

  test('내부 오류는 요청 번호로 로그에서 찾을 수 있고, 어디에도 비밀값이 없다', async () => {
    vi.spyOn(auth, 'login').mockRejectedValue(new Error('디스크 오류', { cause: new Error('원인') }))
    const res = await inject({
      method: 'POST', url: '/api/auth/login?token=query-secret', headers: { ...signedIn, 'x-forwarded-for': '203.0.113.9' }, payload: { ...credentials, code: '987654' },
    })
    expect(res.statusCode).toBe(500)
    const id = /[0-9a-f-]{36}/.exec(res.json().error)![0]
    const line = log.split('\n').find((l) => l.includes(id) && l.includes('디스크 오류'))
    expect(line).toContain('원인')
    expect(res.body).not.toContain('디스크')
    for (const secret of [PASSWORD, COOKIE, '987654', 'query-secret', '__Host-hub']) expect(res.body + log).not.toContain(secret)
    expect(log).toContain('/api/auth/login')
  })

  test('모든 응답에 nosniff와 no-store가 있다', async () => {
    app.get('/api/fail', async () => {
      throw new Error('x')
    })
    const answers = await Promise.all([
      get('/', web), get('/api/me', web), get('/api/none', signedIn), get('/api/%zz', signedIn), get('/api/fail', signedIn),
      get('/internal/health', { host: LOCAL }), get('/internal/health', web), login('x'), login({}),
    ])
    expect(answers.map((res) => res.statusCode)).toEqual([404, 401, 404, 400, 500, 200, 403, 415, 400])
    for (const res of answers) {
      expect(res.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' })
      expect(res.headers['content-type']).toContain('application/json')
    }
  })

  test('HTTP로 읽을 수 없는 요청의 답도 같은 모양이고, 로그에 요청이 없다', () => {
    const socket = new PassThrough()
    app.server.emit('clientError', Object.assign(new Error('Parse Error'), { code: 'HPE_INVALID_METHOD', rawPacket: Buffer.from(cookie) }), socket)
    const [top, body] = String(socket.read()).split('\r\n\r\n') as [string, string]
    expect(top).toMatch(/^HTTP\/1\.1 400 /)
    expect(top).toMatch(/x-content-type-options: nosniff/i)
    expect(top).toMatch(/cache-control: no-store/i)
    expect(JSON.parse(body)).toEqual({ error: expect.any(String) })
    expect(log).not.toContain('rawPacket')
  })
})

describe('Expect가 있는 요청', () => {
  let port: number

  beforeEach(async () => {
    await app.listen({ host: '127.0.0.1', port: 0 })
    port = (app.server.address() as { port: number }).port
  })

  const body = JSON.stringify(credentials)
  const request = (origin: string, expectation: string) => [
    'POST /api/auth/login HTTP/1.1', `Host: ${HOST}`, `Origin: ${origin}`, `Expect: ${expectation}`,
    'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`, 'Connection: close', '', '',
  ].join('\r\n')

  /** 머리만 보내고, 100 Continue를 받으면 본문을 보낸다. 서버가 닫을 때까지 받은 것을 돌려준다. */
  const exchange = (head: string) =>
    new Promise<string>((resolve, reject) => {
      let received = ''
      let sent = false
      const socket = connect(port, '127.0.0.1', () => socket.write(head))
      socket.setEncoding('utf8')
      socket.on('data', (chunk) => {
        received += chunk
        if (sent || !received.startsWith('HTTP/1.1 100')) return
        sent = true
        socket.write(body)
      })
      socket.on('end', () => resolve(received))
      socket.on('error', reject)
    })

  const answer = (received: string) => {
    const [top, payload] = received.split('\r\n\r\n') as [string, string]
    expect(top).toMatch(/x-content-type-options: nosniff/i)
    expect(top).toMatch(/cache-control: no-store/i)
    expect(top).toMatch(/connection: close/i)
    return [Number(top.split(' ')[1]), JSON.parse(payload)]
  }

  test('표를 통과하기 전에는 100 Continue를 보내지 않는다', async () => {
    const received = await exchange(request('https://evil.example', '100-continue'))
    expect(answer(received)).toEqual([403, { error: '받지 않는 Origin입니다' }])
  })

  test('표를 통과하면 100 Continue를 보내고 본문을 읽는다', async () => {
    vi.spyOn(auth, 'login').mockResolvedValue({ ok: false, reason: 'invalid' })
    const received = await exchange(request(ORIGIN, '100-continue'))
    expect(received).toMatch(/^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 401 /)
  })

  test('모르는 Expect는 표를 거친 뒤 같은 모양의 417이다', async () => {
    expect(answer(await exchange(request(ORIGIN, 'something')))).toEqual([417, { error: expect.any(String) }])
    expect(answer(await exchange(request('https://evil.example', 'something')))[0]).toBe(403)
  })
})

describe('업무 세션의 경로 (/session, /hooks)', () => {
  const definition = (id: string) =>
    `id: ${id}\nname: n\nproject: p\ntype: document\nlifetime: recurring\ndataPolicy: external_ok\nsteps:\n  - { id: a, kind: agent, goal: g }\n`
  let bridge: string
  let hook: string
  const tokenOf = (workId: string, kind: string) => readFileSync(join(hub.tmp, '.run', workId, `${kind}.token`), 'utf8')
  const bearer = (token: string): Headers => ({ host: LOCAL, authorization: `Bearer ${token}` })

  beforeEach(() => {
    hub.register(definition('w1'))
    hub.register(definition('w2'))
    bridge = tokenOf('w1', 'bridge')
    hook = tokenOf('w1', 'hook')
  })

  test('종류가 맞는 토큰만 받고 어느 업무인지 돌려준다', () => {
    const verdict = (url: string, token: string, method = 'GET') => checkRequest(head(method, url, bearer(token)), deps)
    expect(verdict('/session', bridge)).toEqual({ ok: true, work: 'w1' })
    expect(verdict('/session?x=1', tokenOf('w2', 'bridge'))).toEqual({ ok: true, work: 'w2' })
    expect(verdict('/hooks/Stop', hook, 'POST')).toEqual({ ok: true, work: 'w1' })
    expect(verdict('/session', hook)).toMatchObject({ ok: false, status: 401 })
    expect(verdict('/hooks/Stop', bridge, 'POST')).toMatchObject({ ok: false, status: 401 })
    // 다른 경로를 여는 열쇠가 아니다.
    expect(checkRequest(head('GET', '/api/me', { ...web, authorization: `Bearer ${bridge}` }), deps)).toMatchObject({ status: 401 })
    expect(checkRequest(head('GET', '/ws', { ...web, authorization: `Bearer ${bridge}` }), deps)).toMatchObject({ status: 401 })
  })

  test('토큰이 없거나 모양이 다르면 401이고, 로그인 쿠키로는 열리지 않는다', () => {
    for (const [url, token] of [['/session', bridge], ['/hooks/Stop', hook]] as const) {
      const bad: Headers[] = [
        { host: LOCAL }, { host: LOCAL, cookie }, bearer(''), bearer('0'.repeat(64)), bearer(` ${token}`), bearer(`${token} `),
        { host: LOCAL, authorization: token }, { host: LOCAL, authorization: `Basic ${token}` },
        { host: LOCAL, authorization: [`Bearer ${token}`, `Bearer ${token}`] },
      ]
      for (const headers of bad) expect(status('POST', url, headers)).toBe(401)
      expect(status('POST', `${url}?token=${token}`, { host: LOCAL })).toBe(401)
    }
  })

  test.each<[string, Headers]>([
    ['Origin', { origin: `http://${LOCAL}` }], ['Origin null', { origin: 'null' }], ['빈 Origin', { origin: '' }], ['웹 주소의 Origin', { origin: ORIGIN }],
    ['X-Forwarded-For', { 'X-Forwarded-For': '127.0.0.1' }], ['모르는 X-Forwarded', { 'x-forwarded-any': '' }],
    ['Forwarded', { forwarded: 'for=127.0.0.1' }], ['Sec-Fetch-Site', { 'sec-fetch-site': 'none' }],
    ['웹 주소의 Host', { host: HOST }], ['localhost', { host: 'localhost:47801' }], ['다른 포트', { host: '127.0.0.1:1' }], ['Host 두 개', { host: [LOCAL, LOCAL] }],
  ])('토큰을 보기 전에 403: %s', (_name, extra) => {
    const check = vi.spyOn(hub.tokens, 'check')
    expect(status('GET', '/session', { ...bearer(bridge), ...extra })).toBe(403)
    expect(status('POST', '/hooks/Stop', { ...bearer(hook), ...extra })).toBe(403)
    expect(status('POST', '/hooks/Stop', { host: LOCAL, ...extra })).toBe(403)
    expect(check).not.toHaveBeenCalled()
  })

  test('다르게 적은 경로는 닫혀 있다', () => {
    for (const url of ['/session/', '/session/x', '/Session', '/%73ession', '/hooks', '/hooksx', '/HOOKS/Stop', '//hooks/Stop', `http://${LOCAL}/session`]) {
      expect(status('POST', url, bearer(url.toLowerCase().includes('hook') ? hook : bridge))).toBe(404)
    }
  })

  test('휴지통으로 옮기면 바로 401이고, 일시정지한 업무는 그대로 받는다', () => {
    hub.works.setStatus('w1', 'paused')
    expect(status('GET', '/session', bearer(bridge))).toBe('ok')
    hub.works.setStatus('w1', 'archived')
    hub.works.setStatus('w1', 'trashed')
    expect(status('GET', '/session', bearer(bridge))).toBe(401)
    expect(status('POST', '/hooks/Stop', bearer(hook))).toBe(401)
  })

  test('hook 경로의 처리하는 곳은 확인한 업무 id를 받고, 없으면 404다', async () => {
    app.post<{ Params: { event: string } }>('/hooks/:event', async (request) => ({ work: request.work, event: request.params.event, session: request.session ?? null }))
    const post = (url: string, headers: Headers) => inject({ method: 'POST', url, headers, payload: { work: 'w2' } })
    expect((await post('/hooks/Stop', bearer(hook))).json()).toEqual({ work: 'w1', event: 'Stop', session: null })
    expect((await post('/hooks/Stop', { host: LOCAL })).statusCode).toBe(401)
    expect((await post('/hooks/a/b', bearer(hook))).statusCode).toBe(404)
    expect((await get('/session', bearer(bridge))).statusCode).toBe(404)
  })

  test('활성화하다 토큰 파일을 못 쓰면 이유를 409로 답한다', async () => {
    hub.works.create(definition('w3'), {})
    mkdirSync(join(hub.tmp, '.run', 'w3', 'hook.token'), { recursive: true })
    writeFileSync(join(hub.tmp, '.run', 'w3', 'hook.token', 'x'), '')
    const res = await inject({ method: 'POST', url: '/api/works/w3/activate', headers: signedIn, payload: {} })
    expect([res.statusCode, res.json().error]).toEqual([409, expect.stringContaining('토큰')])
    expect(hub.works.summary('w3').status).toBe('draft')
  })

  test('거절은 이유마다 한 번만 남고, 헤더와 질의, 경로의 글자는 남지 않는다', async () => {
    const secret = 'f'.repeat(64)
    for (let i = 0; i < 20; i++) {
      await inject({ method: 'POST', url: `/hooks/path-secret${i}?q=query-secret`, headers: { ...bearer(secret), 'x-other': 'header-secret' }, payload: 'x' })
      await inject({ method: 'POST', url: '/hooks/%zz', headers: bearer(secret) })
      await inject({ method: 'POST', url: '/hooks/Stop', headers: { ...bearer(hook), origin: 'https://origin-secret' } })
      await inject({ method: 'POST', url: '/hooks/Stop', headers: { ...bearer(hook), host: 'host-secret' } })
      await get('/session', bearer(secret))
    }
    const lines = log.trim().split('\n').map((line) => JSON.parse(line).msg as string)
    expect(lines).toHaveLength(4)
    expect(lines.filter((msg) => msg.includes('/session'))).toHaveLength(1)
    for (const each of [secret, hook, bridge, '-secret']) expect(log).not.toContain(each)
  })

  test('받은 요청의 오류는 남지만 토큰은 남지 않는다', async () => {
    app.post('/hooks/:event', async () => {
      throw new Error('hook 오류')
    })
    expect((await inject({ method: 'POST', url: '/hooks/Stop', headers: bearer(hook), payload: {} })).statusCode).toBe(500)
    expect(log).toContain('hook 오류')
    expect(log).not.toContain(hook)
  })

  describe('연결 요청', () => {
    const seen: string[] = []
    const wss = new WebSocketServer({ noServer: true })

    async function listen(session?: ServerDeps['session']): Promise<number> {
      await app.close()
      app = buildServer({ ...deps, session })
      await app.listen({ host: '127.0.0.1', port: 0 })
      return (app.server.address() as { port: number }).port
    }
    /** 연결되면 101, 아니면 답의 상태. 답한 뒤 서버가 연결을 닫을 때까지 기다린다. */
    const shake = (port: number, path: string, headers: Record<string, string>, method = 'GET') =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest({
          host: '127.0.0.1', port, path, method, agent: false,
          headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers },
        })
        req.on('upgrade', (res, socket) => {
          socket.destroy()
          resolve(res.statusCode!)
        })
        req.on('response', (res) => {
          res.resume()
          res.socket.on('close', () => resolve(res.statusCode!))
        })
        req.on('error', reject)
        req.end()
      })
    const local = (port: number, token: string) => ({ host: `127.0.0.1:${port}`, authorization: `Bearer ${token}` })

    test('/session은 bridge 토큰으로만 처리하는 곳에 확인한 업무 id와 함께 넘어가고, /ws는 그대로다', async () => {
      const port = await listen((req, socket, first, workId) => {
        seen.push(workId)
        wss.handleUpgrade(req, socket, first, (ws) => ws.send(workId))
      })
      const ws = new WebSocket(`ws://127.0.0.1:${port}/session`, { headers: local(port, bridge) })
      expect(await new Promise((resolve, reject) => ws.on('message', (data) => resolve(String(data))).on('error', reject))).toBe('w1')
      ws.terminate()
      expect(await shake(port, '/session', local(port, hook))).toBe(401)
      expect(await shake(port, '/session', { host: `127.0.0.1:${port}`, cookie })).toBe(401)
      expect(await shake(port, '/session', { ...local(port, bridge), origin: ORIGIN })).toBe(403)
      expect(await shake(port, '/session', { ...local(port, bridge), 'x-forwarded-for': '127.0.0.1' })).toBe(403)
      expect(await shake(port, '/session', { ...local(port, bridge), host: HOST })).toBe(403)
      expect(await shake(port, '/session', local(port, bridge), 'POST')).toBe(405)
      expect(await shake(port, '/hooks/Stop', local(port, hook), 'POST')).toBe(404)
      expect(seen).toEqual(['w1'])
      expect(await shake(port, '/ws', { host: HOST, origin: ORIGIN, cookie })).toBe(101)
      expect(await shake(port, '/ws', { host: HOST, origin: ORIGIN, authorization: `Bearer ${bridge}` })).toBe(401)
      expect(seen).toHaveLength(1)
      for (const token of [bridge, hook]) expect(log).not.toContain(token)
    })

    test('처리하는 곳이 없으면 404로 닫고, 처리하다 난 오류는 내용 없는 500이다', async () => {
      let port = await listen()
      expect(await shake(port, '/session', local(port, bridge))).toBe(404)
      port = await listen(() => {
        throw new Error('처리 오류')
      })
      expect(await shake(port, '/session', local(port, bridge))).toBe(500)
      expect(log).toContain('처리 오류')
    })
  })
})
