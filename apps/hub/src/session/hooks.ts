// Claude Code의 hook이 알린 것을 엔진, 기록, 승인에 전한다(9.4). 답은 도구를 막거나 턴을 이어 가게 할 때만 있다.
import { BRIDGE_TOOL_PREFIX, type HookInput, hookInputSchema } from '@hub/protocol'
import { BadRequest } from '../api/parse.ts'
import type { Ctx } from '../db/lease.ts'
import type { Engine } from '../engine/engine.ts'
import { NotFound } from '../errors.ts'
import type { ChannelTransport } from './channel.ts'
import type { Permissions } from './permissions.ts'
import type { Records } from './records.ts'

/** 이 종류가 돌고 있으면 메인이 멈춰도 턴이 끝난 것이 아니다. 끝나면 메인이 이어서 일한다. */
const BACKGROUND: readonly (string | undefined)[] = ['subagent', 'shell']

type Handler = (workId: string, input: HookInput) => object | void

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
  /** 업무마다 지금 세션이 아닌 것으로 아는 session_id. 끝난 세션이거나, 업무를 맡지 못한 다른 창이다. */
  private readonly others = new Map<string, Set<string>>()
  private readonly handlers: Map<string, Handler>

  constructor(opts: HooksOptions) {
    this.opts = opts
    this.handlers = new Map<string, Handler>([
      ['SessionStart', (workId, input) => this.sessionStart(workId, input)],
      ['SessionEnd', (workId, input) => this.sessionEnd(workId, input)],
      ['PreToolUse', (workId, input) => this.preToolUse(workId, input)],
      ['PostToolUse', (workId, input) => this.toolEnded(workId, input, 'done')],
      ['PostToolUseFailure', (workId, input) => this.toolEnded(workId, input, 'failed')],
      ['PermissionRequest', (workId, input) => {
        required(input, 'tool_name')
        opts.permissions.noticed(workId, input)
      }],
      ['SubagentStart', (workId, input) => {
        required(input, 'agent_id')
        opts.records.agentStarted(workId, input)
      }],
      ['SubagentStop', (workId, input) => {
        required(input, 'agent_id')
        if (opts.records.agentStopped(workId, input.agent_id!)) opts.permissions.agentEnded(workId, input.agent_id!)
      }],
      ['Stop', (workId, input) => this.stop(workId, input)],
      ['StopFailure', (workId, input) => this.stopFailure(workId, input)],
    ])
  }

  /** 돌려준 것이 hook의 답이다. 없으면 빈 답이다. 던지면 2xx가 아닌 답이 되어 Claude는 하던 대로 한다. */
  handle(workId: string, event: string, body: unknown): object | undefined {
    const handler = this.handlers.get(event)
    if (!handler) {
      // 이름은 요청에 적힌 글이라 남기지 않는다.
      this.opts.log('처리하지 않는 hook 이벤트가 왔습니다')
      throw new NotFound('처리하지 않는 hook 이벤트입니다')
    }
    try {
      const parsed = hookInputSchema.safeParse(body)
      if (!parsed.success) throw new BadRequest(parsed.error.issues.map(({ path, message }) => ({ path: path.join('.'), message })))
      return handler(workId, parsed.data) ?? undefined
    } catch (error) {
      if (error instanceof BadRequest) this.opts.log(`hook의 입력을 읽을 수 없습니다: ${event} (${error.problems.map((p) => p.path).join(', ')})`)
      throw error
    } finally {
      this.quietly(() => this.opts.channel.seen(workId))
    }
  }

  private preToolUse(workId: string, input: HookInput): object | undefined {
    // 막을지를 먼저 정한다. 아래에서 무엇이 실패해도 막을 것은 막는다.
    const reason = reachesBridge(input.tool_name) ? undefined : this.opts.engine.toolsBlocked(workId)
    if (reason === undefined) required(input, 'tool_name')
    this.quietly(() => this.isCurrent(workId, input))
    this.quietly(() => this.opts.records.started(workId, input, reason !== undefined))
    if (reason === undefined) return undefined
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
  }

  private toolEnded(workId: string, input: HookInput, status: 'done' | 'failed'): void {
    required(input, 'tool_name')
    this.opts.permissions.callEnded(workId, this.opts.records.ended(workId, input, status))
  }

  private stop(workId: string, input: HookInput): object | undefined {
    if (input.agent_id !== undefined || !this.isCurrent(workId, input)) return undefined
    if (input.background_tasks?.some(({ type }) => BACKGROUND.includes(type))) return undefined
    this.quietly(() => this.opts.records.unfinished(workId))
    this.quietly(() => this.opts.permissions.turnEnded(workId))
    // 물었다고 저장한 뒤에 실패하면 묻지 못한 채로 다음 턴이 확인으로 넘어가므로 마지막에 한다.
    const { ask } = this.opts.engine.turnEnded(workId)
    this.opts.kick()
    return ask === undefined ? undefined : { decision: 'block', reason: ask }
  }

  private stopFailure(workId: string, input: HookInput): void {
    if (input.agent_id !== undefined || !this.isCurrent(workId, input)) return
    this.quietly(() => this.opts.permissions.turnEnded(workId, { failed: true }))
    this.opts.engine.turnFailed(workId, input.error ?? 'unknown')
    this.opts.kick()
  }

  private sessionStart(workId: string, { session_id: sessionId, source }: HookInput): void {
    this.opts.channel.sessionStarted(workId, sessionId, source ?? 'startup')
    if (this.stored(workId) === sessionId) this.others.get(workId)?.delete(sessionId)
    else this.other(workId, sessionId)
  }

  private sessionEnd(workId: string, { session_id: sessionId }: HookInput): void {
    const current = this.stored(workId) === sessionId
    this.opts.channel.sessionEnded(workId, sessionId)
    this.other(workId, sessionId)
    this.opts.permissions.sessionEnded(workId, sessionId)
    if (current) this.opts.records.unfinished(workId)
  }

  /** 지금 세션의 것인가. 모르는 세션의 메인이 보냈으면 Hub가 꺼진 사이 SessionStart를 놓친 것이므로 세션이 바뀐 것으로 본다. */
  private isCurrent(workId: string, { session_id: sessionId, agent_id: agentId }: HookInput): boolean {
    if (this.stored(workId) === sessionId) return true
    if (agentId !== undefined || this.others.get(workId)?.has(sessionId)) return false
    this.opts.channel.sessionStarted(workId, sessionId, 'resume')
    return true
  }

  private stored(workId: string): string | null | undefined {
    return this.opts.ctx.db.prepare('SELECT session_id FROM sessions WHERE work_id = ?').pluck().get(workId) as string | null | undefined
  }

  private other(workId: string, sessionId: string): void {
    const known = this.others.get(workId) ?? new Set()
    this.others.set(workId, known.add(sessionId))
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

function required(input: HookInput, key: 'tool_name' | 'agent_id'): void {
  if (!input[key]) throw new BadRequest([{ path: key, message: '필요한 값입니다' }])
}
