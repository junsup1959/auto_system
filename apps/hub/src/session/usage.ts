// 세션이 쓴 토큰의 수(9.1). Claude Code가 OpenTelemetry 로그(OTLP http/json)로 보내는 claude_code.api_request를 읽는다.
// 숫자, 모델, query_source, 서브에이전트의 이름, 요청 id, 시각만 저장한다. 기록에는 계정 정보가 있어 오류와 로그에도 옮기지 않는다.
import { createHash, randomUUID } from 'node:crypto'
import type { RunDetail, Tokens } from '@hub/protocol'
import { BadRequest } from '../api/parse.ts'
import { appendEvent } from '../db/events.ts'
import { type Ctx, writeTx } from '../db/lease.ts'
import type { Db } from '../db/open.ts'
import { knownWindow } from './hooks.ts'

/** 단계가 끝난 뒤 이만큼 안의 요청은 그 단계의 것이다. 세션은 완료를 보고한 뒤에 턴을 마무리한다. */
const GRACE_MS = 60_000
/** 읽지 못한 묶음에 들어 있었을 시간. 세션은 5초마다 보내고 실패하면 잠시 다시 보낸다. (자체 결정) */
const LOST_MS = 60_000
/** 요청 하나의 토큰 수로 볼 수 있는 가장 큰 값 (자체 결정) */
const MAX_TOKENS = 100_000_000
const MAX_SEQ = 1_000_000_000
const MAX_NAME = 200
/** 같은 PC의 시각이라 앞서지 않는다. 이보다 앞선 것은 잘못된 값이다. */
const MAX_AHEAD_MS = 86_400_000

export interface Call extends Tokens {
  requestId: string
  at: number
  source: string
  agent: string | null
  model: string | null
}
/** 번호가 있는 이벤트 */
interface Numbered {
  seq: number
  at: number
}
/** 사용량이 빠졌을 수 있는 시간 */
type Hole = [from: number, to: number]

export class Usage {
  private readonly ctx: Ctx
  private readonly log: (what: string, error?: unknown) => void
  /** 이미 알린 `업무 이유` */
  private readonly told = new Set<string>()

  constructor({ ctx, log }: { ctx: Ctx; log(what: string, error?: unknown): void }) {
    this.ctx = ctx
    this.log = log
  }

  /** 한 묶음을 저장하고 읽지 못한 기록의 수를 돌려준다. 같은 묶음이 다시 와도 한 번만 센다. 본문을 읽을 수 없으면 BadRequest다. */
  store(workId: string, body: unknown, windowId?: string): number {
    const now = this.ctx.clock.now()
    const window = knownWindow(windowId)
    const { calls, numbered, holes, rejected, unnumbered, span } = readUsage(body, now)
    // 어느 창인지 모르면 빠진 번호를 찾을 수 없다. 숫자는 저장하고 모두 받았다고는 하지 않는다.
    if (window === undefined && span) holes.push(span)
    if (calls.length + numbered.length + holes.length === 0) return 0
    writeTx(this.ctx, () => {
      const mine = window === undefined || this.follow(workId, window, numbered, holes)
      for (const call of calls) this.insert(workId, call, mine ? this.stepAt(workId, call.at) : undefined)
      if (mine) for (const hole of holes) this.markPartial(workId, hole)
    })
    if (window === undefined && span) this.tell(workId, 'window', '사용량에 X-Hub-Window 헤더가 없어 빠진 것이 있는지 알 수 없습니다')
    if (unnumbered) this.tell(workId, 'sequence', '사용량에 event.sequence가 없어 빠진 것이 있는지 알 수 없습니다')
    if (rejected > 0) this.tell(workId, 'unreadable', '사용량의 기록 일부를 읽을 수 없습니다')
    return rejected
  }

  /** 본문을 통째로 읽지 못했다. 보내는 쪽은 그 묶음을 버린다. 던지지 않는다. */
  unreadable(workId: string): void {
    const now = this.ctx.clock.now()
    try {
      writeTx(this.ctx, () => this.markPartial(workId, [now - LOST_MS, now]))
      this.tell(workId, 'unreadable', '사용량의 본문을 읽을 수 없습니다')
    } catch (error) {
      this.log('사용량이 빠졌다고 남기지 못했습니다', error)
    }
  }

  /**
   * 창의 번호를 이어 보고 건너뛴 시간을 holes에 넣는다. 업무를 맡은 적이 있는 창이면 true다.
   * 다시 왔거나 늦게 온 번호는 넘긴다. 늦게 온 묶음의 숫자는 더하지만 빠졌다는 표시는 지우지 않는다.
   */
  private follow(workId: string, window: string, numbered: Numbered[], holes: Hole[]): boolean {
    const { db } = this.ctx
    const row = db.prepare('SELECT accepted, last_seq AS seq, last_at AS at FROM usage_windows WHERE work_id = ? AND window_id = ?').get(workId, window) as
      | (Numbered & { accepted: number })
      | undefined
    const accepted = row?.accepted === 1 || db.prepare('SELECT 1 FROM sessions WHERE work_id = ? AND window_id = ?').get(workId, window) !== undefined
    // 새 창의 앞부분이 빠졌으면 앞 창의 마지막 기록 뒤부터가 이 창의 시간이다.
    const before = () => db.prepare('SELECT COALESCE(MAX(last_at), 0) FROM usage_windows WHERE work_id = ? AND accepted = 1').pluck().get(workId) as number
    let last: Numbered = row ?? { seq: -1, at: before() }
    for (const next of numbered.sort((a, b) => a.seq - b.seq)) {
      if (next.seq <= last.seq) continue
      if (next.seq > last.seq + 1) holes.push([Math.min(last.at, next.at), next.at])
      last = next
    }
    if (last.seq !== (row?.seq ?? -1) || Number(accepted) !== (row?.accepted ?? 0)) {
      db.prepare(
        `INSERT INTO usage_windows (work_id, window_id, accepted, last_seq, last_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (work_id, window_id) DO UPDATE SET accepted = excluded.accepted, last_seq = excluded.last_seq, last_at = excluded.last_at`,
      ).run(workId, window, Number(accepted), last.seq, last.at)
    }
    return accepted
  }

  private insert(workId: string, call: Call, step: { id: string; runId: string } | undefined): void {
    this.ctx.db
      .prepare(
        `INSERT INTO usage (id, work_id, run_id, step_id, source, agent_name, model, input, output, cache_read, cache_creation, request_id, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (request_id) DO NOTHING`,
      )
      .run(
        randomUUID(), workId, step?.runId ?? null, step?.id ?? null, call.source, call.agent, call.model,
        call.input, call.output, call.cacheRead, call.cacheCreation, call.requestId, call.at,
      )
  }

  /** 그 시각에 하던 agent 단계. 없으면 그 앞 60초 안에 끝난 것이다. */
  private stepAt(workId: string, at: number): { id: string; runId: string } | undefined {
    return this.ctx.db
      .prepare(
        `SELECT s.id, s.run_id AS runId FROM steps s JOIN runs r ON r.id = s.run_id
         WHERE r.work_id = @workId AND s.kind = 'agent' AND s.started_at <= @at AND (s.ended_at IS NULL OR s.ended_at >= @at - ${GRACE_MS})
         ORDER BY (s.ended_at IS NULL OR s.ended_at >= @at) DESC, s.started_at DESC, s.rowid DESC LIMIT 1`,
      )
      .get({ workId, at }) as { id: string; runId: string } | undefined
  }

  /** 빠진 요청이 붙었을 수 있는 실행에 표시한다. 기준은 stepAt과 같다. */
  private markPartial(workId: string, [from, to]: Hole): void {
    this.ctx.db
      .prepare(
        `UPDATE runs SET usage_partial = 1 WHERE work_id = @workId AND usage_partial = 0 AND EXISTS (
           SELECT 1 FROM steps s WHERE s.run_id = runs.id AND s.kind = 'agent' AND s.started_at <= @to
             AND (s.ended_at IS NULL OR s.ended_at >= @from - ${GRACE_MS}))`,
      )
      .run({ workId, from, to })
  }

  /** 묶음마다 되풀이되므로 이벤트는 업무와 이유마다 한 번만 남긴다. */
  private tell(workId: string, reason: 'window' | 'sequence' | 'unreadable', what: string): void {
    this.log(`${what}: ${workId}`)
    const key = `${workId} ${reason}`
    if (this.told.has(key)) return
    writeTx(this.ctx, () => appendEvent(this.ctx.db, { type: 'sessions.usage_unchecked', workId, payload: { reason } }, this.ctx.clock.now()))
    this.told.add(key)
  }
}

/** 실행이 쓴 토큰. 받은 기록이 없으면 null이다. */
export function runUsage(db: Db, runId: string): RunDetail['usage'] {
  const rows = db
    .prepare(
      `SELECT source, SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cacheRead, SUM(cache_creation) AS cacheCreation
       FROM usage WHERE run_id = ? GROUP BY source`,
    )
    .all(runId) as (Tokens & { source: string })[]
  if (rows.length === 0) return null
  const none = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheCreation: 0 })
  const sums = { main: none(), subagents: none(), other: none() }
  for (const { source, ...tokens } of rows) {
    const sum = sums[usageGroup(source)]
    for (const key of Object.keys(sum) as (keyof Tokens)[]) sum[key] += tokens[key]
  }
  return { ...sums, partial: db.prepare('SELECT usage_partial FROM runs WHERE id = ?').pluck().get(runId) === 1 }
}

/** 메인은 repl_main_thread(공식 문서와 같음), 서브에이전트는 agent:builtin:Explore처럼 온다. 통계(metric)가 쓰는 main과 subagent도 받고, quota_check처럼 모르는 것은 other다. */
export function usageGroup(source: string): 'main' | 'subagents' | 'other' {
  if (source === 'repl_main_thread' || source === 'main') return 'main'
  return source === 'subagent' || source.startsWith('agent:') ? 'subagents' : 'other'
}

// OTLP 읽기. 기록 하나가 틀려도 나머지는 읽는다.

/** 한 묶음에서 요청과 번호를 꺼낸다. 본문을 읽을 수 없으면 BadRequest다. scripts/measure-cli.ts도 쓴다. */
export function readUsage(body: unknown, now: number): { calls: Call[]; numbered: Numbered[]; holes: Hole[]; rejected: number; unnumbered: boolean; span: Hole | undefined } {
  const calls: Call[] = []
  const numbered: Numbered[] = []
  const holes: Hole[] = []
  let rejected = 0
  let unnumbered = false
  let span: Hole | undefined
  const reject = (hole: Hole) => {
    rejected++
    holes.push(hole)
  }
  /** 목록 안의 객체들 */
  const items = (value: unknown): Record<string, unknown>[] => {
    if (value === undefined) return []
    if (!Array.isArray(value)) {
      reject([now - LOST_MS, now])
      return []
    }
    return value.filter((item) => isObject(item) || void reject([now - LOST_MS, now]))
  }

  if (!isObject(body) || (body.resourceLogs !== undefined && !Array.isArray(body.resourceLogs))) {
    throw new BadRequest([{ path: 'resourceLogs', message: 'OTLP의 로그가 아닙니다' }])
  }
  for (const resource of items(body.resourceLogs)) {
    for (const scope of items(resource.scopeLogs)) {
      for (const record of items(scope.logRecords)) {
        const get = attributesOf(record)
        const found = timeOf(record, get, now)
        const at = found ?? now
        span = [Math.min(span?.[0] ?? at, at), Math.max(span?.[1] ?? at, at)]
        const seq = count(get('event.sequence'), MAX_SEQ)
        if (seq !== undefined) numbered.push({ seq, at })
        const name = get('event.name') ?? scalar(record.body)
        if (name === 'api_request' || name === 'claude_code.api_request') {
          const call = toCall(get, found, seq, now)
          if (!call) reject([at, at])
          else {
            calls.push(call)
            if (seq === undefined) {
              unnumbered = true
              holes.push([at, at])
            }
          }
        } else if (name === undefined && seq === undefined) {
          // 무엇인지 알 수 없다.
          reject([at, at])
        }
      }
    }
  }
  return { calls, numbered, holes, rejected, unnumbered, span }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** AnyValue에서 글자와 수만 꺼낸다. OTLP의 JSON은 64비트 정수를 글자로 적기도 한다. */
function scalar(value: unknown): unknown {
  return isObject(value) ? (value.stringValue ?? value.intValue ?? value.doubleValue) : undefined
}

function attributesOf({ attributes }: Record<string, unknown>): (key: string) => unknown {
  const all = new Map<unknown, unknown>()
  for (const item of Array.isArray(attributes) ? attributes : []) if (isObject(item)) all.set(item.key, scalar(item.value))
  return (key) => all.get(key)
}

/** 0 이상 max 이하의 정수. 글자로 적은 것도 읽는다. */
function count(value: unknown, max: number): number | undefined {
  const n = typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : value
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= max ? n : undefined
}

const name = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value.slice(0, MAX_NAME) : null)

function timeOf({ timeUnixNano }: Record<string, unknown>, get: (key: string) => unknown, now: number): number | undefined {
  const stamp = get('event.timestamp')
  const nano = typeof timeUnixNano === 'string' && !/^\d{1,20}$/.test(timeUnixNano) ? NaN : Number(timeUnixNano ?? NaN)
  const times = [typeof stamp === 'string' ? Date.parse(stamp) : NaN, Math.floor(nano / 1e6)]
  return times.find((t) => t > 0 && t <= now + MAX_AHEAD_MS)
}

function toCall(get: (key: string) => unknown, at: number | undefined, seq: number | undefined, now: number): Call | undefined {
  const input = count(get('input_tokens'), MAX_TOKENS)
  const output = count(get('output_tokens'), MAX_TOKENS)
  const cacheRead = count(get('cache_read_tokens'), MAX_TOKENS)
  const cacheCreation = count(get('cache_creation_tokens'), MAX_TOKENS)
  if (input === undefined || output === undefined || cacheRead === undefined || cacheCreation === undefined) return undefined
  const call = {
    at: at ?? now, input, output, cacheRead, cacheCreation,
    source: name(get('query_source')) ?? '', agent: name(get('agent.name')), model: name(get('model')),
  }
  const requestId = name(get('request_id'))
  if (requestId !== null) return { ...call, requestId }
  // 요청 id가 없으면 내용으로 같은 기록인지 본다. 시각도 없으면 다시 온 것을 두 번 세게 되므로 받지 않는다.
  if (at === undefined) return undefined
  return { ...call, requestId: `none:${createHash('sha256').update(JSON.stringify([call, seq])).digest('hex')}` }
}
