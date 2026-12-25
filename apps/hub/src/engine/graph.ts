import type { StepStatus, WorkDefinition } from '@hub/protocol'

export interface StepRow {
  id: string
  stepKey: string
  attempt: number
  status: StepStatus
}

const byKey = (rows: StepRow[]) => new Map(rows.map((row) => [row.stepKey, row.status]))

/** 지금 시작할 수 있는 단계. latest는 단계마다 가장 최근 시도, 결과는 정의에 적힌 순서다. */
export function readySteps(def: WorkDefinition, latest: StepRow[]): string[] {
  const status = byKey(latest)
  return def.steps
    .filter((step) => status.get(step.id) === 'pending' && step.needs.every((id) => status.get(id) === 'succeeded'))
    .map((step) => step.id)
}

/** 새 시도가 필요한 단계: retryStep과 그 뒤에 이어진 단계. 아직 pending인 단계는 그대로 쓰면 되므로 뺀다. */
export function rewind(def: WorkDefinition, latest: StepRow[], retryStep: string): string[] {
  const affected = new Set([retryStep])
  // needs가 정의 순서를 따르지 않을 수 있어 더 늘지 않을 때까지 본다.
  for (let size = 0; size !== affected.size; ) {
    size = affected.size
    for (const step of def.steps) if (step.needs.some((id) => affected.has(id))) affected.add(step.id)
  }
  const status = byKey(latest)
  return def.steps.map((step) => step.id).filter((id) => affected.has(id) && status.get(id) !== 'pending')
}
