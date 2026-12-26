// 업무 세션의 bridge와 맺은 연결(/session). 연결은 메모리에, 어느 세션이고 확인을 마쳤는지는 sessions에 둔다.
// Claude는 등록되지 않은 채널의 메시지를 말없이 버린다. 확인 메시지에 ack가 온 세션만 connected로 본다(9.3).
import { createHash } from 'node:crypto'
import {
  type BridgeMessage, bridgeMessageSchema, type HubMessage, type OutboundMessage, SESSION_CLOSE, SESSION_PROTOCOL, type SessionState,
  type SessionTransport, TOOL_INPUTS, type ToolName,
} from '@hub/protocol'
import { WebSocket } from 'ws'
import type { z } from 'zod'
import { appendEvent } from '../db/events.ts'
import { type Ctx, LeaseLostError, writeTx } from '../db/lease.ts'
import type { Engine, ToolResult } from '../engine/engine.ts'
import { NO_SESSION } from '../engine/messages.ts'
import { queueMessage } from '../engine/queue.ts'
import { transition } from '../engine/transition.ts'
import type { Permissions } from './permissions.ts'

/** 살아 있는지 확인하는 간격. 두 번 답이 없으면 끊으므로 멈춘 세션은 20~30초 뒤에 자리를 내놓는다. */
const PING_MS = 10_000
const MAX_MISSED = 2
/**
 * SessionEnd 뒤 이만큼은 ping에 답해도 끝난 것으로 본다. /clear와 /exit를 하는 동안 bridge는 살아 있어 바로 답하지만,
 * 그때 보낸 지시는 어느 세션도 보지 못한다. (자체 결정)
 */
const ENDED_MS = 5000
/** SessionTransport의 5초보다 짧게 둔다. */
const SEND_MS = 4000
/** 채널 미등록인 동안 확인 메시지를 다시 보내는 간격. 확인을 받은 턴이 끊겼거나 창의 물음에 뒤늦게 답했을 수 있다. (자체 결정) */
const REPROBE_MS = 5 * 60_000
/** last_seen_at을 쓰는 가장 짧은 간격 */
const SEEN_MS = 10_000
/** Hub를 켠 뒤 앞의 세션에 자리를 남겨 두는 시간. bridge는 3초 안에 다시 연결하므로 두 번째 창이 먼저 붙지 못한다. (자체 결정) */
const HOLD_MS = 10_000
/** 업무마다 기억하는 답의 수와 답 하나, 요청 id의 글자 수. 업무 하나에 2 MB쯤이 상한이다. bridge는 요청을 60초까지만 다시 보낸다. */
const MAX_RESULTS = 1000
const MAX_RESULT = 2000
const MAX_CALL_ID = 200

/** 닫을 때 함께 보내는 이유. WebSocket의 한도는 UTF-8로 123바이트다. */
const OUTDATED = '이 창의 토큰이 바뀌었습니다. 창을 닫고 다시 여세요'

const PROBE = '이 세션이 채널의 메시지를 받는지 Hub가 확인하는 메시지다. 이 메시지의 message_id로 `ack`만 부르고 다른 일은 하지 않는다.'

const DONE: Record<ToolName, string> = {
  ack: '수신을 확인했습니다',
  reply: '답을 사용자에게 남겼습니다. 단계의 완료 보고나 승인 요청으로 세지 않습니다',
  request_decision: '질문을 등록했습니다. 사용자는 Hub(웹)에서 답하고, 그 답이 채널로 옵니다. 터미널에 답하라고 하지 마세요. 답이 올 때까지 이 단계를 더 하지 마세요',
  complete_step: '완료 보고를 받았습니다',
  fail_step: '실패 보고를 받았습니다',
}

type Call = Extract<BridgeMessage, { type: 'call' }>
type Result = Pick<Extract<HubMessage, { type: 'result' }>, 'ok' | 'text'>

/** 소켓 하나. session은 hello를 받아들인 뒤에 있다. */
interface Conn {
  workId: string
  ws: WebSocket
  /** 연결할 때의 토큰이 아직 통하는가 */
  allowed(): boolean
  /** 끊기로 한 뒤에 온 메시지는 처리하지 않는다. */
  open: boolean
  /** 마지막 pong 뒤에 보낸 ping의 수 */
  missed: number
  /** hello를 기다리며 지나간 확인의 수 */
  waited: number
  session?: {
    instanceId: string
    sessionId: string
    /** 창을 열 때의 hook 토큰의 해시 */
    hookTokenHash: string
    state: Exclude<SessionState, 'offline'>
    /** ack를 기다리는 확인 메시지. sentAt은 마지막으로 보낸 때다. */
    probe?: { id: string; sentAt: number }
    /** SessionEnd가 온 시각. 곧 끊기거나 새 세션이 시작된다. mark는 ENDED_MS 뒤에 보낸 ping의 내용이고, pong이 그대로 돌려준다. */
    ended?: { at: number; mark?: string } | undefined
  }
}

interface SessionRow {
  status: string
  session_id: string | null
  instance_id: string | null
  window_id: string | null
  ready_at: number | null
}

export interface ChannelOptions {
  ctx: Ctx
  ackTimeoutSec: number
  /** 엔진도 이 transport를 받아 만들므로 부를 때 가져온다. */
  engine(): Pick<Engine, 'ack' | 'reply' | 'askDecision' | 'completeStep' | 'failStep' | 'sessionChanged'>
  /** 도구 승인도 이 transport로 답하므로 부를 때 가져온다. */
  permissions(): Pick<Permissions, 'requested' | 'sessionOpened'>
  /** 저장할 글의 비밀값을 가리고 자른다. */
  clean(text: string): string
  /** 이 업무에서 지금 통하는 hook 토큰의 해시인가 */
  hookTokenLive(workId: string, hash: string): boolean
  /** 엔진이 바로 다음 일을 하게 한다. */
  kick(): void
  log(what: string, error?: unknown): void
  /** 시험만 줄인다. */
  sendMs?: number | undefined
}

export class ChannelTransport implements SessionTransport {
  private readonly opts: ChannelOptions
  private readonly ctx: Ctx
  /** 끊기로 하지 않은 모든 연결 */
  private readonly conns = new Set<Conn>()
  /** 업무마다 hello를 받아들인 연결 하나 */
  private readonly links = new Map<string, Conn>()
  /** 업무마다 마지막 bridge에 준 답. 다시 연결해 같은 요청을 보내면 같은 답을 준다. */
  private readonly results = new Map<string, { instanceId: string; byCall: Map<string, { request: string; result: Result }> }>()
  private readonly seenAt = new Map<string, number>()
  /** Hub를 켜기 전의 세션이 돌아올 자리. 업무 id -> instanceId */
  private readonly reserved = new Map<string, string>()
  private reservedUntil = 0
  private readonly timer: NodeJS.Timeout
  private rechecking = false
  private isClosed = false

  /** lease를 얻은 뒤에 만든다. 앞의 Hub가 남긴 상태를 offline으로 바꾼다. */
  constructor(opts: ChannelOptions) {
    this.opts = opts
    this.ctx = opts.ctx
    const left = this.ctx.db.prepare("SELECT work_id FROM sessions WHERE status <> 'offline'").pluck().all() as string[]
    if (left.length > 0) {
      writeTx(this.ctx, () => {
        for (const workId of left) transition(this.ctx, 'session', workId, 'offline', { reason: 'Hub가 다시 시작했습니다' })
      })
    }
    this.timer = setInterval(() => this.check(), PING_MS)
    this.timer.unref()
  }

  /** 포트를 열 때 부른다. 끝났다고 알려지지 않은 세션의 자리를 HOLD_MS 동안 남겨 둔다. */
  listening(): void {
    const { db, clock } = this.ctx
    this.reservedUntil = clock.now() + HOLD_MS
    const rows = db.prepare('SELECT work_id, instance_id FROM sessions WHERE instance_id IS NOT NULL AND ended_at IS NULL').all()
    for (const { work_id: workId, instance_id: instanceId } of rows as { work_id: string; instance_id: string }[]) this.reserved.set(workId, instanceId)
  }

  get closed(): boolean {
    return this.isClosed
  }

  // SessionTransport

  async send(workId: string, msg: OutboundMessage): Promise<void> {
    const meta = {
      message_id: msg.messageId, kind: msg.kind,
      ...(msg.runId !== undefined && { run_id: msg.runId }), ...(msg.stepId !== undefined && { step_id: msg.stepId }),
    }
    await this.post(this.connected(workId), { type: 'message', content: msg.body, meta })
  }

  async answerPermission(workId: string, requestId: string, behavior: 'allow' | 'deny'): Promise<void> {
    // 물은 세션은 채널이 등록된 것이므로 확인 메시지에 답하기 전이라도 보낸다. 확인 창에 막혀 ack를 못 할 수도 있다.
    const conn = this.links.get(workId)
    if (!conn || this.detail(workId) === 'offline') throw new Error(NO_SESSION)
    await this.post(conn, { type: 'verdict', requestId, behavior })
  }

  status(workId: string): 'offline' | 'connected' {
    return this.detail(workId) === 'connected' ? 'connected' : 'offline'
  }

  sessionKey(workId: string): string | undefined {
    const session = this.links.get(workId)?.session
    return session && `${session.instanceId}:${session.sessionId}`
  }

  detail(workId: string): SessionState {
    const conn = this.links.get(workId)
    // 닫는 중인 소켓은 상대가 멈춰 있으면 2초쯤 남는다. 그동안 보낸 것은 나가지 않는다.
    if (!conn?.session || conn.session.ended || conn.ws.readyState !== WebSocket.OPEN) return 'offline'
    return conn.session.state
  }

  /** 새 창이 붙을 수 없는 업무. 창이 열려 있거나, Hub를 켠 직후라 앞의 창이 돌아올 자리를 남겨 둔 것이다. hello의 거절과 같은 기준이다. */
  seats(): Set<string> {
    const reserved = this.ctx.clock.now() < this.reservedUntil ? [...this.reserved.keys()] : []
    const open = [...this.links].filter(([, { ws }]) => ws.readyState === WebSocket.OPEN).map(([workId]) => workId)
    return new Set([...open, ...reserved])
  }

  /** 상태와 관계없이 열려 있는 연결의 수 */
  openCount(): number {
    return this.conns.size
  }

  // 연결

  /** allowed는 연결할 때 확인한 토큰이 아직 이 업무의 것인지 답한다. 메시지마다 묻는다. */
  attach(workId: string, socket: WebSocket, allowed: () => boolean = () => true): void {
    // 너무 큰 메시지(1009)나 끊긴 연결이다. ws가 연결을 닫는다. 받는 곳이 없으면 Hub가 꺼지므로 먼저 건다.
    socket.on('error', () => {})
    if (this.isClosed) return socket.close(1001)
    const conn: Conn = { workId, ws: socket, allowed, open: true, missed: 0, waited: 0 }
    this.conns.add(conn)
    socket.on('message', (data, isBinary) => this.guard(conn, () => this.receive(conn, isBinary ? undefined : String(data))))
    socket.on('pong', (data) => this.guard(conn, () => this.ponged(conn, String(data))))
    socket.on('close', () => this.drop(conn))
  }

  /** 커밋한 뒤에 부른다. 토큰이 통하지 않게 된 연결을 곧 닫는다. */
  recheck(): void {
    if (this.rechecking || this.conns.size === 0) return
    this.rechecking = true
    setImmediate(() => {
      this.rechecking = false
      for (const conn of [...this.conns]) this.guard(conn, () => void this.permitted(conn))
    })
  }

  /** 모든 연결을 1001로 닫고 더 받지 않는다. 세션이 떠난 것이 아니므로 실행의 상태는 그대로 둔다. */
  close(): void {
    this.isClosed = true
    clearInterval(this.timer)
    for (const conn of [...this.conns]) this.drop(conn, 1001)
  }

  /** 한 연결에서 난 오류가 다른 연결이나 Hub에 번지지 않게 한다. */
  private guard(conn: Conn, work: () => void): void {
    if (!conn.open) return
    try {
      work()
    } catch (error) {
      const lost = error instanceof LeaseLostError
      if (!lost) this.opts.log(`세션의 연결을 처리하지 못해 끊습니다: ${conn.workId}`, error)
      // 답하지 않은 요청은 bridge가 다시 연결해 보낸다. lease를 잃었으면 새 Hub가 받는다.
      this.drop(conn, lost ? 1001 : 1011)
    }
  }

  private permitted(conn: Conn): boolean {
    if (!conn.allowed()) {
      this.drop(conn, SESSION_CLOSE.revoked)
      return false
    }
    return conn.session === undefined || this.hooksWork(conn, conn.session.hookTokenHash)
  }

  /** hook이 모두 401이 되는 창은 턴의 끝도 도구도 알 수 없다. 정상으로 보이지 않게 끊는다. */
  private hooksWork(conn: Conn, hash: string | undefined): hash is string {
    if (hash !== undefined && this.opts.hookTokenLive(conn.workId, hash)) return true
    this.opts.log(`창을 연 뒤에 업무의 토큰이 바뀌어 연결을 끊습니다. 창을 닫고 다시 열어야 합니다: ${conn.workId}`)
    this.drop(conn, SESSION_CLOSE.outdated, OUTDATED)
    return false
  }

  /** 더는 쓰지 않는다. code가 없으면 이미 끊긴 것이고, 'cut'은 닫기에 답하지 않을 상대라 바로 끊는다. */
  private drop(conn: Conn, code?: number | 'cut', reason?: string): void {
    if (!conn.open) return
    conn.open = false
    this.conns.delete(conn)
    if (code === 'cut') conn.ws.terminate()
    else if (code !== undefined) conn.ws.close(code, reason)
    if (this.links.get(conn.workId) !== conn) return
    this.links.delete(conn.workId)
    if (this.isClosed) return
    try {
      this.settle(conn.workId)
    } catch (error) {
      // 연결은 이미 없으므로 엔진은 다음 tick에 안다.
      if (!(error instanceof LeaseLostError)) this.opts.log(`끊긴 세션을 기록하지 못했습니다: ${conn.workId}`, error)
    }
  }

  /** PING_MS마다 토큰, 응답, 확인 메시지의 기한을 본다. */
  private check(): void {
    for (const conn of [...this.conns]) {
      this.guard(conn, () => {
        if (!this.permitted(conn)) return
        if (conn.missed >= MAX_MISSED) return this.drop(conn, 'cut')
        if (!conn.session && ++conn.waited >= MAX_MISSED) return this.drop(conn, SESSION_CLOSE.noHello)
        conn.missed++
        const ended = conn.session?.ended
        const now = this.ctx.clock.now()
        if (ended && now - ended.at >= ENDED_MS) ended.mark ??= `ended ${now}`
        conn.ws.ping(ended?.mark)
        this.checkProbe(conn)
      })
    }
  }

  private ponged(conn: Conn, data: string): void {
    conn.missed = 0
    const mark = conn.session?.ended?.mark
    if (mark !== undefined && data === mark) this.alive(conn)
  }

  /** SessionEnd 뒤에도 답한다. 끝난 것은 같은 id를 쓴 다른 창이거나, 새 세션의 시작을 놓친 것이다. */
  private alive(conn: Conn): void {
    if (!conn.session?.ended) return
    conn.session.ended = undefined
    this.setEnded(conn.workId, null)
    this.settle(conn.workId)
  }

  // 받기

  private receive(conn: Conn, text: string | undefined): void {
    if (!this.permitted(conn)) return
    const message = parse(text)
    if (!message || (message.type === 'hello') === (conn.session !== undefined)) return this.drop(conn, SESSION_CLOSE.unreadable)
    if (message.type === 'hello') return this.hello(conn, message)
    this.alive(conn)
    if (message.type === 'call') return this.call(conn, message)
    this.permission(conn, message)
  }

  /** 저장한 뒤에 답한다. 답이 없으면 bridge가 다시 연결했을 때 같은 id로 다시 보낸다. */
  private permission(conn: Conn, request: Extract<BridgeMessage, { type: 'permission_request' }>): void {
    const { workId } = conn
    try {
      this.seen(workId)
      this.opts.permissions().requested(workId, this.sessionKey(workId)!, request)
    } catch (error) {
      if (error instanceof LeaseLostError) throw error
      // 터미널에도 확인 창이 떠 있어 사용자는 거기서 답할 수 있다.
      return this.opts.log(`도구 승인 요청을 저장하지 못했습니다: ${workId}`, error)
    }
    this.post(conn, { type: 'result', id: request.id, ok: true, text: '' }).catch(() => {})
  }

  private hello(conn: Conn, { protocol, instanceId, sessionId, windowId, hookTokenHash }: Extract<BridgeMessage, { type: 'hello' }>): void {
    const { workId } = conn
    if (protocol !== SESSION_PROTOCOL) {
      this.opts.log(`bridge의 규격이 Hub와 다릅니다: ${workId} (${protocol})`)
      return this.drop(conn, SESSION_CLOSE.protocol)
    }
    if (!this.hooksWork(conn, hookTokenHash)) {
      // 돌아올 수 없는 창이므로 새로 연 창에 자리를 바로 내준다.
      if (this.reserved.get(workId) === instanceId) this.reserved.delete(workId)
      return
    }
    const other = this.links.get(workId)
    if (other && other.session!.instanceId !== instanceId && other.ws.readyState === WebSocket.OPEN) {
      this.opts.log(`이미 열린 세션이 있어 새 세션을 거절했습니다: ${workId}`)
      return this.drop(conn, SESSION_CLOSE.taken)
    }
    const { db, clock } = this.ctx
    const now = clock.now()
    const expected = this.reserved.get(workId)
    if (expected !== undefined && expected !== instanceId && now < this.reservedUntil) {
      this.opts.log(`앞의 세션이 돌아올 수 있어 새 세션을 잠시 거절했습니다: ${workId}`)
      return this.drop(conn, SESSION_CLOSE.taken)
    }
    this.reserved.delete(workId)

    const session = writeTx(this.ctx, (): NonNullable<Conn['session']> => {
      const row = this.row(workId)
      const same = row?.instance_id === instanceId
      // bridge는 창을 열 때의 id만 안다. 그 창에서 /clear로 바뀐 id는 hook이 알린 것이 맞다.
      const current = (row?.window_id === windowId && row.session_id) || sessionId
      db.prepare(
        `INSERT INTO sessions (work_id, session_id, status, instance_id, window_id) VALUES (?, ?, 'offline', ?, ?)
         ON CONFLICT (work_id) DO UPDATE SET session_id = excluded.session_id, instance_id = excluded.instance_id,
           window_id = excluded.window_id, ended_at = NULL,
           ready_at = CASE WHEN ? THEN ready_at END`,
      ).run(workId, current, instanceId, windowId, Number(same))
      if (same && row.ready_at !== null) {
        this.setStatus(workId, 'connected')
        return { instanceId, sessionId: current, hookTokenHash, state: 'connected' }
      }

      const open = db
        .prepare(`SELECT id, state FROM messages WHERE work_id = ? AND kind = 'probe' AND state IN ('sent', 'unconfirmed') ORDER BY rowid`)
        .all(workId) as { id: string; state: string }[]
      const kept = same ? open.pop() : undefined
      for (const { id } of open) transition(this.ctx, 'message', id, 'cancelled', { reason: '새 세션이 연결되었습니다' })
      const id = kept?.id ?? queueMessage(this.ctx, { workId, kind: 'probe', body: PROBE })
      if (!kept) transition(this.ctx, 'message', id, 'sent')
      // 다시 보내는 것이면 기한을 지금부터 센다. 끊겨 있던 시간은 세지 않는다.
      db.prepare('UPDATE messages SET sent_at = ?, session_key = ? WHERE id = ?').run(now, `${instanceId}:${current}`, id)
      const state = kept?.state === 'unconfirmed' ? 'no_channel' : 'checking'
      this.setStatus(workId, state)
      return { instanceId, sessionId: current, hookTokenHash, state, probe: { id, sentAt: now } }
    })
    conn.session = session
    this.links.set(workId, conn)
    if (other) this.drop(other, SESSION_CLOSE.replaced)
    this.postProbe(conn)
    this.opts.permissions().sessionOpened(workId, this.sessionKey(workId)!)
    this.announce(workId)
  }

  private postProbe(conn: Conn): void {
    const probe = conn.session?.probe
    if (!probe) return
    // 보내지 못하면 연결도 끊긴다. 같은 bridge가 다시 연결하면 다시 보낸다.
    this.post(conn, { type: 'message', content: PROBE, meta: { message_id: probe.id, kind: 'probe' } }).catch(() => {})
  }

  /** 앞서 보낸 확인을 세션이 보지 못했을 수 있어 같은 메시지를 지금 세션에 다시 보낸다. 기한도 지금부터 센다. */
  private repeatProbe(conn: Conn): void {
    const { workId, session } = conn
    if (!session?.probe) return
    const now = this.ctx.clock.now()
    const { id } = session.probe
    writeTx(this.ctx, () => {
      this.ctx.db.prepare('UPDATE messages SET sent_at = ?, session_key = ? WHERE id = ?').run(now, this.sessionKey(workId), id)
    })
    session.probe.sentAt = now
    this.postProbe(conn)
  }

  /** 기한이 지난 확인은 채널 미등록으로 알리고, 그 뒤에도 가끔 다시 묻는다. */
  private checkProbe(conn: Conn): void {
    const { workId, session, ws } = conn
    if (!session?.probe || ws.readyState !== WebSocket.OPEN) return
    const { id, sentAt } = session.probe
    const now = this.ctx.clock.now()
    if (session.state === 'no_channel') {
      if (!session.ended && now - sentAt >= REPROBE_MS) this.repeatProbe(conn)
      return
    }
    if (now - sentAt < this.opts.ackTimeoutSec * 1000) return
    writeTx(this.ctx, () => {
      transition(this.ctx, 'message', id, 'unconfirmed', { reason: `${this.opts.ackTimeoutSec}초 안에 ack가 없습니다` })
      if (!session.ended) this.setStatus(workId, 'no_channel')
      appendEvent(this.ctx.db, { type: 'sessions.channel_missing', workId, payload: { id } }, now)
    })
    session.state = 'no_channel'
  }

  /** 지금 bridge의 확인 메시지에 ack가 왔다. 저장하다 꺼지면 같은 bridge라도 다음 연결에서 새로 확인한다. */
  private ready({ workId, session }: Conn): void {
    const { db, clock } = this.ctx
    const { id } = session!.probe!
    writeTx(this.ctx, () => {
      db.prepare('UPDATE sessions SET ready_at = ? WHERE work_id = ?').run(clock.now(), workId)
      // 확인을 보낸 뒤에 고친 정의는 이 세션에 들어 있지 않을 수 있다.
      db.prepare(
        `UPDATE works SET restart_required = 0 WHERE id = @workId AND restart_required <> 0 AND NOT EXISTS (
           SELECT 1 FROM events WHERE work_id = @workId AND type = 'works.updated' AND seq > COALESCE((
             SELECT seq FROM events WHERE created_at <= (SELECT created_at FROM messages WHERE id = @id) ORDER BY seq DESC LIMIT 1), 0))`,
      ).run({ workId, id })
      this.setStatus(workId, 'connected')
    })
    session!.state = 'connected'
    session!.probe = undefined
  }

  // 도구 호출. 모두 동기로 처리하므로 한 연결의 요청은 온 순서대로 끝난다.

  private call(conn: Conn, { id, tool, args }: Call): void {
    const { workId } = conn
    const { instanceId } = conn.session!
    let known = this.results.get(workId)
    if (known?.instanceId !== instanceId) this.results.set(workId, (known = { instanceId, byCall: new Map() }))
    const request = createHash('sha256').update(JSON.stringify([tool, args])).digest('base64')
    const before = known.byCall.get(id)
    let result = before?.result
    // 다른 요청에 앞의 답을 주면 하지 않은 일이 된 것으로 보인다.
    if (before && before.request !== request) result = failed(`다른 요청에 이미 쓴 요청 id입니다: ${id}`)
    if (!result) {
      try {
        this.seen(workId)
        result = this.run(conn, id, tool, args)
        known.byCall.set(id, { request, result })
        if (known.byCall.size > MAX_RESULTS) known.byCall.delete(known.byCall.keys().next().value!)
      } catch (error) {
        if (error instanceof LeaseLostError) throw error
        this.opts.log(`세션의 요청을 처리하지 못했습니다: ${workId}`, error)
        // 되돌렸으므로 기억하지 않는다. 다시 부르면 다시 처리한다.
        result = { ok: false, text: 'Hub의 내부 오류로 처리하지 못했습니다. 잠시 뒤에 다시 부르세요' }
      }
    }
    // 답이 가지 못해도 bridge가 다시 연결해 같은 id로 묻는다.
    this.post(conn, { type: 'result', id, ...result }).catch(() => {})
    this.announce(workId)
  }

  private run(conn: Conn, callId: string, tool: string, args: Record<string, unknown>): Result {
    const { workId, session } = conn
    const engine = this.opts.engine()
    // 세션의 글은 저장하기 전에 가린다. 세션의 Bash는 업무 토큰을 볼 수 있다.
    const clean = (text: string) => this.opts.clean(text)
    const use = <T extends ToolName>(name: T, act: (input: z.infer<(typeof TOOL_INPUTS)[T]>) => ToolResult): Result => {
      const input = TOOL_INPUTS[name].safeParse(args)
      if (!input.success) {
        const problems = input.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        return failed(`입력이 맞지 않습니다. ${problems.join(', ')}`)
      }
      const answer = act(input.data as z.infer<(typeof TOOL_INPUTS)[T]>)
      return answer.ok ? { ok: true, text: DONE[name] } : failed(answer.error)
    }
    switch (tool) {
      case 'ack':
        return use(tool, ({ message_id: messageId }) => {
          const answer = engine.ack(workId, messageId)
          if (answer.ok && session!.probe?.id === messageId) this.ready(conn)
          return answer
        })
      case 'reply':
        return use(tool, ({ message_id: messageId, text }) => engine.reply(workId, { messageId, text: clean(text) }))
      case 'request_decision':
        return use(tool, ({ run_id: runId, step_id: stepId, question, options }) => {
          const cleaned = options.map(clean)
          // 사용자가 어느 것을 골랐는지 알 수 없게 된다.
          if (new Set(cleaned).size < new Set(options).size) return { ok: false, error: '비밀값을 가리면 선택지가 같아집니다. 비밀값 없이 구분되게 고쳐서 다시 부르세요' }
          return engine.askDecision(workId, { callId, runId, stepId, question: clean(question), options: cleaned })
        })
      case 'complete_step':
        return use(tool, ({ run_id: runId, step_id: stepId, outputs, summary }) =>
          engine.completeStep(workId, { runId, stepId, outputs: outputs.map(clean), summary: clean(summary) }))
      case 'fail_step':
        return use(tool, ({ run_id: runId, step_id: stepId, reason }) => engine.failStep(workId, { runId, stepId, reason: clean(reason) }))
      default:
        return failed(`이 Hub가 처리하지 않는 도구입니다: ${tool}`)
    }
  }

  // hook이 알린 것

  /** 이 업무를 맡은 창의 세션이 시작했거나 바뀌었다. 어느 창의 것인지는 부르는 쪽이 가린다. */
  sessionStarted(workId: string, sessionId: string): void {
    const conn = this.links.get(workId)
    writeTx(this.ctx, () => void this.ctx.db.prepare('UPDATE sessions SET session_id = ?, ended_at = NULL WHERE work_id = ?').run(sessionId, workId))
    this.seen(workId)
    if (!conn?.session) return
    const changed = conn.session.sessionId !== sessionId
    conn.session.sessionId = sessionId
    conn.session.ended = undefined
    // 앞 세션이 받은 확인은 새 세션의 대화에 없다.
    if (changed) {
      this.repeatProbe(conn)
      this.opts.permissions().sessionOpened(workId, this.sessionKey(workId)!)
    }
    this.settle(workId)
  }

  /** 지금 세션의 끝이면 새 세션이 시작되거나, 이 세션이 요청이나 ENDED_MS 뒤의 pong으로 살아 있음을 보일 때까지 보내지 않는다. */
  sessionEnded(workId: string, sessionId: string): void {
    if (this.row(workId)?.session_id !== sessionId) return
    const now = this.ctx.clock.now()
    // 창을 닫으면 연결이 SessionEnd보다 먼저 끊긴다.
    this.setEnded(workId, now)
    this.reserved.delete(workId)
    const conn = this.links.get(workId)
    if (conn?.session?.sessionId !== sessionId) return
    conn.session.ended = { at: now }
    this.settle(workId)
  }

  // 함께 쓰는 것

  private row(workId: string): SessionRow | undefined {
    return this.ctx.db.prepare('SELECT status, session_id, instance_id, window_id, ready_at FROM sessions WHERE work_id = ?').get(workId) as SessionRow | undefined
  }

  /** writeTx 안에서만 부른다. */
  private setStatus(workId: string, to: SessionState): void {
    const from = this.row(workId)?.status
    if (from !== undefined && from !== to) transition(this.ctx, 'session', workId, to)
  }

  private setEnded(workId: string, at: number | null): void {
    writeTx(this.ctx, () => void this.ctx.db.prepare('UPDATE sessions SET ended_at = ? WHERE work_id = ?').run(at, workId))
  }

  /** 저장한 상태를 지금 연결에 맞추고 엔진에 알린다. */
  private settle(workId: string): void {
    const state = this.detail(workId)
    if (this.row(workId)?.status !== state) writeTx(this.ctx, () => this.setStatus(workId, state))
    this.announce(workId)
  }

  private announce(workId: string): void {
    this.opts.engine().sessionChanged(workId)
    this.opts.kick()
  }

  /** 세션에서 무엇이든 왔다. 요청과 hook이 부른다. */
  seen(workId: string): void {
    const now = this.ctx.clock.now()
    if (now - (this.seenAt.get(workId) ?? -Infinity) < SEEN_MS) return
    writeTx(this.ctx, () => void this.ctx.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE work_id = ?').run(now, workId))
    this.seenAt.set(workId, now)
  }

  private connected(workId: string): Conn {
    const conn = this.links.get(workId)
    if (!conn || this.detail(workId) !== 'connected') throw new Error(NO_SESSION)
    return conn
  }

  /** 운영체제에 넘길 때까지 기다린다. 상대가 읽지 않아 기한을 넘기면 그 연결을 끊는다. */
  private post(conn: Conn, message: HubMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      const limit = setTimeout(() => {
        reject(new Error('세션이 읽지 않아 시간 안에 보내지 못했습니다'))
        this.drop(conn, 'cut')
      }, this.opts.sendMs ?? SEND_MS)
      conn.ws.send(JSON.stringify(message), (error) => {
        clearTimeout(limit)
        if (error) reject(error)
        else resolve()
      })
    })
  }
}

function parse(text: string | undefined): BridgeMessage | undefined {
  if (text === undefined) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return undefined
  }
  const { success, data } = bridgeMessageSchema.safeParse(raw)
  return success && !(data.type !== 'hello' && data.id.length > MAX_CALL_ID) ? data : undefined
}

/** 오류에는 세션이 보낸 글이 그대로 들어갈 수 있어 자른다. */
const failed = (text: string): Result => ({ ok: false, text: text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT)}…` : text })
