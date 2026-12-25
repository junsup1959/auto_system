import { type ApprovalState, publishSource } from '@hub/protocol'
import { artifactHash, type Shown } from '../../approvals/approvals.ts'
import { type Ctx, writeTx } from '../../db/lease.ts'
import { confirmEffect, effectKey, openEffect, publishFile } from '../../effects/publish.ts'
import { transition } from '../transition.ts'
import {
  type Deps, failStep, latestSteps, needsCheck, type Step, type StepHandler, type Task, unchanged, UnsupportedStep,
} from './handler.ts'

type PublishStep = Extract<Step, { kind: 'action' }> & { artifact: string; target: string }

/** 외부 반영. 지금은 승인된 산출물을 지정 폴더에 저장하는 file.publish만 한다. */
export const actionHandler: StepHandler = {
  async start({ ctx }, task) {
    publishStep(task.step)
    writeTx(ctx, () => transition(ctx, 'step', task.row.id, 'running'))
    return true
  },

  async resume(deps, task) {
    const { ctx } = deps
    const { run, def, row } = task
    if (run.status !== 'running') return false
    const step = publishStep(task.step)
    const file = approvedFile(ctx, task)
    const result =
      typeof file === 'string'
        ? ({ state: 'failed', reason: file } as const)
        : await publishFile(ctx, {
            runId: run.id, stepId: row.id, stepKey: step.id, target: step.target, dir: def.targets[step.target]!.path,
            name: step.artifact.split(/[\\/]/).at(-1)!, sha256: file.sha256, source: file.path,
          })

    writeTx(ctx, () => {
      // 저장하는 사이에 취소됐으면 반영 기록만 남긴다.
      if (!unchanged(ctx, task)) return
      if (result.state !== 'done') return (result.state === 'failed' ? failStep : needsCheck)(ctx, task, result.reason)
      const { sha256 } = file as StoredFile
      ctx.db.prepare('UPDATE steps SET result = ? WHERE id = ?').run(JSON.stringify({ path: result.path, sha256 }), row.id)
      transition(ctx, 'step', row.id, 'succeeded')
    })
    return true
  },

  resolve({ ctx }: Deps, { run, row }, task, outcome) {
    return confirmEffect(ctx, task ? currentKey(ctx, task) : openEffect(ctx, run.id, row.stepKey), outcome)
  },
}

/** 지금 산출물을 저장할 때 쓰는 키. file.publish가 아니면 없다. */
function currentKey(ctx: Ctx, task: Task): string | undefined {
  const { run, step } = task
  if (step.kind !== 'action' || step.action !== 'file.publish' || step.target === undefined) return undefined
  const file = producedFile(ctx, task)
  return file && effectKey({ runId: run.id, stepKey: step.id, target: step.target, sha256: file.sha256 })
}

function publishStep(step: Step): PublishStep {
  if (step.kind !== 'action') throw new UnsupportedStep(step.kind, step.id)
  if (step.action !== 'file.publish') throw new UnsupportedStep(step.action, step.id)
  return step as PublishStep
}

interface StoredFile {
  path: string
  sha256: string
}

/** 산출물을 만드는 단계의 가장 최근 시도가 남긴 사본 */
function producedFile(ctx: Ctx, { run, def, step }: Task): StoredFile | undefined {
  const source = publishSource(def.steps, step)?.source
  const made = source && latestSteps(ctx, run.id).find((r) => r.stepKey === source.id)
  if (!made) return undefined
  return ctx.db.prepare('SELECT path, sha256 FROM artifacts WHERE step_id = ? ORDER BY rowid DESC LIMIT 1').get(made.id) as
    | StoredFile
    | undefined
}

/** 지금 시도의 승인이 바로 이 내용을 보여 줬을 때만 사본을 돌려준다. 아니면 이유다. */
function approvedFile(ctx: Ctx, task: Task): StoredFile | string {
  const { run, def } = task
  const { artifact } = publishStep(task.step)
  const file = producedFile(ctx, task)
  if (!file) return `저장할 산출물의 기록이 없습니다: ${artifact}`

  const latest = latestSteps(ctx, run.id)
  const approved = publishSource(def.steps, task.step)!.approvals.some(({ step, items }) => {
    const row = latest.find((r) => r.stepKey === step.id)
    const approvals = ctx.db
      .prepare('SELECT state, payload, artifact_hash FROM approvals WHERE step_id = ?')
      .all(row!.id) as { state: ApprovalState; payload: string; artifact_hash: string }[]
    return approvals.some((a) => {
      if (a.state !== 'approved') return false
      const shown = readShown(a.payload)
      return shown !== undefined && artifactHash(shown) === a.artifact_hash &&
        shown.some((s) => items.includes(s.name) && s.sha256 === file.sha256)
    })
  })
  return approved ? file : `승인한 내용과 일치하지 않아 저장하지 않았습니다: ${artifact}`
}

function readShown(payload: string): Shown[] | undefined {
  try {
    const { shown } = JSON.parse(payload) as { shown?: unknown }
    return Array.isArray(shown) && shown.every((s) => s !== null && typeof s === 'object') ? (shown as Shown[]) : undefined
  } catch {
    return undefined
  }
}
