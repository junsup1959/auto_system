import { createApproval } from '../../approvals/approvals.ts'
import { writeTx } from '../../db/lease.ts'
import { transition } from '../transition.ts'
import type { StepHandler } from './handler.ts'

/** 보여 줄 것의 해시를 담은 승인을 만들고 기다린다. 판정은 Engine.decide가 한다. */
export const approvalHandler: StepHandler = {
  async start(deps, task) {
    const { ctx } = deps
    const { run, row } = task
    writeTx(ctx, () => {
      transition(ctx, 'step', row.id, 'running')
      transition(ctx, 'step', row.id, 'waiting')
      transition(ctx, 'run', run.id, 'waiting_approval')
      createApproval(deps, task)
    })
    return false
  },

  // waiting_approval인 실행에는 pending 승인이 있어야 한다. 확인(needs_check)을 거쳤으면 새로 만든다.
  async resume(deps, task) {
    const { ctx } = deps
    const { run, row } = task
    if (run.status !== 'running' && run.status !== 'waiting_approval') return false
    const pending = ctx.db.prepare(`SELECT 1 FROM approvals WHERE step_id = ? AND state = 'pending'`).get(row.id)
    if (pending) return false
    writeTx(ctx, () => {
      if (run.status === 'running') transition(ctx, 'run', run.id, 'waiting_approval')
      createApproval(deps, task)
    })
    return false
  },
}
