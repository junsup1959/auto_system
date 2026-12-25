import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { MessageState, OutboundMessage } from '@hub/protocol'
import { resolveInside } from '../../artifacts/store.ts'
import { appendEvent } from '../../db/events.ts'
import { assertLease, type Ctx, writeTx } from '../../db/lease.ts'
import type { ToolResult } from '../engine.ts'
import type { StepRow } from '../graph.ts'
import { transition } from '../transition.ts'
import {
  type Deps, failStep, latestSteps, outputOf, outputPath, type RunRow, type Step, type StepHandler, storeOutput, type Task,
  UnsupportedStep,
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

  async resume(deps, { run, row }) {
    const { ctx, limits } = deps
    const message = findMessage(ctx, row.id)
    if (!message) throw new Error(`지시가 없는 agent 단계입니다: ${row.id}`)
    if (message.state === 'sent' && ctx.clock.now() - message.sent_at! >= limits.ackTimeoutSec * 1000) {
      writeTx(ctx, () => transition(ctx, 'message', message.id, 'unconfirmed', { reason: `${limits.ackTimeoutSec}초 안에 ack가 없습니다` }))
    }
    if (message.state === 'queued' && connected(deps, run.work_id)) {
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

/** 지시를 받아 일하는 중이고 세션이 연결된 업무의 수 */
function activeSessions(deps: Deps): number {
  const works = deps.ctx.db
    .prepare(`SELECT DISTINCT r.work_id FROM steps s JOIN runs r ON r.id = s.run_id WHERE s.kind = 'agent' AND s.status = 'running'`)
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

type Files = { ok: true; output?: string; previous?: string } | { ok: false; error: string }

/** 지난 시도의 산출물을 in/previous로 옮기고 out에서 지운다. 옛 결과를 새 결과로 받지 않기 위해서다. */
function prepareFiles({ ctx, artifacts }: Deps, { run, step, row, dir }: Task): Files {
  const name = outputOf(step)
  if (name === undefined) return { ok: true }
  try {
    const output = outputPath(dir, name)
    const earlier = ctx.db
      .prepare(
        `SELECT a.path, a.sha256 FROM artifacts a JOIN steps s ON s.id = a.step_id
         WHERE s.run_id = ? AND s.step_key = ? AND s.attempt < ? ORDER BY s.attempt DESC LIMIT 1`,
      )
      .get(run.id, step.id, row.attempt) as { path: string; sha256: string } | undefined
    let previous: string | undefined
    if (earlier) {
      if (!artifacts.verify(earlier.sha256)) return { ok: false, error: `지난 산출물의 사본이 없거나 바뀌었습니다: ${name}` }
      previous = resolveInside(dir, `in/previous/${name}`)
      mkdirSync(dirname(previous), { recursive: true })
      copyFileSync(earlier.path, previous)
    }
    rmSync(output, { recursive: true, force: true })
    mkdirSync(dirname(output), { recursive: true })
    return { ok: true, output, previous }
  } catch (error) {
    return { ok: false, error: `산출물 폴더를 준비할 수 없습니다: ${name} (${(error as Error).message})` }
  }
}

function instruction({ ctx, works }: Deps, { run, def, step, row, dir }: Task, files: Extract<Files, { ok: true }>): string {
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
    ['수정 요청과 지난 실패', feedback],
    ['만들 산출물', files.output ?? '없음'],
    ['지난번에 만든 산출물 (참고용 사본)', files.previous],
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

/** 세션의 요청을 거부한다. 트랜잭션을 되돌리고 이유를 돌려준다. */
class Refused extends Error {}

/** 잘못된 요청은 던지지 않고 이유를 돌려준다. lease를 잃은 것과 DB 오류는 던진다. */
function answer(ctx: Ctx, work: () => void): ToolResult {
  try {
    writeTx(ctx, work)
    return OK
  } catch (error) {
    if (error instanceof Refused) return { ok: false, error: error.message }
    // 산출물이 잠겨 있는 것 같은 파일 오류. 세션이 고치고 다시 보고할 수 있다.
    if ((error as NodeJS.ErrnoException).syscall !== undefined) {
      return { ok: false, error: `산출물을 보관하지 못했습니다: ${(error as Error).message}` }
    }
    throw error
  }
}

export function ackMessage({ ctx }: Deps, workId: string, messageId: string): ToolResult {
  return answer(ctx, () => {
    const message = typeof messageId === 'string' ? findMessage(ctx, messageId) : undefined
    if (message?.work_id !== workId) throw new Refused(`이 업무에 없는 메시지입니다: ${String(messageId)}`)
    if (message.state === 'acked' || message.state === 'done') return
    if (message.state === 'cancelled') throw new Refused(`취소한 메시지입니다: ${messageId}`)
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
    if (malformed(report)) throw new Refused('보고의 형식이 맞지 않습니다')
    const { runId, stepId, done } = report
    const step = ctx.db
      .prepare(
        `SELECT s.status, r.work_id FROM steps s JOIN runs r ON r.id = s.run_id
         WHERE s.id = ? AND s.run_id = ? AND s.kind = 'agent'`,
      )
      .get(stepId, runId) as { status: string; work_id: string } | undefined
    if (step?.work_id !== workId) throw new Refused(`이 업무에 없는 단계입니다: ${stepId}`)
    // 실패는 바로 새 시도를 만들 수 있어 지난 시도인지 보기 전에 받는다.
    if (done === 'failed' && step.status === 'failed') return
    const row = latestSteps(ctx, runId).find((r) => r.id === stepId)
    if (!row) throw new Refused(`지난 시도의 보고는 받지 않습니다: ${stepId}`)
    if (done === 'succeeded' && step.status === 'succeeded') return

    const runStatus = ctx.db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(runId) as string
    if (step.status !== 'running' || (runStatus !== 'running' && runStatus !== 'waiting_session')) {
      throw new Refused(`보고를 받을 수 있는 단계가 아닙니다: ${stepId} (단계 ${step.status}, 실행 ${runStatus})`)
    }
    const message = findMessage(ctx, stepId)
    if (!message || message.state === 'queued') throw new Refused(`아직 보내지 않은 지시입니다: ${stepId}`)

    if (runStatus === 'waiting_session') transition(ctx, 'run', runId, 'running', { reason: '세션이 보고했습니다' })
    const task = loadTask(runId, row)
    if (message.state === 'sent' || message.state === 'unconfirmed') transition(ctx, 'message', stepId, 'acked')
    transition(ctx, 'message', stepId, 'done')

    if (report.done === 'failed') return failStep(ctx, task, report.reason)
    const problem = storeOutput(deps, task)
    if (problem !== undefined) throw new Refused(problem)
    const result = JSON.stringify({ summary: report.summary, outputs: report.outputs })
    ctx.db.prepare('UPDATE steps SET result = ? WHERE id = ?').run(result, stepId)
    transition(ctx, 'step', stepId, 'succeeded')
  })
}

/** 사용자가 고른 재전송. 같은 id와 본문을 보낸다. */
export function resendMessage(deps: Deps, messageId: string): void {
  const { ctx } = deps
  const message = writeTx(ctx, () => {
    const cannot = (why: string) => new Error(`다시 보낼 수 없습니다: ${messageId} (${why})`)
    const found = findMessage(ctx, messageId)
    if (!found) throw cannot('없는 메시지')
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
