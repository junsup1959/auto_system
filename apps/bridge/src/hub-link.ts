// Hub와의 연결 하나. 끊기면 다시 연결하고, 답을 받지 못한 요청은 붙잡아 두었다가 같은 id로 다시 보낸다(9.2).
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { type BridgeMessage, type HubMessage, hubMessageSchema, SESSION_CLOSE, SESSION_PROTOCOL, type ToolName } from '@hub/protocol'
import { WebSocket } from 'ws'
import { kindOf, type Log } from './log.ts'

/** 답이 없는 요청을 붙잡아 두는 시간. 60초는 9.2, 다시 연결하는 간격은 자체 결정이다. */
const HOLD_MS = 60_000
const MIN_DELAY_MS = 250
const MAX_DELAY_MS = 3000
/** 다시 연결해도 나아지지 않을 이유일 때의 간격 */
const SLOW_DELAY_MS = 30_000
/** 종류(도구 호출, 승인 요청)마다 붙잡아 두는 수 */
const MAX_HELD = 200
/** Hub는 이보다 큰 메시지에 연결을 끊는다. */
const MAX_MESSAGE = 1024 * 1024
/** ws가 스스로 붙이는 코드. 받는 쪽의 한도를 넘었다. */
const TOO_BIG = 1009
/** 이 개정판부터는 채널이 등록되지 않는다(9.2). */
const NO_CHANNEL_REVISION = '2026-07-28'

const TAKEN = '다른 세션이 이 업무를 맡고 있다. 이 세션에서는 이 업무를 하지 말고 사용자에게 알린다'
const WRONG_PROTOCOL = '이 세션의 bridge와 Hub의 버전이 맞지 않는다. 사용자에게 세션을 다시 열라고 알린다'
const OUTDATED = '이 창을 연 뒤에 업무의 토큰이 바뀌어 이 창에서는 이 업무를 할 수 없다. 사용자에게 이 창을 닫고 scripts/start-work.ps1로 다시 열라고 알린다'
/** 이미 한 번 보낸 요청에 덧붙인다. */
const MAYBE_DONE = '. 앞서 보낸 이 요청이 처리됐는지 알 수 없다'
const UNREADABLE = 'Hub가 이 요청을 읽지 못했다. 같은 내용으로 다시 부르지 말고 사용자에게 알린다'
const CANCELLED = '취소한 호출이다'
const TOO_MANY = '답을 기다리는 요청이 너무 많다. 잠시 뒤에 다시 부른다'
const TOO_LARGE = '내용이 1MB를 넘어 보낼 수 없다. 긴 내용은 파일에 쓰고 줄여서 다시 부른다'

export interface Answer {
  ok: boolean
  text: string
}
type Meta = Extract<HubMessage, { type: 'message' }>['meta']
type Permission = Omit<Extract<BridgeMessage, { type: 'permission_request' }>, 'type' | 'id'>

interface Held {
  type: 'call' | 'permission_request'
  frame: string
  /** 승인 요청에만 있다. 판정이 오면 더 보내지 않는다. */
  requestId?: string | undefined
  /** 마지막으로 보낸 연결 */
  sentOn?: WebSocket
  timer: NodeJS.Timeout
  settle(answer: Answer): void
}

export interface LinkOptions {
  url: string
  tokenFile: string
  sessionId: string
  windowId: string
  /** 창을 열 때 받은 hook 토큰의 해시 */
  hookTokenHash: string
  log: Log
  onMessage(content: string, meta: Meta): void
  onVerdict(requestId: string, behavior: 'allow' | 'deny'): void
  /** 시험만 줄인다. */
  holdMs?: number
  minDelayMs?: number
  maxDelayMs?: number
  slowDelayMs?: number
}

export class HubLink {
  private readonly opts: Required<LinkOptions>
  private readonly instanceId = randomUUID()
  private readonly held = new Map<string, Held>()
  private revision: string | undefined
  /** 지금 열려 있는 연결 */
  private socket: WebSocket | undefined
  /** 기다려도 되지 않을 이유. 있으면 요청에 바로 이것으로 답한다. */
  private refusal: string | undefined
  private delay: number
  private retry: NodeJS.Timeout | undefined
  /** 마지막으로 남긴 상태. 되풀이되는 같은 실패는 한 번만 남긴다. */
  private lastState: string | undefined
  private closed = false

  constructor(opts: LinkOptions) {
    this.opts = { holdMs: HOLD_MS, minDelayMs: MIN_DELAY_MS, maxDelayMs: MAX_DELAY_MS, slowDelayMs: SLOW_DELAY_MS, ...opts }
    this.delay = this.opts.minDelayMs
  }

  /** MCP 초기화가 끝난 뒤에 부른다. 그 전에 넘긴 채널 메시지는 버려질 수 있다. */
  start(revision: string): void {
    if (this.revision !== undefined) return
    this.revision = revision
    if (revision >= NO_CHANNEL_REVISION) {
      this.opts.log('revision_unusable', { revision })
      this.refuse(`MCP 개정판 ${revision}에서는 채널을 쓸 수 없어 Hub에 연결하지 않았다. 사용자에게 알린다`)
      return
    }
    this.connect()
  }

  /** 답이 올 때까지, 길어도 holdMs까지 기다린다. */
  call(tool: ToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<Answer> {
    return new Promise((resolve) => {
      const id = this.hold({ type: 'call', id: randomUUID(), tool, args }, { tool }, resolve)
      signal?.addEventListener('abort', () => this.settle(id, { ok: false, text: CANCELLED }), { once: true })
    })
  }

  /** 도구 승인 요청. 판정은 onVerdict로 온다. 전하지 못해도 사용자는 터미널에서 답할 수 있어 남기기만 한다. */
  ask(permission: Permission): void {
    const { requestId, toolName } = permission
    this.hold({ type: 'permission_request', id: randomUUID(), ...permission }, { request_id: requestId, tool: toolName }, () => {})
  }

  /** 다시 연결하지 않는다. */
  close(): void {
    this.closed = true
    clearTimeout(this.retry)
    for (const { timer } of this.held.values()) clearTimeout(timer)
    this.socket?.terminate()
  }

  get waiting(): number {
    return this.held.size
  }

  // 요청

  private hold(message: Exclude<BridgeMessage, { type: 'hello' }>, about: object, resolve: (answer: Answer) => void): string {
    const { id, type } = message
    const { holdMs, log } = this.opts
    const frame = JSON.stringify(message)
    const refuse = (event: string, text: string): string => {
      log(event, { type, ...about })
      resolve({ ok: false, text })
      return id
    }
    if (this.refusal !== undefined) return refuse('request_refused', this.refusal)
    if (Buffer.byteLength(frame) > MAX_MESSAGE) return refuse('request_too_large', TOO_LARGE)
    if ([...this.held.values()].filter((h) => h.type === type).length >= MAX_HELD) return refuse('too_many_requests', TOO_MANY)

    const timer = setTimeout(() => {
      // 승인 요청에는 답이 없을 수 있다. 보냈으면 전한 것으로 본다.
      const sent = this.held.get(id)?.sentOn !== undefined
      if (type === 'call' || !sent) log('request_expired', { id, type, sent })
      this.settle(id, {
        ok: false,
        text: `Hub가 ${Math.round(holdMs / 1000)}초 안에 답하지 않아 처리됐는지 알 수 없다. 같은 내용으로 다시 불러도 된다`,
      })
    }, holdMs)
    const requestId = message.type === 'permission_request' ? message.requestId : undefined
    this.held.set(id, { type, frame, requestId, timer, settle: resolve })
    log('request', { id, type, ...about, held: this.socket === undefined })
    if (this.socket) this.post(this.socket, id)
    return id
  }

  private post(socket: WebSocket, id: string): void {
    const held = this.held.get(id)
    // 닫히는 중이면 다음 연결에서 보낸다.
    if (!held || socket.readyState !== WebSocket.OPEN) return
    held.sentOn = socket
    socket.send(held.frame)
  }

  private settle(id: string, answer: Answer): void {
    const held = this.held.get(id)
    if (!held) return
    clearTimeout(held.timer)
    this.held.delete(id)
    held.settle(answer)
  }

  /** 기다리던 요청에 모두 답하고, 연결이 받아들여질 때까지 새 요청에도 바로 답한다. */
  private refuse(text: string): void {
    this.refusal = text
    for (const [id, { sentOn }] of [...this.held]) this.settle(id, { ok: false, text: sentOn ? text + MAYBE_DONE : text })
  }

  // 연결

  private connect(): void {
    const { url, tokenFile, maxDelayMs } = this.opts
    let token: string
    try {
      // 새로 발급했을 수 있어 연결할 때마다 읽는다.
      token = readFileSync(tokenFile, 'utf8').trim()
    } catch (error) {
      return this.unreachable({ reason: '토큰 파일을 읽을 수 없습니다', code: kindOf(error) })
    }
    if (token === '') return this.unreachable({ reason: '토큰 파일이 비어 있습니다' })
    let socket: WebSocket
    try {
      socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` }, handshakeTimeout: 5000, perMessageDeflate: false })
    } catch (error) {
      return this.unreachable({ reason: '연결을 만들 수 없습니다. 토큰 파일이나 주소가 틀렸습니다', code: kindOf(error) })
    }

    let opened = false
    let why: { reason: string; code: string | number } | undefined
    let trial: NodeJS.Timeout | undefined
    socket.on('unexpected-response', (_req, { statusCode }) => {
      why = { reason: 'Hub가 연결을 거절했습니다', code: statusCode! }
      socket.terminate()
    })
    socket.on('error', (error) => (why ??= { reason: 'Hub에 연결할 수 없습니다', code: kindOf(error) }))
    socket.on('open', () => {
      if (this.closed) return socket.terminate()
      opened = true
      this.socket = socket
      const { sessionId, windowId, hookTokenHash } = this.opts
      socket.send(JSON.stringify({
        type: 'hello', protocol: SESSION_PROTOCOL, instanceId: this.instanceId, sessionId, windowId, pid: process.pid, negotiated: this.revision!, hookTokenHash,
      } satisfies BridgeMessage))
      for (const id of this.held.keys()) this.post(socket, id)
      // Hub는 hello를 거절하면 바로 닫고, 받아들였다고 따로 알리지는 않는다.
      trial = setTimeout(() => this.accepted(), maxDelayMs)
    })
    socket.on('message', (data) => {
      clearTimeout(trial)
      this.accepted()
      this.receive(String(data))
    })
    socket.on('close', (code) => {
      clearTimeout(trial)
      this.socket = undefined
      if (this.closed) return
      if (!opened) {
        this.refusal = undefined
        return this.unreachable(why ?? { reason: 'Hub에 연결할 수 없습니다', code })
      }
      this.failed('hub_closed', { code })
      this.left(socket, code)
    })
  }

  private accepted(): void {
    if (this.lastState !== 'connected') this.opts.log('hub_connected', { waiting: this.held.size })
    this.lastState = 'connected'
    this.refusal = undefined
    this.delay = this.opts.minDelayMs
  }

  /** 연결됐다가 닫혔다. */
  private left(socket: WebSocket, code: number): void {
    this.refusal = undefined
    if (code === SESSION_CLOSE.outdated) {
      // 이 창의 토큰은 다시 통하게 되지 않으므로 더 연결하지 않는다.
      this.opts.log('window_outdated', { reason: OUTDATED })
      return this.refuse(OUTDATED)
    }
    if (code === SESSION_CLOSE.taken) this.refuse(TAKEN)
    if (code === SESSION_CLOSE.protocol) this.refuse(WRONG_PROTOCOL)
    if (code === SESSION_CLOSE.unreadable || code === TOO_BIG) {
      // 어느 것 때문인지 알 수 없으므로 이 연결로 보낸 것은 다시 보내지 않는다. 다시 보내면 또 끊긴다.
      for (const [id, { sentOn }] of [...this.held]) if (sentOn === socket) this.settle(id, { ok: false, text: UNREADABLE })
    }
    const slow = code === SESSION_CLOSE.protocol || code === SESSION_CLOSE.unreadable
    this.again(slow ? this.opts.slowDelayMs : undefined)
  }

  private unreachable(why: { reason: string; code?: string | number }): void {
    this.failed('hub_unreachable', why)
    this.again()
  }

  private failed(event: string, why: object): void {
    const failure = JSON.stringify([event, why])
    if (failure === this.lastState) return
    this.lastState = failure
    this.opts.log(event, { ...why })
  }

  private again(wait?: number): void {
    this.retry = setTimeout(() => this.connect(), wait ?? this.delay)
    this.delay = Math.min(this.delay * 2, this.opts.maxDelayMs)
  }

  private receive(text: string): void {
    const message = parse(text)
    // 새 버전의 Hub가 더한 종류일 수 있어 연결은 그대로 둔다.
    if (!message) return this.opts.log('hub_message_unreadable', { length: text.length })
    if (message.type === 'result') this.settle(message.id, { ok: message.ok, text: message.text })
    else if (message.type === 'message') this.opts.onMessage(message.content, message.meta)
    else {
      for (const [id, { requestId }] of [...this.held]) if (requestId === message.requestId) this.settle(id, { ok: true, text: '' })
      this.opts.onVerdict(message.requestId, message.behavior)
    }
  }
}

function parse(text: string): HubMessage | undefined {
  try {
    return hubMessageSchema.safeParse(JSON.parse(text)).data
  } catch {
    return undefined
  }
}
