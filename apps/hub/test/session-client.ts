// 업무 세션 쪽 시험이 함께 쓰는 것. bridge와 hook을 대신하고, Hub의 세션 쪽을 실제 포트에 띄운다.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type HubMessage, hubMessageSchema } from '@hub/protocol'
import type { FastifyInstance } from 'fastify'
import { expect } from 'vitest'
import { WebSocket } from 'ws'
import { buildServer } from '../src/api/server.ts'
import { serveSessions, sessionUpgrade } from '../src/api/session.ts'
import { Auth } from '../src/auth/auth.ts'
import { Engine } from '../src/engine/engine.ts'
import { ChannelTransport } from '../src/session/channel.ts'
import { SessionHooks } from '../src/session/hooks.ts'
import { Permissions } from '../src/session/permissions.ts'
import { Records } from '../src/session/records.ts'
import { Usage } from '../src/session/usage.ts'
import type { Hub } from './fakes.ts'
import { until } from './processes.ts'
import { call, type Reply } from './server-client.ts'

export type Message = Extract<HubMessage, { type: 'message' }>
export type Result = Extract<HubMessage, { type: 'result' }>

/** 만든 것 모두. 시험이 끝낼 때 끊고 비운다. */
export const bridges: Bridge[] = []
let made = 0

/** bridge를 대신하는 ws 클라이언트 */
export class Bridge {
  readonly ws: WebSocket
  readonly got: HubMessage[] = []
  code: number | undefined
  reason = ''
  /** hello에 넣는, 창을 열 때의 hook 토큰의 해시. undefined면 보내지 않는다. */
  hookTokenHash: string | undefined
  private calls = 0
  private readonly name: string

  constructor(port: number, token: string, hookToken: string, options: { autoPong?: boolean } = {}) {
    this.name = `b${made++}`
    this.hookTokenHash = createHash('sha256').update(hookToken).digest('hex')
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/session`, { ...options, headers: { authorization: `Bearer ${token}` } })
    this.ws.on('message', (data) => {
      const raw = JSON.parse(String(data)) as unknown
      const message = hubMessageSchema.parse(raw)
      expect(message).toEqual(raw)
      this.got.push(message)
    })
    this.ws.on('close', (code, reason) => {
      this.code = code
      this.reason = String(reason)
    })
    bridges.push(this)
  }

  opened(): Promise<void> {
    return new Promise((resolve, reject) => void this.ws.once('open', resolve).once('error', reject))
  }
  send(message: object): void {
    this.ws.send(JSON.stringify(message))
  }
  /** 창은 bridge마다 다른 것으로 둔다. */
  hello(instanceId = 'i1', sessionId = 's1', protocol = 1, windowId = `w-${instanceId}`): void {
    this.send({ type: 'hello', protocol, instanceId, sessionId, windowId, pid: 1, negotiated: '2025-11-25', hookTokenHash: this.hookTokenHash })
  }
  get messages(): Message[] {
    return this.got.filter((m) => m.type === 'message')
  }
  kinds(): string[] {
    return this.messages.map((m) => m.meta.kind)
  }
  results(id: string): Result[] {
    return this.got.filter((m): m is Result => m.type === 'result' && m.id === id)
  }
  message(kind: string): Promise<Message> {
    return until(`${kind} 메시지`, () => this.messages.find((m) => m.meta.kind === kind), 5000)
  }
  async call(tool: string, args: object, id = `${this.name}-${++this.calls}`): Promise<Result> {
    const before = this.results(id).length
    this.send({ type: 'call', id, tool, args })
    return until(`${tool}의 답`, () => this.results(id)[before], 5000)
  }
  ack(message: Message, id?: string): Promise<Result> {
    return this.call('ack', { message_id: message.meta.message_id }, id)
  }
  closed(): Promise<number> {
    return until('닫힘', () => this.code, 5000)
  }
}

const ORIGIN = 'http://localhost:1'

export interface Sessions {
  channel: ChannelTransport
  engine: Engine
  app: FastifyInstance
  port: number
  permissions: Permissions
  records: Records
}

/** 지금의 DB로 Hub의 세션 쪽을 띄운다. errors에는 Hub가 남긴 기록이 쌓인다. */
export async function bootSessions(h: Hub, opts: { errors: string[]; sendMs?: number | undefined; ackSec?: number }): Promise<Sessions> {
  const { errors, sendMs, ackSec = 120 } = opts
  const log = (what: string, error?: unknown) => void errors.push(`${what} ${error === undefined ? '' : String(error)}`)
  const kick = () => void engine.tick().catch((error: unknown) => void errors.push(String(error)))
  const records = new Records(h.ctx)
  const channel: ChannelTransport = new ChannelTransport({
    ctx: h.ctx, ackTimeoutSec: ackSec, engine: () => engine, permissions: () => permissions, clean: (text) => records.cleanText(text),
    hookTokenLive: (workId, hash) => h.tokens.isLive(workId, 'hook', hash), sendMs, kick, log,
  })
  const engine: Engine = new Engine({
    ctx: h.ctx, works: h.works, artifacts: h.artifacts, runner: h.runner, transport: channel, workspaceRoot: h.dirs.workspaces,
  })
  const permissions: Permissions = new Permissions({ ctx: h.ctx, transport: channel, engine, records })
  const app = buildServer({
    ctx: h.ctx, auth: new Auth(h.ctx), tokens: h.tokens, works: h.works, engine, artifacts: h.artifacts, permissions,
    settings: {
      hub: { port: 0 }, web: { origins: [ORIGIN] }, workspaceRoot: h.dirs.workspaces,
      limits: { maxOpenSessions: 6, maxActiveSessions: 2, maxSubagentsPerWork: 2, ackTimeoutSec: ackSec }, sessions: { model: 'opus' },
    },
    kick, ready: async () => ({ problems: [] }), session: sessionUpgrade(channel, h.tokens),
    hooks: new SessionHooks({ ctx: h.ctx, engine, channel, permissions, records, kick, log }),
    usage: new Usage({ ctx: h.ctx, log }), sessionState: (workId) => channel.detail(workId), seats: () => channel.seats(),
  })
  serveSessions(app, h.ctx, channel)
  await app.listen({ host: '127.0.0.1', port: 0 })
  return { channel, engine, app, port: (app.server.address() as { port: number }).port, permissions, records }
}

export const tokenOf = (h: Hub, workId = 'w', kind: 'bridge' | 'hook' = 'bridge'): string =>
  readFileSync(join(h.tokens.folder(workId), `${kind}.token`), 'utf8')

/** Claude Code가 보내는 HTTP hook 하나. 공통 필드는 0단계에서 기록한 것이다. windowId가 ''면 창을 알리지 않는다. */
export function postHook(
  h: Hub, port: number, event: string, input: object, { token = tokenOf(h, 'w', 'hook'), windowId = 'w-i1' }: { token?: string; windowId?: string } = {},
): Promise<Reply> {
  const common = { session_id: 's1', hook_event_name: event, cwd: 'C:\\work', transcript_path: 't', scratchpad_dir: 's', prompt_id: 'p' }
  return call(port, 'POST', `/hooks/${event}`, { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}`, ...(windowId && { 'x-hub-window': windowId }) }, { ...common, ...input })
}

/** 로그인한 사용자로 API를 부른다. */
export function asUser(h: Hub, port: number) {
  h.db.prepare("INSERT OR IGNORE INTO users (id, name, password_hash, created_at, totp_secret) VALUES ('u', 'someone', '-', 0, '-')").run()
  h.db.prepare("INSERT OR IGNORE INTO auth_sessions (id, user_id, secret_hash, created_at, expires_at) VALUES ('s', 'u', ?, 0, ?)")
    .run(createHash('sha256').update('c').digest('hex'), 1e15)
  const headers = { host: 'localhost:1', origin: ORIGIN, cookie: '__Host-hub=c' }
  return (method: string, path: string, body?: unknown): Promise<Reply> => call(port, method, path, headers, body)
}
