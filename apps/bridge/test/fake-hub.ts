// Hub의 /session을 대신한다. 받은 것을 모두 남기고, 답은 시험이 정한다.
import type { AddressInfo } from 'node:net'
import { setTimeout } from 'node:timers/promises'
import { type BridgeMessage, bridgeMessageSchema, type HubMessage } from '@hub/protocol'
import { type WebSocket, WebSocketServer } from 'ws'

export type Hello = Extract<BridgeMessage, { type: 'hello' }>
export type Call = Extract<BridgeMessage, { type: 'call' }>
export type Ask = Extract<BridgeMessage, { type: 'permission_request' }>

/** 조건이 될 때까지 되풀이해 본다. */
export async function until<T>(what: string, look: () => T, ms = 10_000): Promise<Exclude<T, false | null | undefined>> {
  const end = Date.now() + ms
  for (;;) {
    const seen = look()
    if (seen) return seen as Exclude<T, false | null | undefined>
    if (Date.now() > end) throw new Error(`제한 시간 안에 이루어지지 않았다: ${what}`)
    await setTimeout(10)
  }
}

export interface Conn {
  ws: WebSocket
  got: BridgeMessage[]
  /** 연결이 끊긴 코드 */
  code?: number
}

export class FakeHub {
  readonly conns: Conn[] = []
  /** 거절한 연결 요청이 가져온 토큰 */
  readonly refused: string[] = []
  token: string
  /** hello에 답하는 코드. 있으면 연결을 닫는다. */
  onHello: () => number | undefined = () => undefined
  /** 도구 호출의 답. undefined면 답하지 않는다. */
  onCall: (call: Call, conn: Conn) => { ok: boolean; text: string } | undefined = () => ({ ok: true, text: '받았습니다' })
  private server: WebSocketServer | undefined
  private at = 0

  constructor(token: string) {
    this.token = token
  }

  get url(): string {
    return `ws://127.0.0.1:${this.at}/session`
  }

  /** 껐다 켜도 같은 포트를 쓴다. */
  async start(): Promise<this> {
    const server = new WebSocketServer({
      host: '127.0.0.1', port: this.at,
      verifyClient: ({ req }, done) => {
        const given = req.headers.authorization ?? ''
        if (given === `Bearer ${this.token}`) return done(true)
        this.refused.push(given)
        done(false, 401)
      },
    })
    this.server = server
    server.on('connection', (ws) => {
      const conn: Conn = { ws, got: [] }
      this.conns.push(conn)
      ws.on('error', () => {})
      ws.on('close', (code) => (conn.code = code))
      ws.on('message', (data) => {
        const raw = JSON.parse(String(data)) as unknown
        const message = bridgeMessageSchema.parse(raw)
        conn.got.push(message)
        if (message.type === 'hello') {
          const code = this.onHello()
          if (code !== undefined) ws.close(code)
        } else if (message.type === 'call' && ws.readyState === ws.OPEN) {
          const result = this.onCall(message, conn)
          if (result) this.send({ type: 'result', id: message.id, ...result }, conn)
        }
      })
    })
    await new Promise((resolve, reject) => void server.once('listening', () => resolve(undefined)).once('error', reject))
    this.at = (server.address() as AddressInfo).port
    return this
  }

  /** 죽은 것처럼 모든 연결을 끊고 포트를 닫는다. */
  async stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (!server) return
    for (const ws of server.clients) ws.terminate()
    await new Promise((resolve) => server.close(resolve))
  }

  send(message: HubMessage | object, conn = this.conns.at(-1)!): void {
    conn.ws.send(JSON.stringify(message))
  }

  get got(): BridgeMessage[] {
    return this.conns.flatMap((c) => c.got)
  }
  get hellos(): Hello[] {
    return this.got.filter((m) => m.type === 'hello')
  }
  get calls(): Call[] {
    return this.got.filter((m) => m.type === 'call')
  }
  get asks(): Ask[] {
    return this.got.filter((m) => m.type === 'permission_request')
  }

  /** times번째 hello까지 왔다. */
  joined(times = 1): Promise<Hello> {
    return until(`hello ${times}번`, () => this.hellos[times - 1])
  }
}
