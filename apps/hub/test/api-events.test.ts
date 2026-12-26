import { createHash } from 'node:crypto'
import { request } from 'node:http'
import { connect as connectTcp, type Socket } from 'node:net'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { SIGNED_OUT_CODE, type StreamMessage, streamMessageSchema } from '@hub/protocol'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { WebSocket } from 'ws'
import { appendEvent, type EventInput } from '../src/db/events.ts'
import { writeTx } from '../src/db/lease.ts'
import { type Api, COOKIE, headers, ORIGIN, setupApi } from './api-helpers.ts'

const MiB = 1024 * 1024
const PING_MS = 30_000

let api: Api
let port: number
const sockets: WebSocket[] = []

beforeEach(async () => {
  // 30초 간격 확인만 시험이 돌린다.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  api = setupApi()
  await api.app.listen({ host: '127.0.0.1', port: 0 })
  port = (api.app.server.address() as { port: number }).port
})
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate()
  await api.close()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function until(done: () => boolean): Promise<void> {
  const deadline = performance.now() + 10_000
  while (!done()) {
    if (performance.now() > deadline) throw new Error('기다리던 일이 일어나지 않았습니다')
    await setTimeout(2)
  }
}

interface Client {
  ws: WebSocket
  got: StreamMessage[]
  seqs: number[]
  code: number | undefined
}

/** 연결이 열릴 때까지 기다린다. */
async function open(query = '', cookie = COOKIE, options: { autoPong?: boolean } = {}): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, {
    ...options, headers: { host: headers.host, origin: ORIGIN, cookie: `__Host-hub=${cookie}` },
  })
  sockets.push(ws)
  const client: Client = { ws, got: [], seqs: [], code: undefined }
  ws.on('message', (data) => {
    const raw = JSON.parse(String(data)) as unknown
    const message = streamMessageSchema.parse(raw)
    expect(message).toEqual(raw)
    client.got.push(message)
    if (message.type === 'event') client.seqs.push(message.seq)
  })
  ws.on('close', (code) => (client.code = code))
  await new Promise<void>((resolve, reject) => {
    ws.on('open', resolve)
    ws.on('error', reject)
  })
  return client
}

const last = () => api.h.db.prepare('SELECT COALESCE(MAX(seq), 0) FROM events').pluck().get() as number
/** 한 커밋으로 이벤트를 남기고 마지막 번호를 돌려준다. */
function emit(count = 1, event: Partial<EventInput> = {}): number {
  writeTx(api.h.ctx, () => {
    for (let i = 0; i < count; i++) appendEvent(api.h.db, { type: 'test', payload: { i }, ...event }, 7)
  })
  return last()
}
const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i)
const received = (client: Client, seq: number) => until(() => client.seqs.at(-1)! >= seq)
const names = (client: Client) => client.got.map((m) => (m.type === 'event' ? m.event : m.type))

/** 다른 기기의 로그인 */
function otherLogin(expiresIn = 10_000_000_000): string {
  api.h.db.prepare("INSERT INTO auth_sessions (id, user_id, secret_hash, created_at, expires_at) VALUES ('s2', 'u', ?, 0, ?)")
    .run(createHash('sha256').update('other').digest('hex'), api.h.clock.now() + expiresIn)
  return 'other'
}

const UPGRADE = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' }

/** 연결 요청 하나와 그 답. 받아들여지면 101이다. */
function handshake(path: string, extra: Record<string, string> = headers, method = 'GET') {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { ...UPGRADE, ...extra }, agent: false })
    req.on('upgrade', (res, socket) => {
      socket.destroy()
      resolve({ status: res.statusCode!, headers: res.headers, body: '' })
    })
    req.on('response', (res) => {
      let body = ''
      res.setEncoding('utf8').on('data', (chunk) => (body += chunk)).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

/** Hub 쪽의 소켓. 보내기를 시작한 것부터 순서대로 모인다. */
function spySends() {
  const send = vi.spyOn(WebSocket.prototype, 'send')
  return { send, servers: () => [...new Set(send.mock.contexts as WebSocket[])] }
}

describe('연결 요청', () => {
  const { host, origin, cookie } = headers
  const evil = 'https://evil.example'

  test.each<[string, string, Record<string, string>, number]>([
    ['로그인 안 함', '/ws', { host, origin }, 401],
    ['틀린 쿠키', '/ws?after=0', { host, origin, cookie: '__Host-hub=x' }, 401],
    ['로그인하지 않으면 after가 틀려도 같은 답', '/ws?after=x', { host, origin }, 401],
    ['Origin 없음', '/ws', { host, cookie }, 403],
    ['다른 Origin', '/ws', { host, cookie, origin: evil }, 403],
    ['Origin null', '/ws', { host, cookie, origin: 'null' }, 403],
    ['다른 Host', '/ws', { host: 'evil.example', cookie, origin }, 403],
    ['숫자가 아닌 after', '/ws?after=x', headers, 400],
    ['빈 after', '/ws?after=', headers, 400],
    ['음수 after', '/ws?after=-1', headers, 400],
    ['소수 after', '/ws?after=1.5', headers, 400],
    ['after 두 개', '/ws?after=1&after=2', headers, 400],
    ['모르는 질의', '/ws?since=1', headers, 400],
    ['/ws 아래', '/ws/', headers, 404],
    ['다르게 적은 /ws', '/%77s', headers, 404],
    ['주소 전체', `${ORIGIN}/ws`, headers, 404],
    ['다른 경로', '/', headers, 404],
    ['로그인한 API 경로', '/api/me', headers, 404],
    ['로그인하지 않은 API 경로', '/api/me', { host, origin }, 401],
    ['밖에서 부른 내부 경로', '/internal/health', headers, 403],
    ['다른 프로토콜', '/ws', { ...headers, upgrade: 'h2c' }, 400],
    ['틀린 키', '/ws', { ...headers, 'sec-websocket-key': 'x' }, 400],
  ])('거절: %s', async (_name, path, extra, status) => {
    const res = await handshake(path, extra)
    expect(res.status).toBe(status)
    expect(res.headers).toMatchObject({
      'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', connection: 'close',
    })
    expect(JSON.parse(res.body)).toMatchObject({ error: expect.any(String) })
  })

  test('내부 경로와 GET이 아닌 요청으로도 연결되지 않는다', async () => {
    expect((await handshake('/internal/health', { host: `127.0.0.1:${port}` })).status).toBe(404)
    expect((await handshake('/ws', headers, 'POST')).status).toBe(405)
    expect((await handshake('/api/auth/login', { host, origin }, 'POST')).status).toBe(404)
  })

  test('맞는 요청은 압축 없이 연결된다', async () => {
    const res = await handshake('/ws', { ...headers, 'sec-websocket-extensions': 'permessage-deflate' })
    expect(res.status).toBe(101)
    expect(res.headers['sec-websocket-extensions']).toBeUndefined()
  })

  test('확인하다 오류가 나면 내용 없는 500이고 Hub는 계속 답한다', async () => {
    const check = vi.spyOn(api.deps.auth, 'check').mockImplementation(() => {
      throw new Error('secret-detail')
    })
    const res = await handshake('/ws')
    expect(res.status).toBe(500)
    expect(res.body).toContain('내부 오류')
    expect(res.body).not.toContain('secret')
    check.mockRestore()
    expect((await handshake('/ws')).status).toBe(101)
  })

  test('요청하다 끊은 연결은 Hub에 영향이 없다', async () => {
    for (let i = 0; i < 5; i++) {
      await new Promise<void>((resolve) => {
        const socket = connectTcp(port, '127.0.0.1', () => {
          const lines = Object.entries({ ...headers, ...UPGRADE }).map(([name, value]) => `${name}: ${value}`)
          socket.write(['GET /ws?after=0 HTTP/1.1', ...lines, '', ''].join('\r\n'))
          socket.resetAndDestroy()
        })
        socket.on('close', () => resolve())
        socket.on('error', () => {})
      })
    }
    emit()
    expect((await handshake('/ws')).status).toBe(101)
  })

  test('연결은 20개까지이고, 하나가 끊기면 다시 받는다', async () => {
    const clients = await Promise.all(range(1, 20).map(() => open()))
    const res = await handshake('/ws')
    expect([res.status, res.headers['retry-after']]).toEqual([503, '30'])
    clients[0]!.ws.close()
    let status = 0
    void (async () => {
      while (status !== 101) status = (await handshake('/ws')).status
    })()
    await until(() => status === 101)
  })
})

describe('이어받기', () => {
  test('after가 없으면 지금부터 보낸다', async () => {
    emit(3)
    const client = await open()
    const seq = emit(1, { type: 'now', workId: 'w', runId: 'r', payload: { a: ['값'] } })
    await received(client, seq)
    expect(client.got).toEqual([{ type: 'event', seq, event: 'now', workId: 'w', runId: 'r', payload: { a: ['값'] }, at: 7 }])
  })

  test('끊긴 사이의 2,500건과 받는 동안 생긴 것을 빠짐과 중복 없이 순서대로 받는다', async () => {
    const first = await open()
    const from = emit(2)
    await received(first, from)
    first.ws.close()
    await until(() => first.code !== undefined)
    emit(2500)

    const client = await open(`?after=${from}`)
    // 받는 동안 여러 번 나눠 쓴다.
    while (client.seqs.length < 2500) {
      emit(3)
      await setImmediate()
    }
    const end = emit()
    await received(client, end)
    expect(end).toBeGreaterThan(from + 2501)
    expect(client.seqs).toEqual(range(from + 1, end))
  })

  test('after가 마지막 번호면 다음 것부터, 0이면 처음부터 보낸다', async () => {
    const seq = emit(5)
    const [next, all] = await Promise.all([open(`?after=${seq}`), open('?after=0')])
    const end = emit()
    await Promise.all([received(next, end), received(all, end)])
    expect(next.seqs).toEqual([end])
    expect(all.seqs).toEqual(range(1, end))
  })

  test.each(['', '99999999999999999999'])('after가 마지막 번호보다 크면 reset을 보내고 지금부터 이어 간다 %s', async (digits) => {
    const seq = emit(5)
    const client = await open(`?after=${seq + 1}${digits}`)
    await until(() => client.got.length === 1)
    const end = emit()
    await received(client, end)
    expect(names(client)).toEqual(['reset', 'test'])
    expect(client.seqs).toEqual([end])
  })

  test('10,000건까지는 다시 보내고, 더 밀렸으면 reset을 보내고 지금부터 이어 간다', async () => {
    const end = emit(10_001)
    const [replayed, skipped] = await Promise.all([open(`?after=${end - 10_000}`), open(`?after=${end - 10_001}`)])
    const now = emit()
    await Promise.all([received(replayed, now), received(skipped, now)])
    expect(replayed.seqs).toEqual(range(end - 9_999, now))
    expect(names(skipped)).toEqual(['reset', 'test'])
    expect(skipped.seqs).toEqual([now])
  })

  test('되돌린 트랜잭션의 이벤트는 나가지 않는다', async () => {
    const client = await open()
    expect(() => writeTx(api.h.ctx, () => {
      appendEvent(api.h.db, { type: 'undone' }, 0)
      throw new Error('되돌림')
    })).toThrow('되돌림')
    await received(client, emit())
    expect(names(client)).toEqual(['test'])
  })

  test('업무가 쓴 것이 나가고, 끊긴 로그인에는 끊겼다는 이벤트도 보내지 않는다', async () => {
    const client = await open()
    expect((await api.post('/api/projects', { id: 'q', name: '새 프로젝트' })).statusCode).toBe(201)
    await until(() => client.got.length > 0)
    api.h.works.create('{ id: w, name: 업무, project: q, type: document, lifetime: once, dataPolicy: external_ok, steps: [{ id: a, kind: script, run: a.py }] }', {
      'scripts/a.py': '1',
    })
    await until(() => client.got.length > 1)
    api.deps.auth.logout('s')
    await until(() => client.code !== undefined)
    // 로그아웃 경로를 거치지 않고 끊긴 로그인에는 그 뒤의 이벤트를 보내지 않는다.
    expect(names(client)).toEqual(['projects.created', 'works.created'])
    expect(client.code).toBe(4401)
  })

  test('커밋마다 읽지 않고 한 번에 모아 읽는다', async () => {
    const client = await open()
    await received(client, emit())
    const check = vi.spyOn(api.deps.auth, 'check')
    for (let i = 0; i < 50; i++) emit()
    await received(client, last())
    expect(client.seqs).toHaveLength(51)
    expect(check.mock.calls.length).toBeLessThanOrEqual(2)
  })
})

describe('영구 삭제한 업무', () => {
  const yaml = (id: string) =>
    `{ id: ${id}, name: 업무, project: p, type: document, lifetime: once, dataPolicy: external_ok, steps: [{ id: a, kind: script, run: a.py }] }`
  const shown = (client: Client) => client.got.flatMap((m) => (m.type === 'event' ? [[m.seq, m.event, m.workId, m.runId, m.payload]] : []))

  test('다시 보낼 때 내용은 빼고 번호와 이름, id는 보낸다', async () => {
    api.h.works.create(yaml('gone'), { 'scripts/a.py': '1' })
    api.h.works.create(yaml('kept'), { 'scripts/a.py': '1' })
    const from = last()
    emit(1, { type: 'secret', workId: 'gone', runId: 'r', payload: { reason: '비밀' } })
    emit(1, { type: 'open', workId: 'kept', payload: { reason: '보임' } })
    api.h.works.setStatus('gone', 'trashed')
    await api.h.works.purge('gone')
    const end = emit(1, { type: 'none' })

    const client = await open(`?after=${from}`)
    await received(client, end)
    expect(client.seqs).toEqual(range(from + 1, end))
    expect(shown(client).slice(0, 2)).toEqual([[from + 1, 'secret', 'gone', 'r', null], [from + 2, 'open', 'kept', null, { reason: '보임' }]])
    expect(shown(client).filter(([, , workId, , payload]) => workId === 'gone' && payload !== null)).toEqual([])
    expect(names(client)).toContain('works.purged')
  })

  test('삭제하기 전에 커밋했어도 보내기 전이면 내용을 뺀다', async () => {
    api.h.works.create(yaml('gone'), { 'scripts/a.py': '1' })
    api.h.works.setStatus('gone', 'trashed')
    const client = await open()
    const seq = emit(1, { workId: 'gone', payload: { reason: '비밀' } })
    // purge는 첫 await 전에 삭제 표시를 커밋하므로 위의 이벤트는 아직 나가지 않았다.
    await api.h.works.purge('gone')
    await received(client, seq + 1)
    expect(shown(client).slice(0, 2)).toEqual([[seq, 'test', 'gone', null, null], [seq + 1, 'works.purged', 'gone', null, null]])
  })
})

describe('느린 연결', () => {
  test('읽지 않는 연결은 1 MiB 근처에서 멈추고, 다른 연결은 바로 받으며, 다시 읽으면 빠짐없이 이어진다', async () => {
    const { send, servers } = spySends()
    const slow = await open('?after=0')
    await received(slow, emit())
    const [server] = servers() as [WebSocket]
    slow.ws.pause()
    const text = 'x'.repeat(64 * 1024)
    let end = 0
    // 운영체제의 버퍼도 채운다.
    for (let i = 0; i < 50; i++) end = emit(10, { payload: { text } })

    const fast = await open(`?after=${end - 1}`)
    await received(fast, end)
    // 운영체제가 쌓인 것을 조금 더 가져갈 수 있어 1 MiB보다 줄어 있기도 한다.
    const bounded = () => {
      expect(server.bufferedAmount).toBeGreaterThan(MiB / 2)
      expect(server.bufferedAmount).toBeLessThan(MiB + 2 * text.length)
    }
    await until(() => server.bufferedAmount > MiB / 2)
    bounded()

    // 멈춘 동안 더 쌓지 않는다.
    end = emit(100, { payload: { text } })
    await received(fast, end)
    bounded()
    expect(send.mock.contexts.filter((ws) => ws === server).length).toBeLessThan(end)

    slow.ws.resume()
    await received(slow, end)
    expect(slow.seqs).toEqual(range(1, end))
    await received(slow, emit())
  })

  test('많이 밀린 연결이 있어도 200건마다 다른 일을 하고 다른 연결에 차례를 준다', async () => {
    const { send, servers } = spySends()
    emit(5000)
    // 다른 일이 한 번 돌 때마다 그사이에 보낸 수를 잰다.
    let most = 0
    let running = true
    const turns = (async () => {
      while (running) {
        const before = send.mock.calls.length
        await setImmediate()
        most = Math.max(most, send.mock.calls.length - before)
      }
    })()
    const [a, b] = await Promise.all([open('?after=0'), open('?after=0')])
    await Promise.all([received(a, 5000), received(b, 5000)])
    running = false
    await turns
    expect(most).toBe(200)
    // 나중에 온 연결도 앞의 연결이 끝나기 전에 받기 시작한다.
    const [first, second] = servers() as [WebSocket, WebSocket]
    const { contexts } = send.mock
    expect(contexts.indexOf(second)).toBeLessThan(contexts.lastIndexOf(first))
  })
})

describe('끊기', () => {
  test('로그아웃하면 그 로그인의 연결만 4401로 바로 끊긴다', async () => {
    const [mine, mine2, other] = await Promise.all([open(), open(), open('', otherLogin())])
    expect((await api.post('/api/auth/logout')).statusCode).toBe(204)
    await until(() => mine.code !== undefined && mine2.code !== undefined)
    expect([mine.code, mine2.code, SIGNED_OUT_CODE]).toEqual([4401, 4401, 4401])
    await received(other, emit())
    expect(names(other)).toEqual(['auth.logged_out', 'test'])
    expect(other.code).toBeUndefined()
    expect(mine.got).toEqual([])
    expect((await handshake('/ws')).status).toBe(401)
  })

  test('읽지 않아 보내기를 멈춘 연결도 로그아웃하면 끊는다', async () => {
    const { servers } = spySends()
    const client = await open()
    client.ws.pause()
    emit(200, { payload: { text: 'x'.repeat(64 * 1024) } })
    await until(() => servers().length === 1 && servers()[0]!.bufferedAmount > MiB / 2)
    expect((await api.post('/api/auth/logout')).statusCode).toBe(204)
    expect(servers()[0]!.readyState).toBe(WebSocket.CLOSING)
  })

  test('로그인 기한이 지나면 다음 확인 때 끊긴다', async () => {
    const [brief, other] = await Promise.all([open('', otherLogin(1000)), open()])
    api.h.clock.advance(1000)
    vi.advanceTimersByTime(PING_MS)
    await until(() => brief.code !== undefined)
    expect(brief.code).toBe(4401)
    expect(other.code).toBeUndefined()
  })

  test('기한이 지난 뒤에 생긴 이벤트는 보내지 않고 끊는다', async () => {
    const client = await open('', otherLogin(1000))
    api.h.clock.advance(1000)
    emit()
    await until(() => client.code !== undefined)
    expect([client.code, client.got]).toEqual([4401, []])
  })

  test('답이 없는 연결은 두 번째 확인에서 정리하고, 답한 연결은 둔다', async () => {
    const [dead, live] = await Promise.all([open('', COOKIE, { autoPong: false }), open()])
    let pongs = 0
    live.ws.on('ping', () => pongs++)
    for (let i = 1; i <= 3; i++) {
      vi.advanceTimersByTime(PING_MS)
      if (i === 1) expect(dead.code).toBeUndefined()
      await until(() => pongs === i)
      // ping의 답이 Hub에 닿은 뒤에 다음 확인을 한다. 같은 연결의 답은 순서대로 온다.
      const answered = new Promise((resolve) => live.ws.once('pong', resolve))
      live.ws.ping()
      await answered
    }
    await until(() => dead.code !== undefined)
    expect(dead.code).toBe(1006)
    expect(live.code).toBeUndefined()
    await received(live, emit())
  })

  test('작은 메시지는 무시하고, 1 KiB보다 큰 메시지를 보내면 끊는다', async () => {
    const [client, other] = await Promise.all([open(), open()])
    client.ws.send('x'.repeat(1024))
    await received(client, emit())
    client.ws.send('x'.repeat(1025))
    await until(() => client.code !== undefined)
    expect(client.code).toBe(1009)
    await received(other, emit())
  })

  test('보내다 난 오류는 그 연결만 1011로 끊고 커밋에는 영향이 없다', async () => {
    const [client, other] = await Promise.all([open(), open('', otherLogin())])
    const real = api.deps.auth.check.bind(api.deps.auth)
    vi.spyOn(api.deps.auth, 'check').mockImplementation((cookie) => {
      if (cookie === COOKIE) throw new Error('디스크 오류')
      return real(cookie)
    })
    const seq = emit()
    await until(() => client.code !== undefined)
    expect(client.code).toBe(1011)
    await received(other, seq)
  })

  test('서버를 닫으면 열려 있거나 읽지 않는 연결이 있어도 끝난다', async () => {
    const [client, stuck] = await Promise.all([open(), open()])
    stuck.ws.pause()
    emit(100, { payload: { text: 'x'.repeat(64 * 1024) } })
    await received(client, last())
    await api.app.close()
    await until(() => client.code !== undefined)
    expect(client.code).toBe(1001)
    // 닫은 뒤의 커밋도 문제가 없다.
    emit()
  })

  const upgradeLines = Object.entries({ ...headers, ...UPGRADE }).map(([name, value]) => `${name}: ${value}`).join('\r\n')
  test.each<[string, string]>([
    ['다 보내지 않은 연결 요청', `GET /ws HTTP/1.1\r\n${upgradeLines}\r\n`],
    ['다 보내지 않은 보통 요청', 'GET /api/me HTTP/1.1\r\nhost: x\r\n'],
    ['본문을 다 보내지 않은 로그인', `POST /api/auth/login HTTP/1.1\r\nhost: ${headers.host}\r\norigin: ${ORIGIN}\r\ncontent-type: application/json\r\ncontent-length: 9\r\n\r\n{`],
    ['아무것도 보내지 않은 연결', ''],
  ])('서버를 닫으면 끝나지 않는 요청이 있어도 끝난다: %s', async (_name, text) => {
    const accepted = new Promise<Socket>((resolve) => api.app.server.once('connection', resolve))
    const client = connectTcp(port, '127.0.0.1', () => void client.write(text))
    client.on('error', () => {})
    const gone = new Promise((resolve) => client.on('close', resolve))
    try {
      const server = await accepted
      await until(() => server.bytesRead === Buffer.byteLength(text))
      await api.app.close()
      await gone
    } finally {
      client.destroy()
    }
  })

  test('서버를 닫는 동안 끝난 요청은 답을 받고, 남은 기한을 기다리지 않는다', async () => {
    const work = Promise.withResolvers<{ problems: [] }>()
    const ready = vi.spyOn(api.deps, 'ready').mockReturnValue(work.promise)
    const [set, clear] = [vi.spyOn(globalThis, 'setTimeout'), vi.spyOn(globalThis, 'clearTimeout')]
    const answer = new Promise<number>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path: '/internal/ready', agent: false }, (res) => {
        res.resume().on('end', () => resolve(res.statusCode!))
      }).on('error', reject).end()
    })
    await until(() => ready.mock.calls.length === 1)
    const closing = api.app.close()
    const graces = () => set.mock.results.filter((_, i) => set.mock.calls[i]![1] === 2000).map((r) => r.value)
    await until(() => graces().length === 1)
    work.resolve({ problems: [] })
    expect(await answer).toBe(200)
    await closing
    expect(clear.mock.calls.flat()).toContain(graces()[0])
  })
})
