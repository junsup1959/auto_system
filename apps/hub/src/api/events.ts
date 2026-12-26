// 실시간 이벤트(/ws). 연결마다 어디까지 보냈는지만 기억하고 events 테이블을 읽어 보낸다.
// 끊긴 구간을 다시 보내는 것과 새 이벤트를 보내는 것이 같은 코드라 그 사이에 빠지거나 겹치는 것이 없다.
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { SIGNED_OUT_CODE, type StreamMessage } from '@hub/protocol'
import type { FastifyInstance } from 'fastify'
import { type ServerOptions, WebSocket, WebSocketServer } from 'ws'
import { lastSeq, visibleEventsAfter } from '../db/events.ts'
import { answerSocket, checkRequest, sessionOf, TAKEN_OVER } from './boundary.ts'
import type { ServerDeps } from './server.ts'

/** 한 번에 읽는 수. 이만큼 보낼 때마다 다른 일과 다른 연결에 차례를 준다. */
const BATCH = 200
/** 받는 쪽이 읽지 않아 쌓인 것이 이만큼이면 멈춘다. */
const MAX_BUFFERED = 1024 * 1024
/** 이보다 많이 밀렸으면 다시 보내지 않고 reset을 보낸다. snapshot 하나를 읽는 것이 빠르다. */
const MAX_REPLAY = 10_000
/** 사용자는 1명이다. 기기마다 창을 여러 개 열어도 남고, 모두 멈춰도 쌓이는 것은 20 MiB쯤이다. */
const MAX_CLIENTS = 20
const PING_MS = 30_000
/** 끊겠다고 알린 뒤나 서버를 닫기 시작한 뒤 기다리는 시간. 지나면 연결을 없앤다. */
export const CLOSE_MS = 2000

interface Client {
  ws: WebSocket
  sessionId: string
  /** 여기까지 보냈다. */
  cursor: number
  /** 보낼 것이 가득 차 받는 쪽이 읽기를 기다린다. */
  stalled: boolean
  /** 지난 확인 뒤에 답했다. */
  alive: boolean
  signedIn(): boolean
}

/** 읽을 수 없으면 null, 없으면 undefined */
function parseAfter(url: string): number | undefined | null {
  const [entry, ...more] = new URLSearchParams(url.split('?').slice(1).join('?'))
  if (!entry) return undefined
  return more.length === 0 && entry[0] === 'after' && /^[0-9]+$/.test(entry[1]) ? Number(entry[1]) : null
}

export function attachEvents(app: FastifyInstance, deps: ServerDeps): {
  /** 커밋한 뒤에 부른다. 읽고 보내는 것은 나중에 한다. */
  notify(): void
  dropSession(sessionId: string): void
  close(): void
} {
  const { db } = deps.ctx
  // closeTimeout은 @types/ws에 아직 없다.
  const options: ServerOptions & { closeTimeout: number } = {
    noServer: true, clientTracking: false, perMessageDeflate: false, maxPayload: 1024, closeTimeout: CLOSE_MS,
  }
  const wss = new WebSocketServer(options)
  const clients = new Set<Client>()
  /** 보낼 것이 있을 수 있는 연결. 앞에서부터 한 번에 하나씩 보낸다. */
  const queue = new Set<Client>()
  let scheduled = false
  let closed = false

  const send = (client: Client, message: StreamMessage) => client.ws.send(JSON.stringify(message))

  function enqueue(client: Client): void {
    queue.add(client)
    if (scheduled) return
    scheduled = true
    setImmediate(turn)
  }

  function turn(): void {
    scheduled = false
    const [client] = queue
    if (!client) return
    queue.delete(client)
    try {
      if (sendBatch(client)) queue.add(client)
    } catch (error) {
      app.log.error({ err: error }, '이벤트를 보내지 못했습니다')
      client.ws.close(1011)
    }
    const [next] = queue
    if (next) enqueue(next)
  }

  /** 더 보낼 것이 있을 수 있으면 true */
  function sendBatch(client: Client): boolean {
    const { ws } = client
    if (ws.readyState !== WebSocket.OPEN) return false
    if (!client.signedIn()) {
      ws.close(SIGNED_OUT_CODE)
      return false
    }
    if (client.stalled) return false
    let read = 0
    for (const e of visibleEventsAfter(db, client.cursor, BATCH)) {
      send(client, {
        type: 'event', seq: e.seq, event: e.type, workId: e.work_id, runId: e.run_id,
        payload: e.payload === null ? null : JSON.parse(e.payload), at: e.created_at,
      })
      client.cursor = e.seq
      read++
      if (ws.bufferedAmount >= MAX_BUFFERED) {
        client.stalled = true
        return false
      }
    }
    return read === BATCH
  }

  function start(client: Client, socket: Duplex, reset: boolean): void {
    const { ws } = client
    clients.add(client)
    ws.on('close', () => {
      clients.delete(client)
      queue.delete(client)
    })
    ws.on('pong', () => void (client.alive = true))
    // 너무 큰 메시지나 끊긴 연결이다. ws가 연결을 닫는다. 받은 메시지는 읽지 않는다.
    ws.on('error', () => {})
    socket.on('drain', () => {
      if (!client.stalled) return
      client.stalled = false
      enqueue(client)
    })
    if (reset) send(client, { type: 'reset' })
    enqueue(client)
  }

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const verdict = checkRequest(req, deps)
    if (!verdict.ok) return answerSocket(socket, verdict.status, verdict.error)
    if (deps.lost?.()) return answerSocket(socket, 503, TAKEN_OVER, { 'retry-after': '30' })
    const url = req.url ?? ''
    // 표를 통과했어도 여기서 열 수 있는 것은 /ws뿐이다. /ws는 로그인해야 통과한다.
    if (url.split('?', 1)[0] !== '/ws' || !verdict.session) return answerSocket(socket, 404, '없는 주소입니다')
    if (req.method !== 'GET') return answerSocket(socket, 405, 'GET만 받습니다', { allow: 'GET' })
    const after = parseAfter(url)
    if (after === null) return answerSocket(socket, 400, '질의는 after=<숫자>만 쓸 수 있습니다')
    if (closed || clients.size >= MAX_CLIENTS) {
      return answerSocket(socket, 503, closed ? 'Hub를 닫는 중입니다' : '연결이 너무 많습니다', { 'retry-after': '30' })
    }
    // 101을 보낸 뒤에는 오류를 답할 수 없으므로 DB를 먼저 읽는다. start까지 await가 없어 그사이에 생기는 이벤트는 없다.
    const last = lastSeq(db)
    // 마지막보다 크면 DB를 되돌린 것이다. 그 번호부터 이어 보내면 새로 쓴 것을 건너뛴다.
    const reset = after !== undefined && (after > last || last - after > MAX_REPLAY)
    const cursor = reset ? last : (after ?? last)
    const { sessionId } = verdict.session
    const asked = { rawHeaders: req.rawHeaders, socket: {} }
    const signedIn = () => sessionOf(asked, deps.auth) !== undefined
    wss.handleUpgrade(req, socket, head, (ws) => start({ ws, sessionId, cursor, stalled: false, alive: true, signedIn }, socket, reset))
  }

  // ws가 스스로 답하면 답의 모양이 달라진다.
  wss.on('wsClientError', (_error, socket) => answerSocket(socket, 400, 'WebSocket 연결 요청이 아닙니다', { 'sec-websocket-version': '13' }))
  app.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Node는 여기서 넘긴 소켓의 오류를 더는 받지 않는다. 받는 곳이 없으면 Hub가 꺼진다.
    socket.on('error', () => {})
    try {
      upgrade(req, socket, head)
    } catch (error) {
      const reqId = randomUUID()
      app.log.error({ err: error, reqId }, '연결 요청을 처리하지 못했습니다')
      answerSocket(socket, 500, `내부 오류입니다 (요청 번호 ${reqId})`)
    }
  })

  const timer = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) {
        client.ws.terminate()
        continue
      }
      client.alive = false
      client.ws.ping()
      // 이벤트가 없어도 로그인을 다시 확인한다.
      enqueue(client)
    }
  }, PING_MS)
  timer.unref()

  return {
    notify() {
      for (const client of clients) if (!client.stalled) enqueue(client)
    },
    dropSession(sessionId) {
      for (const client of clients) if (client.sessionId === sessionId) client.ws.close(SIGNED_OUT_CODE)
    },
    close() {
      closed = true
      clearInterval(timer)
      queue.clear()
      for (const client of clients) client.ws.close(1001)
    },
  }
}
