import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import type { RunStatus, WorkDefinition, WorkStatus } from '@hub/protocol'
import { resolveInside } from '../../artifacts/store.ts'
import { appendEvent } from '../../db/events.ts'
import type { Ctx } from '../../db/lease.ts'
import { Refused } from '../../errors.ts'
import { InvalidDefinition } from '../../works/works.ts'
import type { EngineDeps } from '../engine.ts'
import { rewind, type StepRow } from '../graph.ts'
import { isKnownStatus, transition } from '../transition.ts'

export type Deps = Required<Omit<EngineDeps, 'onRunError' | 'stopMs'>>
export type Step = WorkDefinition['steps'][number]

export interface RunRow {
  id: string
  work_id: string
  version: number
  status: RunStatus
  work_status: WorkStatus
}

/** RunRow를 읽는 SQL. 뒤에 WHERE를 붙인다. */
export const RUN_SQL =
  'SELECT r.id, r.work_id, r.version, r.status, w.status AS work_status FROM runs r JOIN works w ON w.id = r.work_id'

/** 단계 하나를 처리하는 데 필요한 것. DB에서 방금 읽은 값이다. */
export interface Task {
  run: RunRow
  def: WorkDefinition
  step: Step
  row: StepRow
  /** 실행 폴더 */
  dir: string
}

/**
 * 단계 종류별 처리. true면 상태가 바뀌었으니 DB를 다시 읽어 이어 가고, false면 다음 tick까지 기다린다.
 * await 뒤에는 상태가 바뀌었을 수 있으므로 쓰기 전에 unchanged를 확인한다.
 */
export interface StepHandler {
  /** Claude 세션을 쓴다. 자리가 모자랄 수 있어 다른 실행을 모두 본 뒤 우선순위대로 시작한다. */
  usesSession?: boolean
  /** pending 단계를 시작한다. */
  start(deps: Deps, task: Task): Promise<boolean>
  /** running이나 waiting인 단계를 이어 간다. 다시 시작한 뒤에도 여기로 온다. */
  resume(deps: Deps, task: Task): Promise<boolean>
  /**
   * 사용자가 needs_check를 확정할 때 단계에 딸린 기록도 맞춘다. 단계 결과에 더할 record나 확정할 수 없는 이유를 돌려준다. writeTx 안에서 부른다.
   * 정의를 읽을 수 없으면 task가 없다. 이때는 failed만 온다.
   */
  resolve?(deps: Deps, at: Pick<Task, 'run' | 'row'>, task: Task | undefined, outcome: 'succeeded' | 'failed'): { problem: string } | { record?: object }
}

export class UnsupportedStep extends Error {
  constructor(what: string, stepId: string) {
    super(`아직 처리할 수 없는 단계입니다: ${stepId} (${what})`)
    this.name = 'UnsupportedStep'
  }
}

/** 새 버전이 남긴 정의나 단계를 이 버전이 다룰 수 없다는 오류면 그 이유(16.4). 다른 오류는 버그이므로 undefined다. */
export function unreadable(error: unknown): string | undefined {
  if (!(error instanceof InvalidDefinition || error instanceof UnsupportedStep)) return undefined
  return `이 버전이 처리할 수 없습니다. ${error.message}`
}

export function unchanged({ db }: Ctx, { run, row }: Task): boolean {
  const now = db
    .prepare('SELECT s.status AS step, r.status AS run FROM steps s JOIN runs r ON r.id = s.run_id WHERE s.id = ?')
    .get(row.id) as { step: string; run: string }
  return now.step === row.status && now.run === run.status
}

/** 단계마다 가장 최근 시도 */
export function latestSteps({ db }: Ctx, runId: string): StepRow[] {
  return db
    .prepare(
      `SELECT id, step_key AS stepKey, attempt, status FROM steps s WHERE run_id = ?
         AND attempt = (SELECT MAX(attempt) FROM steps WHERE run_id = s.run_id AND step_key = s.step_key)`,
    )
    .all(runId) as StepRow[]
}

export function insertStep({ db }: Ctx, runId: string, step: Step, attempt = 1, feedback: string | null = null): void {
  db.prepare(`INSERT INTO steps (id, run_id, step_key, kind, status, attempt, feedback) VALUES (?, ?, ?, ?, 'pending', ?, ?)`)
    .run(randomUUID(), runId, step.id, step.kind, attempt, feedback)
}

export const outputOf = (step: Step): string | undefined => ('output' in step ? step.output : undefined)

/** 단계의 산출물 경로. 링크로 실행 폴더를 벗어나면 오류다. */
export const outputPath = (dir: string, output: string): string => resolveInside(dir, `out/${output}`)

/** 산출물 파일을 읽거나 보관하지 못했다. 원본이 잠겼거나 디스크가 모자란 것 등이다. 고치고 다시 할 수 있어 이유를 보여 준다. */
export class StoreError extends Refused {
  constructor(output: string, cause: unknown) {
    super(`산출물을 보관하지 못했습니다: ${output} (${(cause as Error).message})`, { cause })
    this.name = 'StoreError'
  }
}

/** 산출물을 보관하고 기록한다. 받을 수 없으면 이유를 돌려주고, 파일 오류는 StoreError로 던진다. writeTx 안에서 부른다. */
export function storeOutput({ ctx, artifacts }: Deps, { run, step, row, dir }: Task): string | undefined {
  const output = outputOf(step)
  if (output === undefined) return undefined
  let file: string
  try {
    file = outputPath(dir, output)
  } catch (error) {
    return (error as Error).message
  }
  let stored: ReturnType<typeof artifacts.put>
  try {
    const stat = statSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile()) return `산출물이 없습니다: ${output}`
    if (stat.size === 0) return `산출물이 비어 있습니다: ${output}`
    // 보관과 기록 사이에 await를 넣지 않는다. 영구 삭제가 사본을 지울 수 있다.
    stored = artifacts.put(file)
  } catch (error) {
    throw new StoreError(output, error)
  }
  ctx.db
    .prepare(`INSERT INTO artifacts (id, run_id, step_id, kind, path, sha256, version) VALUES (?, ?, ?, 'file', ?, ?, ?)`)
    .run(randomUUID(), run.id, row.id, stored.path, stored.sha256, row.attempt)
  return undefined
}

/** 단계를 실패로 두고 onFail을 따른다. reason은 지울 수 없는 이벤트에 남으므로 세션의 글을 넣지 않는다. detail은 되돌아간 단계의 의견에만 붙인다. writeTx 안에서 부른다. */
export function failStep(ctx: Ctx, { run, def, step, row }: Task, reason: string, detail = ''): void {
  transition(ctx, 'step', row.id, 'failed', { reason })
  const rule = 'onFail' in step ? step.onFail : undefined
  const failures = ctx.db
    .prepare(`SELECT COUNT(*) FROM steps WHERE run_id = ? AND step_key = ? AND status = 'failed'`)
    .pluck()
    .get(run.id, step.id) as number
  if (!rule || failures > rule.max) {
    transition(ctx, 'run', run.id, 'failed', { reason: `단계 ${step.id} 실패: ${reason}` })
    return
  }
  const feedback = `단계 ${step.id} 실패: ${reason}${detail === '' ? '' : `\n${detail}`}`
  rewindTo(ctx, run, def, rule.retryStep, feedback)
}

/** retryStep과 그 뒤 단계의 새 시도를 넣는다. feedback은 지난 실패다. 수정 요청은 approvals에 남아 있으므로 넣지 않는다. writeTx 안에서 부른다. */
export function rewindTo(ctx: Ctx, run: RunRow, def: WorkDefinition, retryStep: string, feedback: string | null): void {
  const latest = latestSteps(ctx, run.id)
  const steps = rewind(def, latest, retryStep)
  for (const key of steps) {
    const attempt = latest.find((r) => r.stepKey === key)!.attempt + 1
    insertStep(ctx, run.id, def.steps.find((s) => s.id === key)!, attempt, key === retryStep ? feedback : null)
  }
  appendEvent(
    ctx.db,
    { type: 'runs.rewound', workId: run.work_id, runId: run.id, payload: { retryStep, steps } },
    ctx.clock.now(),
  )
}

/** 결과를 알 수 없거나 이 버전이 다룰 수 없는 단계와 실행을 사용자 확인으로 넘긴다. writeTx 안에서 부른다. */
export function needsCheck(ctx: Ctx, { run, row }: Pick<Task, 'run'> & { row?: StepRow }, reason: string): void {
  if (row) transition(ctx, 'step', row.id, 'needs_check', { reason })
  // 기다리던 실행(queued, waiting_session 등)은 running을 거쳐야 needs_check로 갈 수 있다.
  if (isKnownStatus('run', run.status) && run.status !== 'running' && run.status !== 'waiting_approval') {
    transition(ctx, 'run', run.id, 'running', { reason })
  }
  transition(ctx, 'run', run.id, 'needs_check', { reason })
}
