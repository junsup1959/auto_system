// Claude Code의 hook이 알린 것을 엔진, 기록, 승인에 전한다(9.4). 답은 도구를 막거나 턴을 이어 가게 할 때만 있다.
import { BRIDGE_TOOL_PREFIX, type HookInput, hookInputSchema } from '@hub/protocol'
import { BadRequest } from '../api/parse.ts'
import { appendEvent } from '../db/events.ts'
import { type Ctx, writeTx } from '../db/lease.ts'
import type { Engine } from '../engine/engine.ts'
import { NotFound } from '../errors.ts'
import type { ChannelTransport } from './channel.ts'
import type { Permissions } from './permissions.ts'
import type { Records } from './records.ts'

/** 이 종류가 돌고 있으면 메인이 멈춰도 턴이 끝난 것이 아니다. 끝나면 메인이 이어서 일한다. */
const BACKGROUND: readonly (string | undefined)[] = ['subagent', 'shell']
/** 공식 문서에는 running만 있다. 모르는 상태는 돌고 있는 것으로 본다. 끝난 것으로 잘못 보면 일하는 세션에 보고를 재촉한다. */
const OVER = /^(completed|succeeded|done|failed|error|killed|stopped|cancell?ed|timed_?out)$/i

/** 창마다 기억하는 끝난 세션의 수. 늦은 hook은 바로 앞 세션의 것이다. */
const MAX_ENDED = 20

/** windowId는 hook이 알린 창이다. 없을 수 있다. */
type Handler = (workId: string, input: HookInput, windowId: string | undefined) => object | void

export interface HooksOptions {
  ctx: Ctx
  engine: Pick<Engine, 'toolsBlocked' | 'turnEnded' | 'turnFailed'>
  channel: Pick<ChannelTransport, 'sessionStarted' | 'sessionEnded' | 'seen'>
  permissions: Permissions
  records: Records
  /** 엔진이 바로 다음 일을 하게 한다. */
  kick(): void
  log(what: string, error?: unknown): void
}

export class SessionHooks {
  private readonly opts: HooksOptions
  /** 창의 id -> 업무를 맡은 동안 그 창에서 끝난 세션. 다른 창은 같은 세션을 /resume으로 열었을 수 있다. 늦게 온 hook이 지금 세션을 되돌리지 못하게 한다. */
  private readonly ended = new Map<string, Set<string>>()
  /** 창을 알리지 않는 hook이 온 업무 */
  private readonly windowless = new Set<string>()
  private readonly handlers: Map<string, Handler>

  constructor(opts: HooksOptions) {
    this.opts = opts
    this.handlers = new Map<string, Handler>([
      ['SessionStart', (...args) => this.sessionStart(...args)],
      ['SessionEnd', (...args) => this.sessionEnd(...args)],
      ['PreToolUse', (...args) => this.preToolUse(...args)],
      ['PostToolUse', (...args) => this.toolEnded('done', ...args)],
      ['PostToolUseFailure', (...args) => this.toolEnded('failed', ...args)],
      ['PermissionRequest', (workId, input, windowId) => {
        required(input, 'tool_name')
        if (this.isCurrent(workId, input, windowId)) opts.permissions.noticed(workId, input)
      }],
      ['SubagentStart', (workId, input, windowId) => {
        required(input, 'agent_id')
        opts.records.agentStarted(workId, input, this.isCurrent(workId, input, windowId))
      }],
      ['SubagentStop', (workId, input, windowId) => {
        required(input, 'agent_id')
        const known = opts.records.agentStopped(workId, input.agent_id!)
        if (this.isCurrent(workId, input, windowId) && known) opts.permissions.agentEnded(workId, input.agent_id!)
      }],
      ['Stop', (...args) => this.stop(...args)],
      ['StopFailure', (...args) => this.stopFailure(...args)],
    ])
  }

  /** 돌려준 것이 hook의 답이다. 없으면 빈 답이다. 던지면 2xx가 아닌 답이 되어 Claude는 하던 대로 한다. */
  handle(workId: string, event: string, body: unknown, windowId?: string): object | undefined {
    const handler = this.handlers.get(event)
    if (!handler) {
      // 이름은 요청에 적힌 글이라 남기지 않는다.
      this.opts.log('처리하지 않는 hook 이벤트가 왔습니다')
      throw new NotFound('처리하지 않는 hook 이벤트입니다')
    }
    try {
      const parsed = hookInputSchema.safeParse(body)
      if (!parsed.success) throw new BadRequest(parsed.error.issues.map(({ path, message }) => ({ path: path.join('.'), message })))
      const known = knownWindow(windowId)
      if (known === undefined) this.quietly(() => this.windowMissing(workId))
      return handler(workId, parsed.data, known) ?? undefined
    } catch (error) {
      if (error instanceof BadRequest) this.opts.log(`hook의 입력을 읽을 수 없습니다: ${event} (${error.problems.map((p) => p.path).join(', ')})`)
      throw error
    }
  }

  private preToolUse(workId: string, input: HookInput, windowId: string | undefined): object | undefined {
    // 막을지를 먼저 정한다. 어느 창의 것이든, 아래에서 무엇이 실패해도 막을 것은 막는다.
    const reason = reachesBridge(input.tool_name) ? undefined : this.opts.engine.toolsBlocked(workId)
    if (reason === undefined) required(input, 'tool_name')
    this.quietly(() => this.opts.records.started(workId, input, { denied: reason !== undefined, current: this.isTurn(workId, input, windowId) }))
    if (reason === undefined) return undefined
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
  }

  private toolEnded(status: 'done' | 'failed', workId: string, input: HookInput, windowId: string | undefined): void {
    required(input, 'tool_name')
    const current = this.isCurrent(workId, input, windowId)
    const call = this.opts.records.ended(workId, input, { status, current })
    if (current) this.opts.permissions.callEnded(workId, call)
  }

  private stop(workId: string, input: HookInput, windowId: string | undefined): object | undefined {
    if (input.agent_id !== undefined || !this.isTurn(workId, input, windowId)) return undefined
    if (input.background_tasks?.some(({ type, status }) => BACKGROUND.includes(type) && !OVER.test(String(status)))) return undefined
    this.quietly(() => this.opts.records.unfinished(workId))
    this.quietly(() => this.opts.permissions.turnEnded(workId))
    // 물었다고 저장한 뒤에 실패하면 묻지 못한 채로 다음 턴이 확인으로 넘어가므로 마지막에 한다.
    const { ask } = this.opts.engine.turnEnded(workId)
    this.opts.kick()
    return ask === undefined ? undefined : { decision: 'block', reason: ask }
  }

  private stopFailure(workId: string, input: HookInput, windowId: string | undefined): void {
    if (input.agent_id !== undefined || !this.isTurn(workId, input, windowId)) return
    this.quietly(() => this.opts.permissions.turnEnded(workId, { failed: true }))
    this.opts.engine.turnFailed(workId, input.error ?? 'unknown')
    this.opts.kick()
  }

  private sessionStart(workId: string, { session_id: sessionId }: HookInput, windowId: string | undefined): void {
    const stored = this.stored(workId, windowId)
    if (!stored) return
    // /resume으로 앞 세션에 돌아왔을 수 있다.
    this.ended.get(windowId!)?.delete(sessionId)
    this.changed(workId, windowId!, stored.sessionId, sessionId)
  }

  private sessionEnd(workId: string, input: HookInput, windowId: string | undefined): void {
    if (!this.isCurrent(workId, input, windowId)) return
    this.over(windowId!, input.session_id)
    this.opts.channel.sessionEnded(workId, input.session_id)
    this.opts.permissions.sessionEnded(workId, input.session_id)
    this.opts.records.unfinished(workId)
  }

  /** 이 업무를 맡은 창의 지금 세션이 보냈는가. 아니면 기록만 한다. */
  private isCurrent(workId: string, { session_id: sessionId }: HookInput, windowId: string | undefined): boolean {
    if (this.stored(workId, windowId)?.sessionId !== sessionId) return false
    this.quietly(() => this.opts.channel.seen(workId))
    return true
  }

  /** 같은 창의 메인이 턴 안에서 보냈는데 세션이 다르면, Hub가 SessionStart를 놓쳤거나 창이 거절된 동안 바뀐 것이다. */
  private isTurn(workId: string, input: HookInput, windowId: string | undefined): boolean {
    const stored = this.stored(workId, windowId)
    // SessionEnd 뒤에 온 것은 늦은 것이다. 끝나지 않았던 세션이면 channel이 endedAt을 비운다.
    if (this.isCurrent(workId, input, windowId)) return stored?.endedAt === null
    const { session_id: sessionId, agent_id: agentId } = input
    if (agentId !== undefined || !stored || this.ended.get(windowId!)?.has(sessionId)) return false
    this.changed(workId, windowId!, stored.sessionId, sessionId)
    return true
  }

  private changed(workId: string, windowId: string, from: string | null, to: string): void {
    if (from !== null && from !== to) this.over(windowId, from)
    this.opts.channel.sessionStarted(workId, to)
  }

  private over(windowId: string, sessionId: string): void {
    const ids = this.ended.get(windowId) ?? new Set()
    this.ended.set(windowId, ids.add(sessionId))
    if (ids.size > MAX_ENDED) ids.delete(ids.values().next().value!)
  }

  /** 이대로면 턴의 끝을 알 수 없어 실행이 멈춘 채 진행 중으로 보인다. */
  private windowMissing(workId: string): void {
    const { ctx, log } = this.opts
    log(`hook에 X-Hub-Window 헤더가 없어 턴의 끝과 세션의 변경을 처리하지 못합니다: ${workId}`)
    if (this.windowless.has(workId)) return
    writeTx(ctx, () => appendEvent(ctx.db, { type: 'sessions.window_missing', workId, payload: {} }, ctx.clock.now()))
    this.windowless.add(workId)
  }

  /** hello가 저장한 창과 같을 때만 있다. 끊긴 동안에도 마지막 창으로 가린다. */
  private stored(workId: string, windowId: string | undefined): { sessionId: string | null; endedAt: number | null } | undefined {
    if (!windowId) return undefined
    return this.opts.ctx.db.prepare('SELECT session_id AS sessionId, ended_at AS endedAt FROM sessions WHERE work_id = ? AND window_id = ?').get(workId, windowId) as
      | { sessionId: string | null; endedAt: number | null }
      | undefined
  }

  /** 하나가 실패해도 나머지는 한다. 저장하지 못한 것은 기록에 남는다. */
  private quietly(work: () => void): void {
    try {
      work()
    } catch (error) {
      this.opts.log('hook이 알린 것을 저장하지 못했습니다', error)
    }
  }
}

/**
 * 막힌 세션도 취소에 ack할 수 있어야 한다. 도구가 많으면 Claude Code는 bridge 도구를 ToolSearch로 찾은 뒤에만 부를 수 있다.
 * ToolSearch는 도구의 설명을 읽기만 한다.
 */
const reachesBridge = (name: string | undefined): boolean => name === 'ToolSearch' || (name?.startsWith(BRIDGE_TOOL_PREFIX) ?? false)

/** 창을 알렸으면 그 id. 허용 목록에 없는 환경 변수는 빈 글이 되고, 바뀌지 않은 이름이 그대로 올 수도 있다. */
export const knownWindow = (windowId: string | undefined): string | undefined => (windowId && !windowId.startsWith('$') ? windowId : undefined)

function required(input: HookInput, key: 'tool_name' | 'agent_id'): void {
  if (!input[key]) throw new BadRequest([{ path: key, message: '필요한 값입니다' }])
}
