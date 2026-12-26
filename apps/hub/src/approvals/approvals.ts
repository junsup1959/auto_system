import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { type ApprovalState, showSource } from '@hub/protocol'
import { appendEvent } from '../db/events.ts'
import { type Ctx, writeTx } from '../db/lease.ts'
import { NotFound, Refused } from '../errors.ts'
import type { StepRow } from '../engine/graph.ts'
import {
  type Deps, latestSteps, outputOf, rewindTo, type Step, type Task, UnsupportedStep,
} from '../engine/steps/handler.ts'
import { transition } from '../engine/transition.ts'

export type Verdict = 'approve' | 'changes' | 'reject'

export interface Decision {
  verdict: Verdict
  reason?: string
  /** 화면에 보여 준 승인의 artifact_hash */
  artifactHash: string
  by: string
  via: 'web'
}

export interface DecideResult {
  applied: boolean
  state: Exclude<ApprovalState, 'pending'>
}

/** 승인 화면에 보여 주는 것 하나. path가 있으면 보관한 사본이다. */
export interface Shown {
  name: string
  sha256: string
  path?: string
  /** 사본을 보여 줄 수 없는 이유 */
  damaged?: string
}

const MAX_REASON = 10_000

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

const byName = <T>(a: [string, T], b: [string, T]): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)

export function artifactHash(shown: { name: string; sha256: string }[]): string {
  const sorted = shown.map((s): [string, string] => [s.name, s.sha256]).sort(byName)
  return sha256(JSON.stringify(sorted.map(([name, hash]) => ({ name, sha256: hash }))))
}

/** 모든 깊이에서 키를 정렬한 JSON */
function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(byName)) : v,
  )
}

/** 사본이 그대로면 undefined, 아니면 이유 */
function damage({ artifacts }: Deps, sha: string, path: string): string | undefined {
  const unreadable = '사본을 읽을 수 없습니다'
  try {
    if (artifacts.verify(sha)) return undefined
    return existsSync(path) ? '사본의 내용이 바뀌었습니다' : unreadable
  } catch {
    return unreadable
  }
}

/** show의 항목마다 그것을 만든 단계의 가장 최근 시도에서 가져온다. 산출물 이름이 단계 id보다 먼저다. */
function shownItems(deps: Deps, { run, def, step }: Task): Shown[] {
  const { db } = deps.ctx
  if (step.kind !== 'approval') throw new UnsupportedStep(step.kind, step.id)
  const latest = latestSteps(deps.ctx, run.id)
  return step.show.map((name): Shown => {
    const made = showSource(def.steps, step, name)
    const row = made && latest.find((r) => r.stepKey === made.id)
    if (!made || !row) throw new UnsupportedStep(`show: ${name}`, step.id)
    if (row.status !== 'succeeded') throw new Error(`성공하지 않은 단계는 보여 줄 수 없습니다: ${made.id} (${row.status})`)
    if (outputOf(made) === undefined) {
      const result = db.prepare('SELECT result FROM steps WHERE id = ?').pluck().get(row.id) as string | null
      return { name, sha256: sha256(sortedJson(result === null ? null : JSON.parse(result))) }
    }
    const file = db.prepare('SELECT path, sha256 FROM artifacts WHERE step_id = ? ORDER BY rowid DESC LIMIT 1').get(row.id) as
      | { path: string; sha256: string }
      | undefined
    if (!file) throw new Error(`보여 줄 산출물의 기록이 없습니다: ${name}`)
    return { name, sha256: file.sha256, path: file.path, damaged: damage(deps, file.sha256, file.path) }
  })
}

/** 지금 보여 줄 것으로 승인 1건을 만든다. writeTx 안에서 부른다. */
export function createApproval(deps: Deps, task: Task): void {
  const { ctx } = deps
  const { run, row } = task
  const shown = shownItems(deps, task)
  const id = randomUUID()
  const hash = artifactHash(shown)
  const now = ctx.clock.now()
  ctx.db
    .prepare(
      `INSERT INTO approvals (id, work_id, run_id, step_id, kind, payload, artifact_hash, state, created_at)
       VALUES (?, ?, ?, ?, 'step', ?, ?, 'pending', ?)`,
    )
    .run(id, run.work_id, run.id, row.id, JSON.stringify({ shown }), hash, now)
  const payload = { id, stepId: row.id, artifactHash: hash }
  appendEvent(ctx.db, { type: 'approvals.created', workId: run.work_id, runId: run.id, payload }, now)
}

interface ApprovalRow {
  run_id: string
  step_id: string
  state: ApprovalState
  artifact_hash: string
  payload: string
}

const filled = (value: unknown): boolean => typeof value === 'string' && value.trim() !== ''

/** 받을 수 없는 판정이면 던지고, 저장할 사유를 돌려준다. 타입을 믿지 않는다. */
function checkedReason(step: Step, d: Decision): string | null {
  if (typeof d !== 'object' || d === null) throw new Refused('판정 요청의 형식이 맞지 않습니다')
  if (!filled(d.artifactHash)) throw new Refused('보여 준 내용의 해시(artifactHash)가 필요합니다')
  if (!filled(d.by)) throw new Refused('판정한 사람(by)이 필요합니다')
  if (d.via !== 'web') throw new Refused(`승인을 받지 않는 경로(via)입니다: ${d.via}`)
  const { verdict, reason } = d
  if (verdict !== 'approve' && verdict !== 'changes' && verdict !== 'reject') throw new Refused(`모르는 판정입니다: ${verdict}`)
  if (reason !== undefined && typeof reason !== 'string') throw new Refused('사유는 글자여야 합니다')
  const given = reason?.trim() ? reason : null
  if (given === null && verdict !== 'approve') throw new Refused('반려와 수정 요청에는 사유가 필요합니다')
  if (reason !== undefined && reason.length > MAX_REASON) throw new Refused(`사유는 ${MAX_REASON}자까지 적을 수 있습니다`)
  if (verdict === 'changes' && !(step.kind === 'approval' && step.onReject)) {
    throw new Refused(`이 단계는 수정 요청을 받지 않는 승인입니다: ${step.id}`)
  }
  return given
}

/** 사용자의 판정. 확인과 반영이 한 트랜잭션이다. 다음 단계를 시작하는 것은 tick이 한다. */
export function decideApproval(
  deps: Deps,
  loadTask: (runId: string, row: StepRow) => Task,
  approvalId: string,
  d: Decision,
): DecideResult {
  const { ctx } = deps
  return writeTx(ctx, (): DecideResult => {
    if (typeof approvalId !== 'string') throw new NotFound(`승인이 없습니다: ${String(approvalId)}`)
    const approval = ctx.db
      .prepare('SELECT run_id, step_id, state, artifact_hash, payload FROM approvals WHERE id = ?')
      .get(approvalId) as ApprovalRow | undefined
    if (!approval) throw new NotFound(`승인이 없습니다: ${approvalId}`)
    if (approval.state !== 'pending') return { applied: false, state: approval.state }

    const row = latestSteps(ctx, approval.run_id).find((r) => r.id === approval.step_id)
    const runStatus = ctx.db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(approval.run_id)
    if (row?.status !== 'waiting' || runStatus !== 'waiting_approval') {
      throw new Refused(`승인을 기다리는 단계가 아닙니다: ${approvalId}`)
    }
    const task = loadTask(approval.run_id, row)
    const reason = checkedReason(task.step, d)

    const { shown } = JSON.parse(approval.payload) as { shown: Shown[] }
    // 손상됨으로 보여 준 것은 내용을 보지 못했으므로, 사본이 돌아왔어도 새로 보여 준 뒤에 승인받는다.
    const unseen = () => {
      for (const s of shown) {
        const why = s.damaged ?? (s.path === undefined ? undefined : damage(deps, s.sha256, s.path))
        if (why) return why
      }
      return undefined
    }
    const stale =
      d.artifactHash !== approval.artifact_hash ? '보여 준 해시와 다릅니다' : d.verdict === 'approve' ? unseen() : undefined
    if (stale) {
      transition(ctx, 'approval', approvalId, 'invalidated', { reason: stale })
      createApproval(deps, task)
      return { applied: false, state: 'invalidated' }
    }

    const state = ({ approve: 'approved', changes: 'changes_requested', reject: 'rejected' } as const)[d.verdict]
    const why = { reason: reason ?? undefined }
    transition(ctx, 'approval', approvalId, state, why)
    ctx.db
      .prepare('UPDATE approvals SET reason = ?, decided_by = ?, decided_via = ?, decided_at = ? WHERE id = ?')
      .run(reason, d.by, d.via, ctx.clock.now(), approvalId)
    const result = { verdict: d.verdict, reason: reason ?? undefined, approvalId }
    ctx.db.prepare('UPDATE steps SET result = ? WHERE id = ?').run(JSON.stringify(result), row.id)

    transition(ctx, 'step', row.id, d.verdict === 'approve' ? 'succeeded' : 'cancelled', why)
    if (d.verdict === 'reject') transition(ctx, 'run', approval.run_id, 'cancelled', why)
    else transition(ctx, 'run', approval.run_id, 'running', { reason: d.verdict === 'approve' ? '승인' : '수정 요청' })
    if (d.verdict === 'changes' && task.step.kind === 'approval') {
      rewindTo(ctx, task.run, task.def, task.step.onReject!.retryStep, null)
    }
    return { applied: true, state }
  })
}
