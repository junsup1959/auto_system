import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RunDetail } from '@hub/protocol'
import { expect, test, vi } from 'vitest'
import type { ChannelMessage } from '../../bridge/test/fake-claude.ts'
import { until } from './processes.ts'
import { call, makeUser, signIn, web } from './server-client.ts'
import { inPlace, type Place, type Session } from './session-place.ts'

// 실제 Hub, Runner, bridge를 띄우고 Claude만 가짜다. lease도 운영 값(15초)이다.
vi.setConfig({ testTimeout: 90_000 })

const STEPS = ['collect', 'draft', 'verify', 'confirm', 'publish']

/** Runner와 Hub를 띄우고 로그인한다. */
async function boot(place: Place) {
  const code = await makeUser(place.root)
  const [, hub] = await Promise.all([place.startRunner(), place.startHub()])
  const cookie = await signIn(place.port, code())
  place.secrets.add(cookie.split('=')[1]!)
  const api = async (method: string, path: string, status: number, body?: unknown) => {
    const res = await call(place.port, method, `/api${path}`, { ...web, cookie, 'idempotency-key': path }, body)
    expect([res.status, res.status === status ? '' : res.body]).toEqual([status, ''])
    return res.body
  }
  await api('POST', '/projects', 201, { id: 'p', name: 'p' })
  return { hub, api }
}

/** 업무를 만들고 켜서 실행한다. */
async function startWork(place: Place, api: Awaited<ReturnType<typeof boot>>['api'], id = 'weekly') {
  const reports = join(place.tmp, `보고서 ${id}`)
  mkdirSync(reports)
  const yaml = `id: ${id}
name: 주간 보고서
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
steps:
  - { id: collect, kind: script, run: collect.mjs, output: total.txt }
  - { id: draft, kind: agent, needs: [collect], goal: 보고서를 쓴다, output: report.md }
  - { id: verify, kind: check, needs: [draft], run: verify.mjs }
  - { id: confirm, kind: approval, needs: [verify], show: [report.md, verify] }
  - { id: publish, kind: action, needs: [confirm], action: file.publish, artifact: report.md, target: reports }
targets:
  reports: { kind: folder, path: ${JSON.stringify(reports)} }
`
  const files = {
    'scripts/collect.mjs': `import { writeFileSync } from 'node:fs'\nwriteFileSync(process.env.HUB_OUT + '/total.txt', '42')\n`,
    'scripts/verify.mjs': `import { readFileSync } from 'node:fs'\nif (readFileSync(process.env.HUB_OUT + '/report.md', 'utf8') !== '합계: 42') process.exit(1)\n`,
  }
  await api('POST', '/works', 201, { yaml, files })
  await api('POST', `/works/${id}/activate`, 204)
  const { runId } = await api('POST', `/works/${id}/runs`, 201, {})
  const detail = (): Promise<RunDetail> => api('GET', `/runs/${runId}`, 200)

  return {
    detail,
    /** 앞 단계의 결과를 읽어 산출물을 쓰고, 보고할 내용을 돌려준다. */
    write({ content, meta }: ChannelMessage) {
      const out = join(place.runDir(id, runId), 'out')
      expect(meta.run_id).toBe(runId)
      expect(content).toContain(join(out, 'report.md'))
      expect(content).toContain(join(out, 'total.txt'))
      writeFileSync(join(out, 'report.md'), `합계: ${readFileSync(join(out, 'total.txt'), 'utf8')}`)
      return { run_id: runId, step_id: meta.step_id!, outputs: ['report.md'], summary: '다 썼습니다' }
    },
    /** 승인하고 끝까지 본다. 파일은 하나이고 단계는 한 번씩만 돌았다. */
    async finish(): Promise<void> {
      const approval = await until('승인 요청', async () => (await detail()).approvals[0])
      expect(readdirSync(reports)).toEqual([])
      await api('POST', `/approvals/${approval.id}/decision`, 200, { verdict: 'approve', artifactHash: approval.artifactHash })
      const { run, steps, events } = await until('실행 종료', async () => {
        const now = await detail()
        return now.run.endedAt !== null && now
      })
      expect([run.status, steps.map((s) => [s.key, s.status, s.attempt])]).toEqual(['succeeded', STEPS.map((key) => [key, 'succeeded', 1])])
      expect(events.filter((e) => e.type === 'effects.planned')).toHaveLength(1)
      expect(readdirSync(reports)).toEqual(['report.md'])
      expect(readFileSync(join(reports, 'report.md'), 'utf8')).toBe('합계: 42')
    },
  }
}

/** 세션이 받은, 일을 시키는 메시지. 새로 열린 세션으로 잘못 보면 continue가 온다. */
const instructed = (session: Session) => session.kinds().filter((kind) => kind !== 'probe')
const instructions = ({ messages }: RunDetail) => messages.map((m) => [m.kind, m.state])

test.concurrent('세션이 지시를 받아 쓰고, 검사와 승인을 거쳐 파일이 저장된다', inPlace(async (place) => {
  const work = await startWork(place, (await boot(place)).api)
  const session = await place.openSession('weekly', 'w1')
  const report = work.write(await session.take('instruction'))
  expect(await session.claude.call('complete_step', report)).toMatchObject({ ok: true })
  await work.finish()
  expect(session.kinds()).toEqual(['probe', 'instruction'])
  expect(instructions(await work.detail())).toEqual([['instruction', 'done']])
}))

test.concurrent('지시를 받은 뒤 Hub를 강제 종료하고 다시 띄워도 같은 세션이 지시를 다시 받지 않고 한 번만 끝낸다', inPlace(async (place) => {
  const { api, hub } = await boot(place)
  // Hub를 한 번만 다시 띄워 두 경우를 함께 본다. waiting은 꺼진 동안 보고했고, quiet는 다시 연결한 뒤에 보고한다.
  const begin = async (id: string) => {
    const work = await startWork(place, api, id)
    const session = await place.openSession(id, `window-${id}`)
    const instruction = await session.take('instruction')
    return { work, session, instruction, report: work.write(instruction) }
  }
  const [waiting, quiet] = await Promise.all([begin('waiting'), begin('quiet')])
  await hub.crash()
  // Hub가 없는 동안 부른 보고는 bridge가 붙잡아 뒀다가 다시 연결한 뒤에 보낸다.
  const reported = waiting.session.claude.call('complete_step', waiting.report)
  await place.startHub()
  await until('quiet의 세션이 다시 연결됨', async () => (await api('GET', '/works/quiet', 200)).work.session.state === 'connected')
  expect(await reported).toMatchObject({ ok: true })
  // 검사, 승인, 저장을 거치는 동안 Hub의 tick이 여러 번 돈다. 그때마다 quiet의 실행도 본다.
  await waiting.work.finish()

  // 이 답은 그 전에 보낸 메시지 뒤에 온다. 이미 받은 지시라 상태는 바뀌지 않는다.
  expect(await quiet.session.claude.call('ack', { message_id: quiet.instruction.meta.message_id })).toMatchObject({ ok: true })
  const { run, steps, messages, events } = await quiet.work.detail()
  expect([run.status, steps.find(({ key }) => key === 'draft')!.status]).toEqual(['running', 'running'])
  expect(messages.map((m) => [m.kind, m.state])).toEqual([['instruction', 'acked']])
  expect(events.filter(({ type, payload }) => type === 'message.status' && (payload as { to: string }).to === 'sent')).toHaveLength(1)
  expect(instructed(quiet.session)).toEqual(['instruction'])
  expect(await quiet.session.claude.call('complete_step', quiet.report)).toMatchObject({ ok: true })
  await quiet.work.finish()

  for (const { session, work } of [waiting, quiet]) {
    expect(instructed(session)).toEqual(['instruction'])
    expect(instructions(await work.detail())).toEqual([['instruction', 'done']])
  }
}))

test.concurrent('지시를 받은 세션을 닫고 새로 열면 이어서 진행으로 끝난다', inPlace(async (place) => {
  const work = await startWork(place, (await boot(place)).api)
  const first = await place.openSession('weekly', 'w1')
  await first.take('instruction')
  await first.claude.close()
  await until('세션을 기다림', async () => (await work.detail()).run.status === 'waiting_session')

  const second = await place.openSession('weekly', 'w2')
  const report = work.write(await second.take('continue'))
  expect(await second.claude.call('complete_step', report)).toMatchObject({ ok: true })
  await work.finish()
  expect(second.kinds()).toEqual(['probe', 'continue'])
}))
