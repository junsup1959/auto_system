import { rmSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { JobReport, JobSpec } from '@hub/protocol'
import { appendEvent } from '../../db/events.ts'
import { assertLease, type Ctx, writeTx } from '../../db/lease.ts'
import { transition } from '../transition.ts'
import {
  type Deps, failStep, needsCheck, outputOf, outputPath, type RunRow, type Step, type StepHandler, storeOutput, type Task,
  unchanged, UnsupportedStep,
} from './handler.ts'

type JobStep = Extract<Step, { kind: 'script' | 'check' }> & { run: string }
type JobRun = Pick<RunRow, 'id' | 'work_id'>

export const DEFAULT_INTERPRETERS: Record<string, string[]> = {
  '.py': ['python', '-X', 'utf8'],
  '.ps1': ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'],
  '.mjs': [process.execPath],
}

/** script와 check. 작업 id는 단계 id와 같다. */
export const jobHandler: StepHandler = {
  start: launch,

  async resume(deps, task) {
    const { ctx, runner } = deps
    const step = jobStep(task)
    const jobId = task.row.id
    let report: JobReport
    try {
      report = await runner.query(jobId)
    } catch (error) {
      unreachable(ctx, task.run, jobId, error)
      return false
    }
    assertLease(ctx)
    if (report.state === 'running') {
      reached(ctx, task.run, jobId)
      if (jobState(ctx, jobId) === 'unknown') writeTx(ctx, () => reopenJob(ctx, task.run, jobId))
      return false
    }
    if (report.state === 'unknown' && (step.kind === 'check' || step.idempotent)) return launch(deps, task)

    writeTx(ctx, () => {
      closeJob(ctx, task.run, jobId, report)
      // 기다리는 사이에 취소됐으면 작업 기록만 고친다.
      if (!unchanged(ctx, task)) return
      if (report.state === 'unknown') needsCheck(ctx, task, 'Runner가 작업의 결과를 모릅니다')
      else settle(deps, task, step, report)
    })
    return true
  },
}

function jobStep({ step }: Task): JobStep {
  if (step.kind !== 'script' && step.kind !== 'check') throw new UnsupportedStep(step.kind, step.id)
  if (step.run === undefined) throw new UnsupportedStep('command', step.id)
  return step as JobStep
}

/** 작업과 running을 먼저 저장하고 Runner를 부른다. 결과를 모르는 작업을 다시 시작할 때도 쓴다. */
async function launch(deps: Deps, task: Task): Promise<boolean> {
  const { ctx, runner } = deps
  const { run, row } = task
  const step = jobStep(task)

  const spec = writeTx(ctx, () => {
    if (!unchanged(ctx, task)) return undefined
    if (row.status === 'pending') transition(ctx, 'step', row.id, 'running')
    const made = buildSpec(deps, task, step)
    if (typeof made === 'string') {
      failStep(ctx, task, made)
      return undefined
    }
    ctx.db
      .prepare(
        `INSERT INTO jobs (id, step_id, command, state, started_at) VALUES (?, ?, ?, 'running', ?)
         ON CONFLICT (id) DO UPDATE SET command = excluded.command, started_at = excluded.started_at`,
      )
      .run(row.id, row.id, JSON.stringify(made.command), ctx.clock.now())
    // 연결되지 않아 되풀이하는 시작은 다시 적지 않는다. 실제로 시작되면 아래에서 적는다.
    if (!inOutage(ctx, run, row.id)) jobEvent(ctx, run, { id: row.id, state: 'running' })
    return made
  })
  if (!spec) return true

  try {
    await runner.start(spec)
  } catch (error) {
    unreachable(ctx, run, row.id, error)
    return false
  }
  reached(ctx, run, row.id, { started: true })
  return false
}

/** 실행할 수 없으면 이유를 돌려준다. 이전 시도의 산출물은 여기서 지운다. */
function buildSpec({ interpreters, works }: Deps, { run, row, dir }: Task, step: JobStep): JobSpec | string {
  const extension = extname(step.run).toLowerCase()
  const interpreter = Object.hasOwn(interpreters, extension) ? interpreters[extension] : undefined
  if (!interpreter) return `실행 방법이 등록되지 않은 확장자입니다: ${step.run} (${extension || '확장자 없음'})`

  const output = outputOf(step)
  if (output !== undefined) {
    try {
      rmSync(outputPath(dir, output), { recursive: true, force: true })
    } catch (error) {
      return `이전 산출물을 지울 수 없습니다: ${output} (${(error as Error).message})`
    }
  }
  return {
    jobId: row.id,
    command: [...interpreter, join(works.versionDir(run.work_id, run.version), 'scripts', step.run)],
    cwd: dir,
    env: { HUB_IN: join(dir, 'in'), HUB_OUT: join(dir, 'out'), HUB_TEMPLATES: join(dir, 'templates') },
    timeoutSec: step.timeoutSec,
    maxOutputBytes: step.maxOutputBytes,
  }
}

function settle(deps: Deps, task: Task, step: JobStep, report: Extract<JobReport, { state: 'exited' }>): void {
  const { ctx } = deps
  const { exitCode, timedOut, outputExceeded, outputTail } = report
  ctx.db.prepare('UPDATE steps SET result = ? WHERE id = ?').run(JSON.stringify({ exitCode, timedOut, outputExceeded, outputTail }), task.row.id)
  let problem: string | undefined
  if (timedOut) problem = `제한 시간(${step.timeoutSec}초)을 넘겼습니다`
  else if (outputExceeded) problem = `출력이 한도(${step.maxOutputBytes}바이트)를 넘었습니다`
  else if (exitCode === null) problem = '종료 코드 없이 끝났습니다'
  else if (exitCode !== 0) problem = `종료 코드 ${exitCode}`
  else problem = storeOutput(deps, task)

  if (problem === undefined) transition(ctx, 'step', task.row.id, 'succeeded')
  else failStep(ctx, task, problem, outputTail)
}

/** 끝난 실행에 남은 작업을 정리한다. 실행과 단계의 상태는 바꾸지 않는다. */
export async function reapJob(deps: Deps, run: JobRun, jobId: string): Promise<void> {
  const { ctx, runner } = deps
  let report: JobReport
  try {
    report = await runner.query(jobId)
  } catch (error) {
    unreachable(ctx, run, jobId, error)
    return
  }
  if (report.state === 'running') return killJob(deps, run, jobId)
  const ended = report
  writeTx(ctx, () => closeJob(ctx, run, jobId, ended))
}

/** Runner가 실제로 끝났다고 하기 전까지 작업 기록은 running으로 둔다. */
export async function killJob({ ctx, runner }: Deps, run: JobRun, jobId: string): Promise<void> {
  assertLease(ctx)
  try {
    await runner.kill(jobId)
  } catch (error) {
    unreachable(ctx, run, jobId, error)
    return
  }
  reached(ctx, run, jobId)
}

const jobState = ({ db }: Ctx, jobId: string) => db.prepare('SELECT state FROM jobs WHERE id = ?').pluck().get(jobId) as string | undefined

/** Runner에 작업이 있는 단계를 성공으로 확정할 수 없는 이유. Runner도 결과를 모를 때만 사용자가 정할 수 있다. */
export async function confirmProblem({ ctx, runner }: Deps, stepId: string): Promise<string | undefined> {
  if (jobState(ctx, stepId) === undefined) return undefined
  let report: JobReport
  try {
    report = await runner.query(stepId)
  } catch (error) {
    return `스크립트가 끝났는지 확인할 수 없습니다 (${(error as Error).message})`
  }
  if (report.state === 'running') return '스크립트가 아직 실행 중입니다'
  if (report.state === 'exited') return '스크립트의 결과가 확인됐습니다. 이어서 진행하세요'
  return undefined
}

/** Runner가 모른다고 답한 작업이 도는 중으로 적혀 있으면 닫는다. writeTx 안에서 부른다. */
export function closeUnknownJob(ctx: Ctx, run: JobRun, jobId: string): void {
  if (jobState(ctx, jobId) === 'running') closeJob(ctx, run, jobId, { state: 'unknown' })
}

/**
 * 끝나는 실행에서 결과를 모른다고 닫은 작업을 다시 지켜본다. 스크립트가 실제로는 돌고 있으면 tick이 끝낸다.
 * 실행의 상태를 바꾸는 writeTx 안에서 부른다.
 */
export function reopenJobs(ctx: Ctx, run: JobRun): void {
  const ids = ctx.db
    .prepare(`SELECT j.id FROM jobs j JOIN steps s ON s.id = j.step_id WHERE s.run_id = ? AND j.state = 'unknown' ORDER BY j.rowid`)
    .pluck()
    .all(run.id) as string[]
  for (const id of ids) reopenJob(ctx, run, id)
}

function reopenJob(ctx: Ctx, run: JobRun, jobId: string): void {
  ctx.db.prepare(`UPDATE jobs SET state = 'running', ended_at = NULL WHERE id = ?`).run(jobId)
  jobEvent(ctx, run, { id: jobId, state: 'running' })
}

function closeJob(ctx: Ctx, run: JobRun, jobId: string, report: Exclude<JobReport, { state: 'running' }>): void {
  const [exitCode, logPath] = report.state === 'exited' ? [report.exitCode, report.logPath] : [null, null]
  ctx.db
    .prepare('UPDATE jobs SET state = ?, exit_code = ?, log_path = ?, ended_at = ? WHERE id = ?')
    .run(report.state, exitCode, logPath, ctx.clock.now(), jobId)
  jobEvent(ctx, run, { id: jobId, state: report.state, exitCode })
}

function jobEvent(ctx: Ctx, run: JobRun, payload: unknown): void {
  appendEvent(ctx.db, { type: 'jobs.status', workId: run.work_id, runId: run.id, payload }, ctx.clock.now())
}

/** 이 작업에 대한 마지막 기록이 연결 실패인가 */
function inOutage({ db }: Ctx, run: JobRun, jobId: string): boolean {
  const last = db
    .prepare(
      `SELECT type FROM events WHERE run_id = ? AND type IN ('jobs.status', 'runner.unreachable', 'runner.reachable')
         AND COALESCE(json_extract(payload, '$.jobId'), json_extract(payload, '$.id')) = ?
       ORDER BY seq DESC LIMIT 1`,
    )
    .pluck()
    .get(run.id, jobId)
  return last === 'runner.unreachable'
}

/** Runner에 닿지 못했다. 이어지는 동안 tick마다 쌓이지 않게 작업마다 한 번만 적는다. */
function unreachable(ctx: Ctx, run: JobRun, jobId: string, error: unknown): void {
  assertLease(ctx)
  if (inOutage(ctx, run, jobId)) return
  writeTx(ctx, () => runnerEvent(ctx, run, 'runner.unreachable', { jobId, message: String(error) }))
}

/**
 * 연결이 돌아왔다. 그래야 다음에 끊긴 것을 새로 적는다.
 * unknown은 넣지 않는다. 시작 요청만 실패하는 동안 tick마다 두 이벤트가 번갈아 쌓인다.
 * 끊긴 동안 적지 않은 시작(started)은 여기서 한 번 적는다.
 */
function reached(ctx: Ctx, run: JobRun, jobId: string, { started = false } = {}): void {
  if (!inOutage(ctx, run, jobId)) return
  writeTx(ctx, () => {
    runnerEvent(ctx, run, 'runner.reachable', { jobId })
    if (started) jobEvent(ctx, run, { id: jobId, state: 'running' })
  })
}

function runnerEvent(ctx: Ctx, run: JobRun, type: string, payload: unknown): void {
  appendEvent(ctx.db, { type, workId: run.work_id, runId: run.id, payload }, ctx.clock.now())
}
