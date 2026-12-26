// 세션이 채널로 물은 도구 승인(6장의 tool, 9.4). 판정은 사용자가 API로만 한다. 터미널에서 먼저 답할 수 있어 hook을 보고 닫는다.
import { randomUUID } from 'node:crypto'
import type { ApprovalState, BridgeMessage, HookInput, SessionTransport } from '@hub/protocol'
import type { DecideResult } from '../approvals/approvals.ts'
import { appendEvent } from '../db/events.ts'
import { type Ctx, writeTx } from '../db/lease.ts'
import type { Engine } from '../engine/engine.ts'
import { transition } from '../engine/transition.ts'
import { NotFound, Refused } from '../errors.ts'
import { clip, currentStep, type EndedCall, type Records } from './records.ts'

/** 채널의 요청과 PermissionRequest는 공통 id가 없어 이 시간 안에 온 것끼리 맞춘다. */
const NEAR_MS = 10_000
const MAX_NAME = 200
const ON_PC = 'PC에서 처리됨'
/** Claude Code가 줄이거나, 만들지 못했거나, 가린 자리. 옛 버전은 끝에 …만 붙인다. */
const OMITTED = /⋯ \d+ code points elided ⋯|\(value unserializable\)|\[REDACTED\]|…$/

type Request = Omit<Extract<BridgeMessage, { type: 'permission_request' }>, 'type'>

/** approvals.payload */
export interface ToolPayload {
  /** bridge가 붙인 요청 id. 다시 보내도 같다. */
  callId: string
  /** 물은 세션(instance_id:session_id) */
  session: string
  toolName: string
  description: string
  /** 가린 입력. JSON으로 읽을 수 있으면 JSON이다. */
  input: string
  /** 전체 내용이 아니다. */
  truncated: boolean
  source: 'main' | 'subagent' | 'unknown'
  agentId?: string | undefined
  agentType?: string | undefined
}

interface Pending {
  id: string
  payload: ToolPayload
  createdAt: number
}

interface Seen {
  at: number
  sessionId: string
  toolName: string
}

export interface PermissionsOptions {
  ctx: Ctx
  transport: Pick<SessionTransport, 'answerPermission' | 'sessionKey'>
  engine: Pick<Engine, 'toolsBlocked'>
  records: Pick<Records, 'clean' | 'cleanValue'>
}

export class Permissions {
  private readonly opts: PermissionsOptions
  private readonly ctx: Ctx
  /** 출처를 맞추는 데만 쓰므로 메모리에 둔다. Hub가 다시 떠서 잃으면 "출처 불명"이 된다. */
  private readonly recent = new Map<string, { asks: (Seen & { id: string })[]; hooks: (Seen & Pick<ToolPayload, 'agentId' | 'agentType'>)[] }>()

  constructor(opts: PermissionsOptions) {
    this.opts = opts
    this.ctx = opts.ctx
  }

  /** 채널로 온 요청. bridge가 답을 받을 때까지 같은 id로 다시 보내므로 이미 있으면 그대로 둔다. */
  requested(workId: string, session: string, request: Request): void {
    const { db, clock } = this.ctx
    const { id: callId, requestId } = request
    const now = clock.now()
    const sessionId = sessionOf(session)
    const toolName = request.toolName.slice(0, MAX_NAME)
    writeTx(this.ctx, () => {
      const same = db
        .prepare(`SELECT id, state, json_extract(payload, '$.callId') AS callId FROM approvals WHERE work_id = ? AND kind = 'tool' AND request_id = ?`)
        .all(workId, requestId) as { id: string; state: ApprovalState; callId: string | null }[]
      if (same.some((a) => a.callId === callId)) return
      // 세션이 앞의 요청을 버리고 같은 글자를 다시 뽑았다.
      for (const { id, state } of same) if (state === 'pending') this.close(id, '같은 id의 새 요청이 왔습니다')
      const id = randomUUID()
      const step = currentStep(this.ctx, workId)
      const payload: ToolPayload = {
        callId, session, toolName, description: clip(this.opts.records.clean(request.description)), ...this.shown(request.inputPreview), source: 'unknown',
      }
      db.prepare(
        `INSERT INTO approvals (id, work_id, run_id, step_id, kind, request_id, payload, state, created_at) VALUES (?, ?, ?, ?, 'tool', ?, ?, 'pending', ?)`,
      ).run(id, workId, step?.runId ?? null, step?.stepId ?? null, requestId, JSON.stringify(payload), now)
      appendEvent(this.ctx.db, { type: 'approvals.created', workId, runId: step?.runId, payload: { id, stepId: step?.stepId, kind: 'tool' } }, now)
      this.near(workId).asks.push({ id, at: now, sessionId, toolName })
      this.match(workId, sessionId, toolName, id)
    })
  }

  /** PermissionRequest hook. 채널의 요청에 없는 서브에이전트의 이름이 들어 있다. */
  noticed(workId: string, { session_id: sessionId, tool_name: tool, agent_id: agentId, agent_type: agentType }: HookInput): void {
    const toolName = tool!.slice(0, MAX_NAME)
    this.near(workId).hooks.push({ at: this.ctx.clock.now(), sessionId, toolName, agentId, agentType: agentType?.slice(0, MAX_NAME) })
    writeTx(this.ctx, () => this.match(workId, sessionId, toolName))
  }

  /** 도구의 결과가 왔다. 이 호출을 물었던 요청이면 터미널에서 허용한 것이다. */
  callEnded(workId: string, call: EndedCall): void {
    const candidates = this.pending(workId).filter(({ payload: p, createdAt }) =>
      sessionOf(p.session) === call.sessionId
      && p.toolName === call.toolName
      && (p.source === 'unknown' || p.agentId === call.agentId)
      // 요청은 PreToolUse 뒤에 온다. 늦게 시작한 호출의 것일 수 없다.
      && (call.startedAt === undefined || call.startedAt <= createdAt))
    const input = comparable(call.input)
    const running = this.ctx.db.prepare(`SELECT 1 FROM tool_calls WHERE work_id = ? AND status = 'running' AND name = ? AND started_at <= ? LIMIT 1`)
    const same = candidates.find(({ payload }) => !payload.truncated && comparable(parsed(payload.input)) === input)
      // 전체 내용이 없어 비교할 수 없으면, 이 요청의 것일 수 있는 호출이 모두 끝났는지 본다.
      ?? candidates.find(({ payload, createdAt }) => payload.truncated && !running.get(workId, payload.toolName, createdAt))
    // 똑같은 호출이 나란히 돌면 어느 것의 결과인지 알 수 없어 먼저 물은 것을 닫는다. 내용이 같아 바뀌어도 사용자가 정하는 일은 같다.
    if (same) this.closeAll([same], ON_PC)
  }

  /** 메인의 턴이 끝났다. 오류로 끝났으면 서브에이전트는 아직 돌 수 있어 그 요청은 둔다. */
  turnEnded(workId: string, { failed = false } = {}): void {
    this.closeAll(this.pending(workId).filter(({ payload }) => !failed || payload.source !== 'subagent'), ON_PC)
  }

  agentEnded(workId: string, agentId: string): void {
    this.closeAll(this.pending(workId).filter(({ payload }) => payload.agentId === agentId), ON_PC)
  }

  sessionEnded(workId: string, sessionId: string): void {
    this.closeAll(this.pending(workId).filter(({ payload }) => sessionOf(payload.session) === sessionId), ON_PC)
  }

  /** 세션이 연결되거나 바뀌었다. 다른 세션이 물은 것은 닫고, 이 세션에 전하지 못한 판정은 다시 보낸다. */
  sessionOpened(workId: string, session: string): void {
    this.closeAll(this.pending(workId).filter(({ payload }) => payload.session !== session), '물은 세션이 끝나 전할 수 없습니다')
    const unsent = this.ctx.db
      .prepare(
        `SELECT id, request_id AS requestId, state FROM approvals WHERE work_id = ? AND kind = 'tool' AND state IN ('approved', 'rejected')
         AND sent_at IS NULL AND json_extract(payload, '$.session') = ? ORDER BY rowid`,
      )
      .all(workId, session) as { id: string; requestId: string; state: string }[]
    for (const { id, requestId, state } of unsent) {
      const behavior = state === 'approved' ? 'allow' : 'deny'
      // 그사이 실행을 취소했다.
      if (behavior === 'allow' && this.opts.engine.toolsBlocked(workId) !== undefined) continue
      // 실패는 send가 이벤트로 남겼다. 여기까지 온 거부는 lease를 잃은 것이고 새 Hub가 다시 한다.
      this.send(workId, id, requestId, behavior).catch(() => {})
    }
  }

  /** 사용자의 판정. 저장한 뒤에 보내고, 보내지 못했으면 sent가 false다. */
  async decide(approvalId: string, behavior: 'allow' | 'deny', by: { user: string }): Promise<DecideResult & { sent?: boolean }> {
    const { db, clock } = this.ctx
    const decided = writeTx(this.ctx, () => {
      const found = db.prepare('SELECT work_id, kind, request_id, payload, state FROM approvals WHERE id = ?').get(approvalId) as
        | { work_id: string; kind: string; request_id: string; payload: string; state: ApprovalState }
        | undefined
      if (!found) throw new NotFound(`승인이 없습니다: ${approvalId}`)
      if (found.kind !== 'tool') throw new Refused(`도구 승인이 아닙니다: ${approvalId}`)
      if (found.state !== 'pending') return { state: found.state }
      const { work_id: workId, request_id: requestId } = found
      if (this.opts.transport.sessionKey(workId) !== (JSON.parse(found.payload) as ToolPayload).session) {
        throw new Refused('물은 세션이 연결되어 있지 않아 전할 수 없습니다. 다시 연결된 뒤에 하거나 PC의 터미널에서 답하세요')
      }
      const blocked = behavior === 'allow' ? this.opts.engine.toolsBlocked(workId) : undefined
      if (blocked !== undefined) throw new Refused('취소했거나 끝난 실행의 일이라 허용할 수 없습니다. 거절은 할 수 있습니다')
      const state = behavior === 'allow' ? 'approved' as const : 'rejected' as const
      transition(this.ctx, 'approval', approvalId, state)
      db.prepare(`UPDATE approvals SET decided_by = ?, decided_via = 'web', decided_at = ? WHERE id = ?`).run(by.user, clock.now(), approvalId)
      return { state, workId, requestId }
    })
    if (decided.workId === undefined) return { applied: false, state: decided.state }
    return { applied: true, state: decided.state, sent: await this.send(decided.workId, approvalId, decided.requestId, behavior) }
  }

  /** 기록하기 전에 꺼지면 같은 판정이 또 나갈 수 있다. Claude는 기다리지 않는 id의 판정을 버린다. */
  private async send(workId: string, id: string, requestId: string, behavior: 'allow' | 'deny'): Promise<boolean> {
    const { db, clock } = this.ctx
    let sent = true
    try {
      await this.opts.transport.answerPermission(workId, requestId, behavior)
    } catch {
      sent = false
    }
    writeTx(this.ctx, () => {
      if (sent) db.prepare('UPDATE approvals SET sent_at = ? WHERE id = ?').run(clock.now(), id)
      else appendEvent(db, { type: 'approvals.send_failed', workId, payload: { id } }, clock.now())
    })
    return sent
  }

  private pending(workId: string): Pending[] {
    const rows = this.ctx.db
      .prepare(`SELECT id, payload, created_at AS createdAt FROM approvals WHERE work_id = ? AND kind = 'tool' AND state = 'pending' ORDER BY rowid`)
      .all(workId) as (Omit<Pending, 'payload'> & { payload: string })[]
    return rows.map((row) => ({ ...row, payload: JSON.parse(row.payload) as ToolPayload }))
  }

  private closeAll(approvals: Pending[], reason: string): void {
    if (approvals.length > 0) writeTx(this.ctx, () => approvals.forEach(({ id }) => this.close(id, reason)))
  }

  private close(id: string, reason: string): void {
    transition(this.ctx, 'approval', id, 'invalidated', { reason })
    this.ctx.db.prepare('UPDATE approvals SET reason = ? WHERE id = ?').run(reason, id)
  }

  private shown(preview: string): Pick<ToolPayload, 'input' | 'truncated'> {
    const value = parsed(preview)
    const cleaned = value === undefined ? this.opts.records.clean(preview) : JSON.stringify(this.opts.records.cleanValue(value))
    const input = clip(cleaned)
    return { input, truncated: value === undefined || OMITTED.test(preview) || cleaned !== stringify(value) || input !== cleaned }
  }

  private near(workId: string) {
    const now = this.ctx.clock.now()
    const { asks = [], hooks = [] } = this.recent.get(workId) ?? {}
    // 가장 오래된 요청이 볼 수 있는 hook까지 남긴다.
    const fresh = ({ at }: Seen) => now - at <= 2 * NEAR_MS
    const kept = { asks: asks.filter(fresh), hooks: hooks.filter(fresh) }
    this.recent.set(workId, kept)
    return kept
  }

  /** 가까운 요청의 출처를 다시 정한다. 뒤에 온 것 때문에 알던 출처를 모르게 될 수도 있다. writeTx 안에서만 부른다. */
  private match(workId: string, sessionId: string, toolName: string, created?: string): void {
    const { db, clock } = this.ctx
    const recent = this.near(workId)
    const asks = recent.asks.filter((a) => a.sessionId === sessionId && a.toolName === toolName)
    const hooks = recent.hooks.filter((a) => a.sessionId === sessionId && a.toolName === toolName)
    const near = (a: Seen, b: Seen) => Math.abs(a.at - b.at) <= NEAR_MS
    const pending = new Map(this.pending(workId).map((p) => [p.id, p.payload]))
    for (const ask of asks) {
      const payload = pending.get(ask.id)
      if (!payload || clock.now() - ask.at > NEAR_MS) continue
      const [hook, ...others] = hooks.filter((x) => near(x, ask))
      // 요청이 둘이면 이 hook이 어느 요청의 것인지 알 수 없다.
      const known = hook && others.length === 0 && !asks.some((other) => other !== ask && near(other, hook))
      const { source: _source, agentId: _agentId, agentType: _agentType, ...rest } = payload
      const next: ToolPayload = !known ? { ...rest, source: 'unknown' }
        : hook.agentId === undefined ? { ...rest, source: 'main' }
        : { ...rest, source: 'subagent', agentId: hook.agentId, agentType: hook.agentType }
      if (next.source === payload.source && next.agentId === payload.agentId) continue
      db.prepare('UPDATE approvals SET payload = ? WHERE id = ?').run(JSON.stringify(next), ask.id)
      if (ask.id !== created) appendEvent(db, { type: 'approvals.updated', workId, payload: { id: ask.id } }, clock.now())
    }
  }
}

/** instance_id:session_id의 뒤쪽 */
const sessionOf = (key: string): string => key.slice(key.indexOf(':') + 1)

/** 너무 깊어 만들 수 없으면 undefined */
function stringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** 비교할 글. Claude Code는 미리보기의 공백을 하나로 합친다. */
const comparable = (value: unknown): string => JSON.stringify(value, (_, v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : v)) ?? ''
