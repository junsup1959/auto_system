import { readFileSync } from 'node:fs'
import { parseDefinition, type StepStatus, type WorkDefinition } from '@hub/protocol'
import { expect, test } from 'vitest'
import { readySteps, rewind, type StepRow } from '../src/engine/graph.ts'

function load(text: string): WorkDefinition {
  const parsed = parseDefinition(text)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.problems))
  return parsed.value
}
const weekly = load(
  readFileSync(new URL('../../../packages/protocol/test/fixtures/weekly-report.yaml', import.meta.url), 'utf8'),
)
const rows = (def: WorkDefinition, status: (key: string) => StepStatus): StepRow[] =>
  def.steps.map((s) => ({ id: `id-${s.id}`, stepKey: s.id, attempt: 1, status: status(s.id) }))
const all = (status: StepStatus) => rows(weekly, () => status)

// left와 right는 서로 이어지지 않는다. 정의 순서는 needs와 다르다.
const forked = load(`
id: forked
name: n
project: p
type: t
lifetime: once
dataPolicy: external_ok
steps:
  - { id: end, kind: script, run: a.py, needs: [left, right] }
  - { id: right, kind: script, run: a.py, needs: [root] }
  - { id: left, kind: script, run: a.py, needs: [root] }
  - { id: root, kind: script, run: a.py }
`)

test('needs가 모두 성공한 pending 단계만 정의 순서로 고른다', () => {
  expect(readySteps(weekly, all('pending'))).toEqual(['collect'])
  expect(readySteps(forked, rows(forked, (k) => (k === 'root' ? 'succeeded' : 'pending')))).toEqual(['right', 'left'])
  expect(readySteps(forked, rows(forked, (k) => (k === 'end' ? 'pending' : k === 'left' ? 'failed' : 'succeeded')))).toEqual([])
  expect(readySteps(weekly, all('succeeded'))).toEqual([])
})

test('되돌리면 그 단계와 뒤의 단계만 다시 한다', () =>
  expect(rewind(weekly, all('succeeded'), 'draft')).toEqual(['draft', 'verify', 'render', 'confirm', 'publish']))

test('나란한 단계는 되돌리지 않고, 아직 시작하지 않은 단계는 새로 만들지 않는다', () => {
  expect(rewind(forked, rows(forked, () => 'succeeded'), 'left')).toEqual(['end', 'left'])
  expect(rewind(forked, rows(forked, (k) => (k === 'end' ? 'pending' : 'succeeded')), 'root')).toEqual(['right', 'left', 'root'])
})
