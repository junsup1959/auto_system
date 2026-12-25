import { readFileSync } from 'node:fs'
import YAML from 'yaml'
import { describe, expect, test } from 'vitest'
import { activationProblems, parseDefinition, type WorkDefinition } from '../src/index.ts'

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}.yaml`, import.meta.url), 'utf8')
const weekly = fixture('weekly-report')
const login = fixture('login-improvement')

const ok = (yaml: string): WorkDefinition => {
  const r = parseDefinition(yaml)
  if (!r.ok) throw new Error(JSON.stringify(r.problems))
  return r.value
}
const bad = (edit: (d: any) => void, base = weekly) => {
  const d = YAML.parse(base)
  edit(d)
  const r = parseDefinition(YAML.stringify(d))
  return r.ok ? [] : r.problems.map((p) => p.path)
}
const accepted = (edit: (d: any) => void, base = weekly) => {
  const d = YAML.parse(base)
  edit(d)
  ok(YAML.stringify(d))
}

test('설계 문서의 두 예를 받는다', () => {
  expect(ok(weekly).steps.map((s) => s.id)).toEqual(['collect', 'draft', 'verify', 'render', 'confirm', 'publish'])
  expect(ok(login).steps.map((s) => s.id)).toEqual(['plan', 'approve_plan', 'build', 'test', 'approve_merge', 'merge'])
})

test.each<[string, (d: any) => void, string]>([
  ['단계 id 중복', (d) => { d.steps[1].id = 'collect' }, 'steps.1.id'],
  ['없는 선행 단계', (d) => { d.steps[1].needs = ['x'] }, 'steps.1.needs'],
  ['순환', (d) => { d.steps[0].needs = ['publish'] }, 'steps'],
  ['자기 자신을 선행 단계로', (d) => { d.steps[0].needs = ['collect'] }, 'steps'],
  ['뒤 단계로 되돌리기', (d) => { d.steps[2].onFail = { retryStep: 'publish', max: 1 } }, 'steps.2.onFail.retryStep'],
  ['앞에 적었지만 이어지지 않은 단계로 되돌리기', (d) => { d.steps[2].needs = []; d.steps[2].onFail = { retryStep: 'draft' } }, 'steps.2.onFail.retryStep'],
  ['수정 요청을 뒤 단계로 되돌리기', (d) => { d.steps[4].onReject = { retryStep: 'publish' } }, 'steps.4.onReject.retryStep'],
  ['자료 정책 없음', (d) => { delete d.dataPolicy }, 'dataPolicy'],
  ['local_only에 agent', (d) => { d.dataPolicy = 'local_only' }, 'steps.1.kind'],
  ['local_only에 collab', (d) => { d.dataPolicy = 'local_only'; d.steps[1] = { id: 'draft', kind: 'collab', needs: ['collect'], goal: '요청' } }, 'steps.1.kind'],
  ['등록되지 않은 대상', (d) => { d.steps[5].target = 'x' }, 'steps.5.target'],
  ['객체 기본 속성 이름의 대상', (d) => { d.steps[5].target = 'toString' }, 'steps.5.target'],
  ['대상 없는 file.publish', (d) => { delete d.steps[5].target }, 'steps.5.target'],
  ['산출물 없는 file.publish', (d) => { delete d.steps[5].artifact }, 'steps.5.artifact'],
  ['만들지 않는 산출물', (d) => { d.steps[5].artifact = 'x.docx' }, 'steps.5.artifact'],
  ['승인에서 보여 주지 않은 산출물 반영', (d) => { d.steps[4].show = ['verify'] }, 'steps.5.artifact'],
  ['승인 없이 산출물 반영', (d) => { d.steps[5].needs = ['render'] }, 'steps.5.artifact'],
  ['보여 줄 것이 없는 이름', (d) => { d.steps[4].show = ['report.docx', 'nothing'] }, 'steps.4.show.1'],
  ['뒤 단계를 보여 주기', (d) => { d.steps[4].show = ['report.docx', 'publish'] }, 'steps.4.show.1'],
  ['run과 command를 함께', (d) => { d.steps[2].command = 'testCommand' }, 'steps.2'],
  ['run도 command도 없는 check', (d) => { delete d.steps[2].run }, 'steps.2'],
  ['산출물 이름 중복', (d) => { d.steps[3].output = 'report.md' }, 'steps.3.output'],
  ['폴더 밖 스크립트', (d) => { d.steps[0].run = '../x.py' }, 'steps.0.run'],
  ['절대 경로 스크립트', (d) => { d.steps[0].run = '\\x.py' }, 'steps.0.run'],
  ['폴더 밖 산출물', (d) => { d.steps[1].output = 'C:/x.md' }, 'steps.1.output'],
  ['중간에서 벗어나는 산출물', (d) => { d.steps[1].output = 'a\\..\\..\\x.md' }, 'steps.1.output'],
  ['오타 난 키', (d) => { d.steps[0].timeoutSecs = 1 }, 'steps.0.timeoutSecs'],
  ['최상위의 모르는 키', (d) => { d.overlapp = 'skip' }, 'overlapp'],
  ['셸 문자열 명령', (d) => { d.steps[2].command = 'pnpm test && echo'; delete d.steps[2].run }, 'steps.2.command'],
])('%s 거부', (_n, edit, path) => expect(bad(edit)).toContain(path))

test('문제에는 한국어 설명이 있다', () => {
  const r = parseDefinition(weekly.replace('dataPolicy: external_ok', 'dataPolicy: nope'))
  expect(r).toEqual({ ok: false, problems: [{ path: 'dataPolicy', message: expect.stringMatching(/[가-힣]/) }] })
})

test('YAML 문법 오류는 던지지 않고 문제로 돌려준다', () => {
  const r = parseDefinition('id: [unclosed')
  expect(r.ok).toBe(false)
  expect(!r.ok && r.problems[0]?.path).toBe('')
})

describe('기본값', () => {
  test('script와 check의 제한 시간, 출력 크기, onFail.max', () => {
    const def = ok(login.replace('max: 3 } }', '} }'))
    const step = def.steps.find((s) => s.id === 'test')
    expect(step).toMatchObject({ timeoutSec: 600, maxOutputBytes: 10 * 1024 * 1024, onFail: { retryStep: 'build', max: 1 } })
  })

  test('triggers와 targets는 생략할 수 있다', () => {
    accepted((d) => { delete d.triggers; d.steps = d.steps.slice(0, 5); delete d.targets })
    expect(ok(login)).toMatchObject({ triggers: [], targets: {} })
  })

  test('산출물이 없는 check 단계는 id로 보여 줄 수 있다', () => {
    expect(ok(weekly).steps[4]).toMatchObject({ show: ['report.docx', 'verify'] })
  })
})

test('1단계에서 못 쓰는 기능은 활성화 문제로 알린다', () => {
  expect(activationProblems(ok(weekly)).map((p) => p.path)).toEqual(['triggers.0'])
  expect(activationProblems(ok(login)).map((p) => p.path))
    .toEqual(expect.arrayContaining(['workspace.kind', 'steps.5.action']))
})

test('collab 단계는 활성화 문제다', () => {
  const def = ok(YAML.stringify({
    id: 'a', name: 'a', project: 'p', type: 'document', lifetime: 'once', dataPolicy: 'external_ok',
    steps: [{ id: 'ask', kind: 'collab', goal: '요청' }],
  }))
  expect(activationProblems(def).map((p) => p.path)).toEqual(['steps.0.kind'])
})

test('트리거와 collab이 없는 문서 업무는 활성화할 수 있다', () => {
  const d = YAML.parse(weekly)
  d.triggers = []
  expect(activationProblems(ok(YAML.stringify(d)))).toEqual([])
})
