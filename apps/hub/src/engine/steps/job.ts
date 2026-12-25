import { rmSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { JobReport, JobSpec } from '@hub/protocol'
import { appendEvent } from '../../db/events.ts'
import { type Ctx, writeTx } from '../../db/lease.ts'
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
    if (report.state === 'running') return false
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
    jobEvent(ctx, run, { id: row.id, state: 'running' })
    return made
  })
  if (!spec) return true

  try {
    await runner.start(spec)
  } catch (error) {
    unreachable(ctx, run, row.id, error)
  }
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
  const { exitCode, timedOut, outputTail } = report
  ctx.db.prepare('UPDATE steps SET result = ? WHERE id = ?').run(JSON.stringify({ exitCode, timedOut, outputTail }), task.row.id)
  let problem: string | undefined
  if (timedOut) problem = `제한 시간(${step.timeoutSec}초)을 넘겼습니다`
  else if (exitCode === null) problem = '종료 코드 없이 끝났습니다'
  else if (exitCode !== 0) problem = `종료 코드 ${exitCode}`
  else problem = storeOutput(deps, task)

  if (problem === undefined) transition(ctx, 'step', task.row.id, 'succeeded')
  else failStep(ctx, task, problem, outputTail)
}

/** 끝난 실행에 남은 작업을 정리한다. 실행과 단계의 상태는 바꾸지 않는다. */
export async function reapJob({ ctx, runner }: Deps, run: JobRun, jobId: string): Promise<void> {
  let report: JobReport
  try {
    report = await runner.query(jobId)
    if (report.state === 'running') await runner.kill(jobId)
  } catch (error) {
    unreachable(ctx, run, jobId, error)
    return
  }
  const ended = report
  if (ended.state !== 'running') writeTx(ctx, () => closeJob(ctx, run, jobId, ended))
}

/** Runner가 실제로 끝났다고 하기 전까지 작업 기록은 running으로 둔다. */
export async function killJob({ ctx, runner }: Deps, run: JobRun, jobId: string): Promise<void> {
  try {
    await runner.kill(jobId)
  } catch (error) {
    unreachable(ctx, run, jobId, error)
  }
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

/** Runner에 닿지 못했다. 이어지는 동안 tick마다 쌓이지 않게 한 번만 적는다. */
function unreachable(ctx: Ctx, run: JobRun, jobId: string, error: unknown): void {
  writeTx(ctx, () => {
    const last = ctx.db.prepare('SELECT type, payload FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT 1').get(run.id) as
      | { type: string; payload: string }
      | undefined
    if (last?.type === 'runner.unreachable' && (JSON.parse(last.payload) as { jobId: string }).jobId === jobId) return
    appendEvent(
      ctx.db,
      { type: 'runner.unreachable', workId: run.work_id, runId: run.id, payload: { jobId, message: String(error) } },
      ctx.clock.now(),
    )
  })
}
