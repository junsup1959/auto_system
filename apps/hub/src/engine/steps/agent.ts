import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ApprovalState } from '@hub/protocol'
import { resolveInside } from '../../artifacts/store.ts'
import { assertLease, type Ctx, writeTx } from '../../db/lease.ts'
import { Refused } from '../../errors.ts'
import { removeWaiting, renameWaiting } from '../../locked.ts'
import type { ToolResult } from '../engine.ts'
import type { StepRow } from '../graph.ts'
import {
  answer, connected, currentInstruction, endedReason, expireAck, MALFORMED, markAcked, markSent, NO_SESSION, reopened,
  requireInstructed, runStatus, sendMessage,
} from '../messages.ts'
import { INSTRUCTION_SQL, queueMessage } from '../queue.ts'
import { isKnownStatus, transition } from '../transition.ts'
import { ANSWER_FIRST, nudgeQuiet, ownStep, queueContinue, writeContinue } from '../turns.ts'
import {
  type Deps, failStep, latestSteps, needsCheck, outputOf, outputPath, type RunRow, type Step, type StepHandler,
  storeOutput, type Task, UnsupportedStep,
} from './handler.ts'

type AgentStep = Extract<Step, { kind: 'agent' }>

const unknownMessage = (state: string): string => `이 버전이 모르는 메시지 상태입니다: ${state}`

/** 세션이 보낸 글과 지시에 넣는 지난 실패의 한도 (자체 결정) */
const MAX_TEXT = 10_000
const MAX_OUTPUTS = 100
const MAX_OUTPUT_NAME = 1_000

/** 세션에 지시 1건을 보내고 보고를 기다린다. */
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
      queueMessage(ctx, { workId: run.work_id, runId: run.id, stepId: row.id, kind: 'instruction', body: body! })
    })
    // 보내는 것은 resume이 한다. 여기서 꺼져도 다시 시작한 뒤 같은 길로 간다.
    return true
  },

  async resume(deps, task) {
    const { ctx, limits } = deps
    const { run, row } = task
    const message = currentInstruction(ctx, row.id)
    if (!message) throw new Error(`지시가 없는 agent 단계입니다: ${row.id}`)
    if (!isKnownStatus('message', message.state)) {
      writeTx(ctx, () => needsCheck(ctx, task, unknownMessage(message.state)))
      return true
    }
    expireAck(deps, message)
    if (run.status === 'running' && connected(deps, run.work_id) && reopened(deps, message)) {
      writeTx(ctx, () => queueContinue(ctx, run, row.id, '세션이 새로 열렸습니다'))
      return true
    }
    nudgeQuiet(deps, run, message)
    if (message.state === 'queued' && connected(deps, run.work_id)) {
      // 저장한 뒤에 세션이 끊겼거나 꺼졌으면 그사이 다른 업무가 자리를 썼을 수 있다.
      if (activeSessions(deps, { sentOnly: true }) >= limits.maxActiveSessions) return false
      const sending = writeTx(ctx, () => {
        if (!mayReceive(ctx, row.id)) return undefined
        const body = message.kind === 'continue' ? writeContinue(ctx, message.id, row.id) : message.body
        markSent(deps, message)
        return { ...message, body }
      })
      if (sending) await sendMessage(deps, sending)
    }
    return false
  },
}

/**
 * agent 단계가 진행 중이고 세션이 연결된 업무의 수. 질문의 답을 기다리는 실행은 Claude를 쓰지 않으므로 뺀다.
 * sentOnly면 아직 보내지 않은 지시(자기 것 포함)를 뺀다. 보내지 않은 지시끼리 서로 기다리지 않게 한다.
 */
function activeSessions(deps: Deps, { sentOnly = false } = {}): number {
  const works = deps.ctx.db
    .prepare(
      `SELECT DISTINCT r.work_id FROM steps s JOIN runs r ON r.id = s.run_id WHERE s.kind = 'agent' AND s.status = 'running' AND r.status <> 'waiting_input'
       ${sentOnly ? `AND (SELECT state FROM messages WHERE step_id = s.id AND ${INSTRUCTION_SQL} ORDER BY rowid DESC LIMIT 1) IS NOT 'queued'` : ''}`,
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
      removeWaiting(left, () => assertLease(ctx))
    } else if (instructed(ctx, run.id, step.id, row.attempt - 1) && statSync(output, { throwIfNoEntry: false })?.isFile()) {
      mkdirSync(dirname(left), { recursive: true })
      renameWaiting(output, left, () => assertLease(ctx))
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
    removeWaiting(output, () => assertLease(ctx))
    mkdirSync(dirname(output), { recursive: true })
    return { ok: true, output, previous }
  } catch (error) {
    return { ok: false, error: `산출물 폴더를 준비할 수 없습니다: ${name} (${(error as Error).message})` }
  }
}

/** 그 시도가 지시를 받았는가. 받지 못한 시도는 out에 아무것도 만들지 않았다. */
function instructed({ db }: Ctx, runId: string, stepKey: string, attempt: number): boolean {
  return db
    .prepare(
      `SELECT 1 FROM messages WHERE ${INSTRUCTION_SQL}
       AND step_id IN (SELECT id FROM steps WHERE run_id = ? AND step_key = ? AND attempt = ?)`,
    )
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

export type Report = { runId: string; stepId: string } & (
  | { done: 'succeeded'; outputs: string[]; summary: string }
  | { done: 'failed'; reason: string }
)

function malformed(r: Report): boolean {
  if (typeof r.runId !== 'string' || typeof r.stepId !== 'string') return true
  if (r.done === 'failed') return typeof r.reason !== 'string'
  return typeof r.summary !== 'string' || !Array.isArray(r.outputs) || r.outputs.some((o) => typeof o !== 'string')
}

const isConfirmed = (result: string | null): boolean =>
  result !== null && (JSON.parse(result) as { confirmedBy?: string } | null)?.confirmedBy === 'user'

/**
 * 세션의 완료, 실패 보고. 가장 최근 시도이고 진행 중일 때만 받는다.
 * 한도나 확인으로 멈춘 단계의 늦은 보고도 받는다. 세션은 일을 끝냈고 산출물은 여기서 확인한다.
 */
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
    const step = ownStep(ctx, workId, runId, stepId)
    const confirmed = isConfirmed(step.result)
    // 실패는 바로 새 시도를 만들 수 있어 지난 시도인지 보기 전에 받는다.
    if (done === 'failed' && step.status === 'failed' && !confirmed) return
    const row = latestSteps(ctx, runId).find((r) => r.id === stepId)
    if (row && done === 'succeeded' && step.status === 'succeeded' && !confirmed) return

    const status = runStatus(ctx, runId)
    const over = endedReason(status)
    if (over) throw new Refused(over)
    if (confirmed) throw new Refused(`사용자가 먼저 결과를 확정한 단계입니다: ${stepId}`)
    if (!row) throw new Refused(`지난 시도의 보고는 받지 않습니다: ${stepId}`)
    if (status === 'waiting_input') throw new Refused(ANSWER_FIRST)
    const late = status === 'waiting_limit' || status === 'needs_check'
    const open = step.status === 'running' || (late && step.status === 'needs_check')
    if (!open || !(late || status === 'running' || status === 'waiting_session')) {
      throw new Refused(`보고를 받을 수 있는 단계가 아닙니다: ${stepId} (단계 ${step.status}, 실행 ${status})`)
    }
    const message = requireInstructed(deps, workId, stepId)
    if (!isKnownStatus('message', message.state)) throw new Refused(unknownMessage(message.state))

    const why = { reason: '세션이 보고했습니다' }
    if (step.status !== 'running') transition(ctx, 'step', stepId, 'running', why)
    if (status !== 'running') transition(ctx, 'run', runId, 'running', why)
    const task = loadTask(runId, row)
    if (message.state === 'queued') {
      // 앞의 지시로 끝냈으므로 이어서 진행은 보내지 않는다.
      transition(ctx, 'message', message.id, 'cancelled', why)
    } else if (message.state !== 'done') {
      if (message.state !== 'acked') markAcked(deps, message)
      transition(ctx, 'message', message.id, 'done')
    }

    if (report.done === 'failed') {
      // 세션의 글은 영구 삭제가 지우는 곳(result, feedback)에만 둔다. 이벤트는 지울 수 없다.
      const reason = cap(report.reason, MAX_TEXT)
      ctx.db.prepare('UPDATE steps SET result = ? WHERE id = ?').run(JSON.stringify({ reason }), stepId)
      return failStep(ctx, task, '세션이 할 수 없다고 보고했습니다', reason)
    }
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
