import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ApprovalState, MessageState, OutboundMessage } from '@hub/protocol'
import { resolveInside } from '../../artifacts/store.ts'
import { appendEvent } from '../../db/events.ts'
import { assertLease, type Ctx, writeTx } from '../../db/lease.ts'
import { NotFound, Refused } from '../../errors.ts'
import type { ToolResult } from '../engine.ts'
import type { StepRow } from '../graph.ts'
import { ForbiddenTransition, isEnded, isKnownStatus, transition } from '../transition.ts'
import {
  type Deps, failStep, latestSteps, needsCheck, outputOf, outputPath, type RunRow, type Step, type StepHandler, StoreError,
  storeOutput, type Task, unreadable, UnsupportedStep,
} from './handler.ts'

type AgentStep = Extract<Step, { kind: 'agent' }>

interface MessageRow {
  id: string
  work_id: string
  run_id: string
  step_id: string
  body: string
  state: MessageState
  sent_at: number | null
}

const OK: ToolResult = { ok: true }
const NO_SESSION = '세션이 연결되어 있지 않습니다'
const MALFORMED = '요청의 형식이 맞지 않습니다'

const unknownMessage = (state: string): string => `이 버전이 모르는 메시지 상태입니다: ${state}`

/** 세션이 보낸 글과 지시에 넣는 지난 실패의 한도 (자체 결정) */
const MAX_TEXT = 10_000
const MAX_OUTPUTS = 100
const MAX_OUTPUT_NAME = 1_000

/** 세션에 지시 1건을 보내고 보고를 기다린다. 메시지 id는 단계 id와 같다. */
export const agentHandler: StepHandler = {
  usesSession: true,

  async start(deps, task) {
    const { ctx } = deps
    const { run, row } = task
    if (!connected(deps, run.work_id)) {
      if (run.status === 'running') writeTx(ctx, () => transition(ctx, 'run', run.id, 'waiting_session', { reason: NO_SESSION }))
      return false
    }
    if (activeSessions(deps) >= deps.limits.maxActiveSessions) return false

    assertLease(ctx)
    const files = prepareFiles(deps, task)
    const body = files.ok ? instruction(deps, task, files) : undefined
    writeTx(ctx, () => {
      transition(ctx, 'step', row.id, 'running')
      if (!files.ok) return failStep(ctx, task, files.error)
      ctx.db
        .prepare(`INSERT INTO messages (id, work_id, run_id, step_id, direction, body, state) VALUES (?, ?, ?, ?, 'out', ?, 'queued')`)
        .run(row.id, run.work_id, run.id, row.id, body)
    })
    // 보내는 것은 resume이 한다. 여기서 꺼져도 다시 시작한 뒤 같은 길로 간다.
    return true
  },

  async resume(deps, task) {
    const { ctx, limits } = deps
    const { run, row } = task
    const message = findMessage(ctx, row.id)
    if (!message) throw new Error(`지시가 없는 agent 단계입니다: ${row.id}`)
    if (!isKnownStatus('message', message.state)) {
      writeTx(ctx, () => needsCheck(ctx, task, unknownMessage(message.state)))
      return true
    }
    if (message.state === 'sent' && ctx.clock.now() - message.sent_at! >= limits.ackTimeoutSec * 1000) {
      writeTx(ctx, () => transition(ctx, 'message', message.id, 'unconfirmed', { reason: `${limits.ackTimeoutSec}초 안에 ack가 없습니다` }))
    }
    if (message.state === 'queued' && connected(deps, run.work_id)) {
      // 저장한 뒤에 세션이 끊겼거나 꺼졌으면 그사이 다른 업무가 자리를 썼을 수 있다.
      if (activeSessions(deps, { sentOnly: true }) >= limits.maxActiveSessions) return false
      const sending = writeTx(ctx, () => {
        if (!mayReceive(ctx, message.step_id)) return false
        transition(ctx, 'message', message.id, 'sent')
        return true
      })
      if (sending) await send(deps, message)
    }
    return false
  },
}

const connected = ({ transport }: Deps, workId: string): boolean => transport.status(workId) === 'connected'

/**
 * agent 단계가 진행 중이고 세션이 연결된 업무의 수.
 * sentOnly면 아직 보내지 않은 지시(자기 것 포함)를 뺀다. 보내지 않은 지시끼리 서로 기다리지 않게 한다.
 */
function activeSessions(deps: Deps, { sentOnly = false } = {}): number {
  const works = deps.ctx.db
    .prepare(
      `SELECT DISTINCT r.work_id FROM steps s JOIN runs r ON r.id = s.run_id WHERE s.kind = 'agent' AND s.status = 'running'
       ${sentOnly ? `AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = s.id AND m.state = 'queued')` : ''}`,
    )
    .pluck()
    .all() as string[]
  return works.filter((id) => connected(deps, id)).length
}

/** 실행 상태를 세션 연결에 맞춘다. 바꿨으면 true. 시작하지 않은 단계는 start가 맞춘다. */
export function syncSession(deps: Deps, run: Pick<RunRow, 'id' | 'work_id' | 'status'>): boolean {
  const { ctx } = deps
  if (run.status !== 'running' && run.status !== 'waiting_session') return false
  const online = connected(deps, run.work_id)
  if (online === (run.status === 'running')) return false
  if (!online) {
    const working = ctx.db.prepare(`SELECT 1 FROM steps WHERE run_id = ? AND kind = 'agent' AND status = 'running'`).get(run.id)
    if (!working) return false
  }
  const [to, reason] = online ? ['running', '세션이 연결되었습니다'] : ['waiting_session', NO_SESSION]
  writeTx(ctx, () => transition(ctx, 'run', run.id, to!, { reason }))
  return true
}

/** 일시정지했거나 다른 이유로 멈춘 실행에는 보내지 않는다. */
function mayReceive({ db }: Ctx, stepId: string): boolean {
  return db
    .prepare(
      `SELECT 1 FROM steps s JOIN runs r ON r.id = s.run_id JOIN works w ON w.id = r.work_id
       WHERE s.id = ? AND s.status = 'running' AND r.status = 'running' AND w.status = 'active'`,
    )
    .get(stepId) !== undefined
}

function findMessage({ db }: Ctx, id: string): MessageRow | undefined {
  return db.prepare(`SELECT * FROM messages WHERE id = ? AND direction = 'out'`).get(id) as MessageRow | undefined
}

export const hasMessage = (ctx: Ctx, stepId: string): boolean => findMessage(ctx, stepId) !== undefined

/** sent로 저장한 뒤에 부른다. 실패해도 나갔을 수 있으므로 기록만 하고 다시 보내지 않는다. */
async function send({ ctx, transport }: Deps, m: MessageRow): Promise<void> {
  const out: OutboundMessage = { messageId: m.id, runId: m.run_id, stepId: m.step_id, body: m.body }
  try {
    await transport.send(m.work_id, out)
  } catch (error) {
    const event = { type: 'messages.send_failed', workId: m.work_id, runId: m.run_id, payload: { id: m.id, message: String(error) } }
    writeTx(ctx, () => appendEvent(ctx.db, event, ctx.clock.now()))
  }
}

/** accepted는 완료로 받은 산출물의 사본, left는 실패한 시도가 남긴 파일 */
type Files = { ok: true; output?: string; previous?: { path: string; from: 'accepted' | 'left' } } | { ok: false; error: string }

/**
 * 지난 시도의 결과를 in/previous에 넣고 out에서 지운다. 옛 결과를 새 결과로 받지 않기 위해서다.
 * 실패한 시도가 남긴 파일은 .left에 옮겨 두고 다음에 산출물을 받을 때까지 둔다. 도중에 꺼져도 잃지 않고 무엇인지 안다.
 */
function prepareFiles({ ctx, artifacts }: Deps, { run, step, row, dir }: Task): Files {
  const name = outputOf(step)
  if (name === undefined) return { ok: true }
  try {
    const output = outputPath(dir, name)
    const earlier = ctx.db
      .prepare(
        `SELECT a.path, a.sha256, s.attempt FROM artifacts a JOIN steps s ON s.id = a.step_id
         WHERE s.run_id = ? AND s.step_key = ? AND s.attempt < ? ORDER BY s.attempt DESC LIMIT 1`,
      )
      .get(run.id, step.id, row.attempt) as { path: string; sha256: string; attempt: number } | undefined
    const left = resolveInside(dir, `.left/${name}`)
    if (row.attempt === 1 || earlier?.attempt === row.attempt - 1) {
      rmSync(left, { force: true })
    } else if (instructed(ctx, run.id, step.id, row.attempt - 1) && statSync(output, { throwIfNoEntry: false })?.isFile()) {
      mkdirSync(dirname(left), { recursive: true })
      renameSync(output, left)
    }

    const target = resolveInside(dir, `in/previous/${name}`)
    let previous: Extract<Files, { ok: true }>['previous']
    if (existsSync(left)) {
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(left, target)
      previous = { path: target, from: 'left' }
    } else if (earlier) {
      if (!artifacts.verify(earlier.sha256)) return { ok: false, error: `지난 산출물의 사본이 없거나 바뀌었습니다: ${name}` }
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(earlier.path, target)
      previous = { path: target, from: 'accepted' }
    }
    rmSync(output, { recursive: true, force: true })
    mkdirSync(dirname(output), { recursive: true })
    return { ok: true, output, previous }
  } catch (error) {
    return { ok: false, error: `산출물 폴더를 준비할 수 없습니다: ${name} (${(error as Error).message})` }
  }
}

/** 그 시도가 지시를 받았는가. 받지 못한 시도는 out에 아무것도 만들지 않았다. */
function instructed({ db }: Ctx, runId: string, stepKey: string, attempt: number): boolean {
  return db
    .prepare(`SELECT 1 FROM messages m JOIN steps s ON s.id = m.step_id WHERE s.run_id = ? AND s.step_key = ? AND s.attempt = ?`)
    .get(runId, stepKey, attempt) !== undefined
}

/**
 * 이 단계에 온 수정 요청 가운데 아직 열린 것. 요청한 승인 단계가 승인되거나 새로 요청할 때까지 열려 있다.
 * 승인 기록에서 바로 읽으므로 어느 단계의 실패로 되돌아왔든, 도중에 꺼졌든 잃지 않는다.
 */
function openRequests({ db }: Ctx, { run, def, step }: Task): string {
  const decided = db.prepare(
    `SELECT a.state, a.reason FROM approvals a JOIN steps s ON s.id = a.step_id
     WHERE s.run_id = ? AND s.step_key = ? AND a.state IN ('approved', 'changes_requested') ORDER BY s.attempt DESC LIMIT 1`,
  )
  const open = def.steps.flatMap((s) => {
    if (s.kind !== 'approval' || s.onReject?.retryStep !== step.id) return []
    const last = decided.get(run.id, s.id) as { state: ApprovalState; reason: string } | undefined
    return last?.state === 'changes_requested' ? [{ from: s.id, reason: last.reason }] : []
  })
  return open.map(({ from, reason }) => (open.length > 1 ? `[${from}]\n${reason}` : reason)).join('\n\n')
}

function instruction({ ctx, works }: Deps, task: Task, files: Extract<Files, { ok: true }>): string {
  const { run, def, step, row, dir } = task
  const { goal } = agentStep(step)
  const { request } = ctx.db.prepare('SELECT request FROM runs WHERE id = ?').get(run.id) as { request: string | null }
  const { feedback } = ctx.db.prepare('SELECT feedback FROM steps WHERE id = ?').get(row.id) as { feedback: string | null }
  const guide = join(works.versionDir(run.work_id, run.version), 'instructions.md')

  // 사본 대신 실행 폴더의 파일을 알려 준다. 세션은 운영 폴더(data/)를 읽을 수 없다.
  const stored = ctx.db.prepare('SELECT 1 FROM artifacts WHERE step_id = ?')
  const done = latestSteps(ctx, run.id).filter((r) => r.status === 'succeeded' && stored.get(r.id))
  const results = def.steps
    .filter((s) => done.some((r) => r.stepKey === s.id))
    .map((s) => `- ${s.id}: ${join(dir, 'out', outputOf(s)!)}`)

  const sections: [string, string | null | undefined][] = [
    ['목표', goal],
    ['이번 실행의 요청', request],
    // 요청은 받을 때 길이를 확인했으므로 줄이지 않는다.
    ['사용자의 수정 요청', openRequests(ctx, task)],
    ['지난 실패', feedback && cutMiddle(feedback, MAX_TEXT)],
    ['만들 산출물', files.output ?? '없음'],
    [
      files.previous?.from === 'left' ? '실패한 시도가 남긴 파일 (완료로 받은 것이 아님, 참고용)' : '지난번에 완료로 받은 산출물 (참고용 사본)',
      files.previous?.path,
    ],
    ['앞 단계의 결과', results.join('\n')],
    ['업무 지침', existsSync(guide) ? readFileSync(guide, 'utf8').trim() : ''],
  ]
  return [
    `# ${def.name}: ${step.id} 단계`,
    [
      `- run_id: ${run.id}`, `- step_id: ${row.id}`, `- 실행 폴더: ${dir}`,
      `- 입력: ${join(dir, 'in')}`, `- 양식: ${join(dir, 'templates')}`,
    ].join('\n'),
    ...sections.flatMap(([title, text]) => (text ? [`## ${title}\n${text}`] : [])),
    [
      '## 보고',
      '- 이 단계만 수행한다. 끝나면 위의 run_id와 step_id로 `complete_step`을 부른다. 산출물 파일이 없거나 비어 있으면 완료로 받지 않는다.',
      '- 수행할 수 없으면 `fail_step`으로 이유를 알린다.',
      '- 외부에 반영하지 않는다. 메일 발송, 원본 수정, 저장소 push, 배포는 Hub만 한다.',
    ].join('\n'),
  ].join('\n\n')
}

function agentStep(step: Step): AgentStep {
  if (step.kind !== 'agent') throw new UnsupportedStep(step.kind, step.id)
  return step
}

/** max자를 넘으면 뒤를 자르고 뺀 글자 수를 적는다. */
function cap(text: string, max: number): string {
  if (text.length <= max) return text
  // 표시를 넣을 자리를 남기고, 글자(서로게이트 쌍)를 반으로 자르지 않는다.
  const kept = head(text, max - 30)
  return `${kept}\n[${text.length - kept.length}자 생략]`
}

/** max자를 넘으면 가운데를 뺀다. 실패한 검사의 출력은 끝부분에 원인이 있다. */
function cutMiddle(text: string, max: number): string {
  if (text.length <= max) return text
  const half = Math.floor((max - 30) / 2)
  const first = head(text, half)
  const last = text.slice(-half).replace(/^[\uDC00-\uDFFF]/, '')
  return `${first}\n[${text.length - first.length - last.length}자 생략]\n${last}`
}

const head = (text: string, length: number): string => text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '')

function capOutputs(outputs: string[]): string[] {
  const names = outputs.map((o) => cap(o, MAX_OUTPUT_NAME))
  if (names.length <= MAX_OUTPUTS) return names
  const kept = names.slice(0, MAX_OUTPUTS - 1)
  return [...kept, `[${names.length - kept.length}개 생략]`]
}

const ended = (status: string): string | undefined =>
  isEnded(status) ? `이미 끝난 실행입니다 (${status})` : undefined

/** 잘못된 요청은 던지지 않고 이유를 돌려준다. lease를 잃은 것과 DB 오류는 던진다. */
function answer(ctx: Ctx, work: () => void): ToolResult {
  try {
    writeTx(ctx, work)
    return OK
  } catch (error) {
    // 허용하지 않는 전이는 위에서 상태를 확인했으므로 버그다. 세션의 잘못으로 답하지 않고 던진다.
    const refused = error instanceof Refused && !(error instanceof ForbiddenTransition)
    // 파일 오류는 세션이 고치고 다시 보고할 수 있다.
    if (refused || error instanceof StoreError) return { ok: false, error: error.message }
    const reason = unreadable(error)
    if (reason !== undefined) return { ok: false, error: reason }
    throw error
  }
}

const runStatus = ({ db }: Ctx, runId: string): string =>
  db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(runId) as string

export function ackMessage({ ctx }: Deps, workId: string, messageId: string): ToolResult {
  return answer(ctx, () => {
    if (typeof workId !== 'string' || typeof messageId !== 'string') throw new Refused(MALFORMED)
    const message = findMessage(ctx, messageId)
    if (!message || message.work_id !== workId) throw new Refused(`이 업무에 없는 메시지입니다: ${messageId}`)
    if (message.state === 'acked' || message.state === 'done') return
    if (message.state === 'cancelled') throw new Refused(ended(runStatus(ctx, message.run_id)) ?? `취소한 메시지입니다: ${messageId}`)
    if (message.state !== 'sent' && message.state !== 'unconfirmed') {
      throw new Refused(`수신 확인을 받을 수 없는 메시지입니다: ${messageId} (${message.state})`)
    }
    transition(ctx, 'message', messageId, 'acked')
  })
}

export type Report = { runId: string; stepId: string } & (
  | { done: 'succeeded'; outputs: string[]; summary: string }
  | { done: 'failed'; reason: string }
)

function malformed(r: Report): boolean {
  if (typeof r.runId !== 'string' || typeof r.stepId !== 'string') return true
  if (r.done === 'failed') return typeof r.reason !== 'string'
  return typeof r.summary !== 'string' || !Array.isArray(r.outputs) || r.outputs.some((o) => typeof o !== 'string')
}

/** 세션의 완료, 실패 보고. 가장 최근 시도이고 진행 중일 때만 받는다. */
export function acceptReport(
  deps: Deps,
  loadTask: (runId: string, row: StepRow) => Task,
  workId: string,
  report: Report,
): ToolResult {
  const { ctx } = deps
  return answer(ctx, () => {
    if (typeof workId !== 'string' || malformed(report)) throw new Refused(MALFORMED)
    const { runId, stepId, done } = report
    const step = ctx.db
      .prepare(
        `SELECT s.status, r.work_id FROM steps s JOIN runs r ON r.id = s.run_id
         WHERE s.id = ? AND s.run_id = ? AND s.kind = 'agent'`,
      )
      .get(stepId, runId) as { status: string; work_id: string } | undefined
    if (!step || step.work_id !== workId) throw new Refused(`이 업무에 없는 단계입니다: ${stepId}`)
    // 실패는 바로 새 시도를 만들 수 있어 지난 시도인지 보기 전에 받는다.
    if (done === 'failed' && step.status === 'failed') return
    const row = latestSteps(ctx, runId).find((r) => r.id === stepId)
    if (row && done === 'succeeded' && step.status === 'succeeded') return

    const status = runStatus(ctx, runId)
    const over = ended(status)
    if (over) throw new Refused(over)
    if (!row) throw new Refused(`지난 시도의 보고는 받지 않습니다: ${stepId}`)
    if (step.status !== 'running' || (status !== 'running' && status !== 'waiting_session')) {
      throw new Refused(`보고를 받을 수 있는 단계가 아닙니다: ${stepId} (단계 ${step.status}, 실행 ${status})`)
    }
    const message = findMessage(ctx, stepId)
    if (!message || message.state === 'queued') throw new Refused(`아직 보내지 않은 지시입니다: ${stepId}`)
    if (!isKnownStatus('message', message.state)) throw new Refused(unknownMessage(message.state))

    if (status === 'waiting_session') transition(ctx, 'run', runId, 'running', { reason: '세션이 보고했습니다' })
    const task = loadTask(runId, row)
    if (message.state === 'sent' || message.state === 'unconfirmed') transition(ctx, 'message', stepId, 'acked')
    transition(ctx, 'message', stepId, 'done')

    if (report.done === 'failed') return failStep(ctx, task, cap(report.reason, MAX_TEXT))
    const problem = storeOutput(deps, task)
    if (problem !== undefined) throw new Refused(problem)
    const sha256 = ctx.db.prepare('SELECT sha256 FROM artifacts WHERE step_id = ?').pluck().get(stepId) as string | undefined
    const result = {
      summary: cap(report.summary, MAX_TEXT),
      reportedOutputs: capOutputs(report.outputs),
      artifact: sha256 && { name: outputOf(task.step), sha256 },
    }
    ctx.db.prepare('UPDATE steps SET result = ? WHERE id = ?').run(JSON.stringify(result), stepId)
    transition(ctx, 'step', stepId, 'succeeded')
  })
}

/** 사용자가 고른 재전송. 같은 id와 본문을 보낸다. */
export function resendMessage(deps: Deps, messageId: string): void {
  const { ctx } = deps
  if (typeof messageId !== 'string') throw new Refused(MALFORMED)
  const message = writeTx(ctx, () => {
    const cannot = (why: string) => new Refused(`다시 보낼 수 없습니다: ${messageId} (${why})`)
    const found = findMessage(ctx, messageId)
    if (!found) throw new NotFound(`다시 보낼 수 없습니다: ${messageId} (없는 메시지)`)
    const over = ended(runStatus(ctx, found.run_id))
    if (over) throw cannot(over)
    if (found.state !== 'unconfirmed') throw cannot(`메시지 상태 ${found.state}`)
    const now = ctx.db
      .prepare(
        `SELECT s.status AS step, r.status AS run, w.status AS work
         FROM steps s JOIN runs r ON r.id = s.run_id JOIN works w ON w.id = r.work_id WHERE s.id = ?`,
      )
      .get(found.step_id) as { step: string; run: string; work: string }
    if (now.step !== 'running') throw cannot(`단계 상태 ${now.step}`)
    if (now.run !== 'running' && now.run !== 'waiting_session') throw cannot(`실행 상태 ${now.run}`)
    if (now.work !== 'active') throw cannot('활성 업무가 아님')
    if (!connected(deps, found.work_id)) throw cannot(NO_SESSION)
    transition(ctx, 'message', messageId, 'sent', { reason: '사용자가 다시 보냄' })
    return found
  })
  // 전송 실패의 기록까지 실패했으면(lease를 잃음 등) 다음 tick이 알린다.
  send(deps, message).catch(() => {})
}
