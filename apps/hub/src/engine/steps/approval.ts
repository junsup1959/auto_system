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

  async resume() {
    return false
  },
}
