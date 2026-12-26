// 세션이 쓴 도구와 서브에이전트의 기록(9.4). 내용은 비밀값을 가리고 잘라서 두고, 지울 수 없는 이벤트에는 id만 넣는다.
import { createHash, randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import type { HookInput } from '@hub/protocol'
import { appendEvent } from '../db/events.ts'
import { type Ctx, writeTx } from '../db/lease.ts'
import { deliveredInstruction } from '../engine/queue.ts'
import { ENDED_SQL } from '../engine/transition.ts'

const MAX_TEXT = 64 * 1024
/** 도구와 서브에이전트의 이름, 호출 id의 글자 수 */
const MAX_NAME = 200
const KEEP_MS = 30 * 86_400_000
/** 한 번에 지우는 수. 오래 꺼져 있던 뒤에도 다른 일을 막지 않는다. */
const BATCH = 500

const MASK = '[가림]'
/** 이보다 깊은 값은 빼고 저장한다. 끝까지 따라가면 스택이 넘친다. */
const MAX_DEPTH = 100
const TOO_DEEP = '[너무 깊어 생략]'
/** 값의 길이는 정하지 않고 시작만 찾는다. 정규식 하나로 끝까지 맞추면 몇 MB짜리 값에서 스택이 넘친다. */
const HEX = /[0-9a-f]{64}/gi
const PASSWORD = /passw(?:or)?d(?:\\{0,16}["']|\\{1,16}u002[27])?[ \t]{0,20}[=:]{1,3}>?[ \t]{0,20}(\\{0,16}["']|\\{1,16}u002[27])?/gi
/** 아는 방식이면 이름은 남긴다. */
const AUTHORIZATION =
  /authorization(\\{0,16}["']|\\{1,16}u002[27])?[ \t]{0,20}(?:[:=]{1,3}>?|,)[ \t]{0,20}(\\{0,16}["']|\\{1,16}u002[27])?((?:bearer|basic|token|negotiate)[ \t]{1,20})?/gi
/** 헤더 전체를 감싼 따옴표. -H "Authorization: ..." */
const OPENED = /(?:\\{0,16}["']|\\{1,16}u002[27])$/
/** JSON 안의 줄바꿈은 글자 n이라 단어의 가운데로 보인다. */
const API_KEY = /(?:(?<![A-Za-z0-9])|(?<=\\(?:[nrtbf]|u[0-9a-f]{4})))(?:gh[pousr]_(?=[A-Za-z0-9])|github_pat_(?=\w)|sk-(?=[\w-]{8}))/g
const PRIVATE_KEY = /-----BEGIN ([A-Z0-9 ]{0,40})PRIVATE KEY( BLOCK)?-----/g
const SECRET_NAME = /passw(?:or)?d|authorization$/i
/** 따옴표가 있는 이름 뒤에 그대로 적힌 JSON의 값 */
const LITERAL = /(?:null|true|false|-?\d[\d.eE+-]{0,40})(?=\s{0,20}[,}\]])/y

type IsToken = (hex: string) => boolean

/** 비밀값으로 보이는 것을 가린다. 16진수 64자는 파일의 해시일 수도 있어 isToken이 정한다. */
export function redact(text: string, isToken: IsToken = () => false): string {
  // 끝이 없으면 글의 끝까지 키로 본다.
  let out = replaceFrom(text, PRIVATE_KEY, (t, m) => {
    const end = `-----END ${m[1]}PRIVATE KEY${m[2] ?? ''}-----`
    const at = t.indexOf(end, m.index)
    return [MASK, at < 0 ? t.length : at + end.length]
  })
  // 옆에 다른 16진수가 붙어 있어도 찾도록 이어진 것을 통째로 본다.
  out = replaceFrom(out, HEX, (t, m) => {
    const end = next(t, /[^0-9a-f]/gi, m.index)
    return [maskTokens(t.slice(m.index, end), isToken), end]
  })
  out = replaceFrom(out, PASSWORD, (t, m) => {
    const from = m.index + m[0].length
    const end = m[1] === undefined ? Math.max(listEnd(t, from), next(t, /[\s;&|]/g, from)) : quoteEnd(t, from, m[1])
    return [m[0].slice(0, m[0].length - (m[1]?.length ?? 0)) + (m[1] !== undefined || end > from ? MASK : ''), end]
  })
  out = replaceFrom(out, AUTHORIZATION, (t, m) => {
    const from = m.index + m[0].length
    let end = next(t, /[\s"'\\]/g, from)
    if (m[3] === undefined) {
      // 모르는 방식은 값이 여러 단어일 수 있어 닫는 따옴표나 줄의 끝까지 가린다.
      const quote = m[2] ?? (m[1] === undefined ? OPENED.exec(t.slice(Math.max(0, m.index - 21), m.index))?.[0] : undefined)
      if (quote === undefined) {
        const list = listEnd(t, from)
        LITERAL.lastIndex = from
        // JSON의 목록이나 null, 숫자면 같은 줄의 나머지는 남긴다.
        if (m[1] !== undefined && list > from) end = list
        else if (m[1] !== undefined && LITERAL.test(t)) end = LITERAL.lastIndex
        else end = Math.max(list, next(t, /[\r\n]/g, from))
      } else {
        const closed = quoteEnd(t, from, quote)
        end = closed >= from + quote.length && t.slice(closed - quote.length, closed) === quote ? closed - quote.length : closed
      }
    }
    return [m[0] + (end > from ? MASK : ''), end]
  })
  return replaceFrom(out, API_KEY, (t, m) => [MASK, next(t, /[^\w-]/g, m.index)])
}

/** start가 맞은 곳마다 [바꿀 글, 이어서 볼 자리]로 바꾼다. */
function replaceFrom(text: string, start: RegExp, replace: (text: string, match: RegExpExecArray) => [string, number]): string {
  let [out, at] = ['', 0]
  start.lastIndex = 0
  for (let match = start.exec(text); match; match = start.exec(text)) {
    const [replaced, end] = replace(text, match)
    out += text.slice(at, match.index) + replaced
    start.lastIndex = at = end
  }
  return at === 0 ? text : out + text.slice(at)
}

function next(text: string, what: RegExp, from: number): number {
  what.lastIndex = from
  return what.exec(text)?.index ?? text.length
}

/** 여는 것과 같은 따옴표의 뒤. 그 줄에 없으면 줄의 끝이다. */
function quoteEnd(text: string, from: number, quote: string): number {
  // 따옴표 앞에 \가 있으면 JSON 안의 JSON이라 \"가 닫는 따옴표다.
  const stop = quote.length === 1 ? /\\[^\r\n]|["']|[\r\n]/g : /\\{1,16}(?:["']|u002[27])|[\r\n]/g
  stop.lastIndex = from
  for (let m = stop.exec(text); m; m = stop.exec(text)) {
    if (m[0] === quote) return stop.lastIndex
    if (m[0] === '\n' || m[0] === '\r') return m.index
  }
  return text.length
}

/** from에서 시작하는 [ ]나 { }의 뒤. 여러 줄일 수 있다. 시작하지 않으면 from이고, 닫히지 않으면 잘린 것이라 글의 끝이다. */
function listEnd(text: string, from: number): number {
  if (text[from] !== '[' && text[from] !== '{') return from
  const token = /\\{0,16}["']|\\{1,16}u002[27]|[[\]{}]/g
  token.lastIndex = from
  let depth = 0
  for (let m = token.exec(text); m; m = token.exec(text)) {
    if (m[0] === '[' || m[0] === '{') depth++
    else if (m[0] !== ']' && m[0] !== '}') token.lastIndex = quoteEnd(text, token.lastIndex, m[0])
    else if (--depth === 0) return token.lastIndex
  }
  return text.length
}

/** 토큰 파일은 줄바꿈이 없어 함께 출력하면 붙는다. 앞에서부터와 뒤에서부터 64자씩 본다. 모든 자리를 보면 큰 16진수 덤프에 몇 초가 걸린다. */
function maskTokens(run: string, isToken: IsToken): string {
  const found: number[] = []
  const extra = run.length % 64
  for (let at = 0; at + 64 <= run.length; at += 64) {
    for (const start of extra === 0 ? [at] : [at, at + extra]) if (isToken(run.slice(start, start + 64).toLowerCase())) found.push(start)
  }
  if (found.length === 0) return run
  let [out, end] = ['', 0]
  for (const start of found) {
    if (start < end) continue
    out += run.slice(end, start) + MASK
    end = start + 64
  }
  return out + run.slice(end)
}

/** 64KB를 넘으면 가운데를 뺀다. 실패의 원인은 끝에 있을 때가 많다. */
export function clip(text: string, max = MAX_TEXT): string {
  const bytes = Buffer.from(text)
  if (bytes.length <= max) return text
  const half = Math.floor((max - 40) / 2)
  // 잘린 글자의 조각은 버린다.
  const head = bytes.subarray(0, half).toString().replace(/\uFFFD+$/, '')
  const tail = bytes.subarray(-half).toString().replace(/^\uFFFD+/, '')
  return `${head}\n[${bytes.length - 2 * half}바이트 생략]\n${tail}`
}

/** 이 업무의 세션이 지금 하는 단계. 시킨 일이 없으면 비어 있다. */
export function currentStep(ctx: Ctx, workId: string): { runId: string; stepId: string } | undefined {
  const found = ctx.db
    .prepare(
      `SELECT r.id AS runId, s.id AS stepId FROM runs r JOIN steps s ON s.run_id = r.id
       WHERE r.work_id = ? AND r.status NOT IN ${ENDED_SQL} AND s.kind = 'agent' AND s.status IN ('running', 'needs_check') ORDER BY s.rowid DESC LIMIT 1`,
    )
    .get(workId) as { runId: string; stepId: string } | undefined
  return found && deliveredInstruction(ctx, found.stepId) ? found : undefined
}

export interface EndedCall {
  sessionId: string
  toolName: string
  /** 가린 입력 */
  input: unknown
  agentId: string | undefined
  /** PreToolUse를 받은 시각. 놓쳤으면 없다. */
  startedAt: number | undefined
}

/**
 * current는 이 업무를 맡은 창의 지금 세션이 보낸 것인지다. 아니면 실행과 단계 없이 남긴다. 이벤트는 처음 적은 실행에 붙인다.
 * tool_calls의 status: running, done, failed, denied(Hub가 막음), unfinished(결과를 받지 못함). subagent_runs는 running, done, unfinished다.
 */
export class Records {
  private readonly ctx: Ctx

  constructor(ctx: Ctx) {
    this.ctx = ctx
  }

  /** redact에 더해 살아 있는 업무 토큰을 가린다. 세션의 Bash는 HUB_HOOK_TOKEN을 볼 수 있다. */
  clean(text: string): string {
    return redact(text, this.tokenCheck())
  }

  /** 한 항목으로 저장할 글. 가린 뒤에 자른다. */
  cleanText(text: string): string {
    return clip(this.clean(text))
  }

  /** JSON 값의 모든 글자와 키의 이름을 본다. */
  cleanValue(value: unknown): unknown {
    const isToken = this.tokenCheck()
    const walk = (v: unknown, depth: number): unknown => {
      if (typeof v === 'string') return redact(v, isToken)
      if (depth > MAX_DEPTH && typeof v === 'object' && v !== null) return TOO_DEEP
      if (Array.isArray(v)) return v.map((item) => walk(item, depth + 1))
      if (typeof v !== 'object' || v === null) return v
      return Object.fromEntries(
        Object.entries(v).map(([key, item]) => {
          // 헤더의 값은 목록일 때가 많다.
          const secret = SECRET_NAME.test(key) && item !== null && typeof item !== 'boolean'
          return [redact(key, isToken), secret ? MASK : walk(item, depth + 1)]
        }),
      )
    }
    return walk(value, 0)
  }

  /** PreToolUse. 결과를 먼저 받은 호출이면 그대로 둔다. */
  started(workId: string, input: HookInput, { denied, current }: { denied: boolean; current: boolean }): void {
    const now = this.ctx.clock.now()
    const text = stored(this.cleanValue(input.tool_input))
    writeTx(this.ctx, () => {
      const step = current ? currentStep(this.ctx, workId) : undefined
      const id = this.insert(workId, step, input, { input: text, output: null, status: denied ? 'denied' : 'running', startedAt: now, endedAt: denied ? now : null })
      if (id !== undefined) this.event('tools.started', workId, step?.runId, id)
    })
  }

  /** PostToolUse와 PostToolUseFailure */
  ended(workId: string, input: HookInput, { status, current }: { status: 'done' | 'failed'; current: boolean }): EndedCall {
    const { db, clock } = this.ctx
    const cleaned = this.cleanValue(input.tool_input)
    const text = stored(cleaned)
    const output = stored(this.cleanValue(status === 'failed' ? input.error : input.tool_response))
    const now = clock.now()
    const startedAt = writeTx(this.ctx, (): number | undefined => {
      const row = input.tool_use_id === undefined ? undefined : (db
        .prepare('SELECT id, run_id, started_at FROM tool_calls WHERE work_id = ? AND tool_use_id = ?')
        .get(workId, name(input.tool_use_id)) as { id: string; run_id: string | null; started_at: number } | undefined)
      if (row) {
        // 다른 hook이 입력을 바꿨을 수 있어 실제로 실행한 것으로 고친다.
        db.prepare('UPDATE tool_calls SET input = ?, output = ?, status = ?, ended_at = ? WHERE id = ?').run(text, output, status, now, row.id)
        this.event('tools.ended', workId, row.run_id, row.id)
      } else {
        const step = current ? currentStep(this.ctx, workId) : undefined
        const id = this.insert(workId, step, input, { input: text, output, status, startedAt: now - Math.max(0, input.duration_ms ?? 0), endedAt: now })
        if (id !== undefined) this.event('tools.ended', workId, step?.runId, id)
      }
      return row?.started_at
    })
    return { sessionId: input.session_id, toolName: name(input.tool_name!), input: cleaned, agentId: input.agent_id, startedAt }
  }

  agentStarted(workId: string, input: HookInput, current: boolean): void {
    const { db, clock } = this.ctx
    writeTx(this.ctx, () => {
      const id = randomUUID()
      const runId = current ? currentStep(this.ctx, workId)?.runId : undefined
      db.prepare(`INSERT INTO subagent_runs (id, work_id, run_id, agent_id, agent_type, status, started_at) VALUES (?, ?, ?, ?, ?, 'running', ?)`)
        .run(id, workId, runId ?? null, name(input.agent_id!), name(input.agent_type ?? ''), clock.now())
      this.event('subagents.started', workId, runId, id)
    })
  }

  /** 시작을 기록한 것이면 끝을 적고 true. 시작 없이 끝만 오는 것이 있다. */
  agentStopped(workId: string, agentId: string): boolean {
    const { db, clock } = this.ctx
    return writeTx(this.ctx, (): boolean => {
      const row = db
        .prepare(`SELECT id, run_id FROM subagent_runs WHERE work_id = ? AND agent_id = ? AND status <> 'done' ORDER BY rowid DESC LIMIT 1`)
        .get(workId, name(agentId)) as { id: string; run_id: string | null } | undefined
      if (!row) return false
      db.prepare(`UPDATE subagent_runs SET status = 'done', ended_at = ? WHERE id = ?`).run(clock.now(), row.id)
      this.event('subagents.ended', workId, row.run_id, row.id)
      return true
    })
  }

  /** 거절했거나 끝을 놓친 것이 진행 중으로 남지 않게 한다. 늦게 온 결과는 다시 적는다. */
  unfinished(workId: string): void {
    const { db, clock } = this.ctx
    const now = clock.now()
    writeTx(this.ctx, () => {
      for (const [table, event] of [['tool_calls', 'tools.ended'], ['subagent_runs', 'subagents.ended']] as const) {
        const rows = db.prepare(`UPDATE ${table} SET status = 'unfinished', ended_at = ? WHERE work_id = ? AND status = 'running' RETURNING id, run_id`)
        for (const { id, run_id: runId } of rows.all(now, workId) as { id: string; run_id: string | null }[]) this.event(event, workId, runId, id)
      }
    })
  }

  /** 30일이 지난 기록을 지운다. */
  async deleteOld(): Promise<void> {
    const before = this.ctx.clock.now() - KEEP_MS
    for (const table of ['tool_calls', 'subagent_runs']) {
      const remove = this.ctx.db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE started_at <= ? LIMIT ${BATCH})`)
      while (writeTx(this.ctx, () => remove.run(before).changes) === BATCH) await setImmediate()
    }
  }

  /** 새로 넣었으면 id. 같은 호출이 이미 있으면 undefined다. writeTx 안에서만 부른다. */
  private insert(
    workId: string,
    step: { runId: string; stepId: string } | undefined,
    input: HookInput,
    row: { input: string | null; output: string | null; status: string; startedAt: number; endedAt: number | null },
  ): string | undefined {
    const id = randomUUID()
    const { changes } = this.ctx.db
      .prepare(
        `INSERT INTO tool_calls (id, work_id, run_id, step_id, agent_id, tool_use_id, name, input, output, status, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (work_id, tool_use_id) DO NOTHING`,
      )
      .run(
        id, workId, step?.runId ?? null, step?.stepId ?? null, input.agent_id === undefined ? null : name(input.agent_id),
        input.tool_use_id === undefined ? null : name(input.tool_use_id), name(input.tool_name!), row.input, row.output, row.status, row.startedAt, row.endedAt,
      )
    return changes === 1 ? id : undefined
  }

  private event(type: string, workId: string, runId: string | null | undefined, id: string): void {
    appendEvent(this.ctx.db, { type, workId, runId: runId ?? undefined, payload: { id } }, this.ctx.clock.now())
  }

  /** Hub에는 토큰의 해시만 있어 후보의 해시를 비교한다. */
  private tokenCheck(): IsToken {
    let live: Set<string> | undefined
    return (hex) => {
      live ??= new Set(this.ctx.db.prepare('SELECT token_hash FROM work_tokens WHERE revoked_at IS NULL').pluck().all() as string[])
      return live.has(createHash('sha256').update(hex).digest('hex'))
    }
  }
}

const name = (text: string): string => text.slice(0, MAX_NAME)

/** 글자는 그대로, 나머지는 JSON으로 둔다. */
function stored(value: unknown): string | null {
  if (value === undefined) return null
  return clip(typeof value === 'string' ? value : JSON.stringify(value))
}
