import { writeFileSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { decisionResultSchema, runDetailSchema, snapshotSchema, startedSchema } from '@hub/protocol'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { type Api, headers, refused, setupApi, shaped } from './api-helpers.ts'

/** 산출물을 보내려고 연 파일들 */
const opened = vi.hoisted(() => [] as FileHandle[])
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args)
      opened.push(handle)
      return handle
    },
  }
})

let api: Api
beforeEach(() => {
  api = setupApi()
  opened.length = 0
})
afterEach(() => api.close())

const OUTPUT = "주간 보고 (1)'.md"
const CONTENT = '비밀 결과 내용'

/** script -> approval -> publish */
const yaml = (id = 'w', output = OUTPUT) => `id: ${id}
name: 보고
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
steps:
  - { id: collect, kind: script, run: a.py, output: "${output}" }
  - { id: confirm, kind: approval, needs: [collect], show: ["${output}"] }
  - { id: publish, kind: action, needs: [confirm], action: file.publish, artifact: "${output}", target: reports }
targets:
  reports: { kind: folder, path: "${join(api.h.tmp, 'reports').replaceAll('\\', '/')}" }
`
const plain = (id: string) => `id: ${id}
name: 단순
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
steps:
  - { id: a, kind: script, run: a.py }
`
const agent = `id: ag
name: 세션
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
steps:
  - { id: a, kind: agent, goal: 비밀 목표 }
`

/** 승인을 기다리는 실행을 만든다. */
async function waiting(content = CONTENT, output = OUTPUT, id = 'w') {
  api.h.register(yaml(id, output))
  const runId = await api.run(id, `key-${id}`)
  await api.h.tick()
  api.h.runner.finish(0, { [output]: content })
  await api.h.tick()
  const detail = shaped(runDetailSchema, await api.get(`/api/runs/${runId}`))
  return { runId, detail, approval: detail.approvals[0]!, artifact: detail.artifacts[0]! }
}
const runs = () => api.h.db.prepare('SELECT COUNT(*) FROM runs').pluck().get()

describe('실행 시작', () => {
  const start = (body: unknown, key?: string, id = 'w') =>
    api.post(`/api/works/${id}/runs`, body, key === undefined ? {} : { 'idempotency-key': key })

  test('같은 Idempotency-Key로 두 번 보내면 실행은 하나이고 응답이 같다', async () => {
    api.h.register(plain('w'))
    const first = await start({ request: '요청' }, 'k')
    const again = await start({ request: '요청' }, 'k')
    shaped(startedSchema, first, 201)
    expect([again.statusCode, again.body]).toEqual([201, first.body])
    expect(runs()).toBe(1)
    refused(await start({ request: '다른' }, 'k'), 409)
  })

  test('키가 없거나 길거나 본문이 틀리면 400이고 실행하지 않는다', async () => {
    api.h.register(plain('w'))
    expect(refused(await start({}), 400).problems).toEqual([expect.objectContaining({ path: 'Idempotency-Key' })])
    refused(await start({}, ''), 400)
    refused(await start({}, 'k'.repeat(101)), 400)
    refused(await start({ request: 'x'.repeat(10_001) }, 'k'), 400)
    refused(await start({ by: 'me' }, 'k'), 400)
    expect(runs()).toBe(0)
    expect(api.kick).not.toHaveBeenCalled()
  })

  test('없는 업무는 404, 초안은 409이고, 저장한 정의를 읽을 수 없으면 409다', async () => {
    refused(await start({}, 'k', 'none'), 404)
    api.h.works.create(plain('w'), { 'scripts/a.py': '1' })
    refused(await start({}, 'k'), 409)
    api.h.works.activate('w')
    api.h.db.prepare("UPDATE work_versions SET definition = 'id: ['").run()
    expect(refused(await start({}, 'k'), 409, 'YAML').problems!.length).toBeGreaterThan(0)
    expect(api.kick).not.toHaveBeenCalled()
  })
})

describe('실행 상세와 승인', () => {
  test('단계, 작업, 산출물, 승인, 이벤트를 주고 서버의 경로는 주지 않는다', async () => {
    const { runId, detail, approval, artifact } = await waiting()
    expect(detail.run).toMatchObject({ id: runId, workId: 'w', status: 'waiting_approval', request: null })
    expect(detail.steps.map((s) => [s.key, s.status])).toEqual([['collect', 'succeeded'], ['confirm', 'waiting'], ['publish', 'pending']])
    expect(detail.jobs).toEqual([expect.objectContaining({ id: detail.steps[0]!.id, state: 'exited', exitCode: 0 })])
    expect(artifact).toMatchObject({ name: OUTPUT, stepId: detail.steps[0]!.id, version: 1 })
    expect(approval).toMatchObject({ state: 'pending', shown: [{ name: OUTPUT, sha256: artifact.sha256 }] })
    expect(detail.moreEvents).toBe(false)
    expect(detail.events.map((e) => e.type)).toContain('approvals.created')
    expect(JSON.stringify(detail.approvals)).not.toContain('hub.db')
    expect(JSON.stringify([detail.artifacts, detail.approvals, detail.jobs])).not.toContain('artifacts')
    expect(shaped(snapshotSchema, await api.get('/api/snapshot')).approvals).toEqual([
      expect.objectContaining({ id: approval.id, runId, artifactHash: approval.artifactHash }),
    ])
    refused(await api.get('/api/runs/none'), 404)
  })

  test('이벤트는 마지막 200개만 주고 더 있다고 알린다', async () => {
    api.h.register(plain('w'))
    const runId = await api.run('w', 'k')
    const insert = api.h.db.prepare("INSERT INTO events (type, work_id, run_id, payload, created_at) VALUES ('t', 'w', ?, ?, 0)")
    for (let i = 0; i < 250; i++) insert.run(runId, JSON.stringify({ i }))
    const detail = shaped(runDetailSchema, await api.get(`/api/runs/${runId}`))
    expect([detail.events.length, detail.moreEvents]).toEqual([200, true])
    expect([detail.events[0]!.payload, detail.events.at(-1)!.payload]).toEqual([{ i: 50 }, { i: 249 }])
  })

  test('판정은 로그인한 사용자가 web으로 한 것이고, 두 번째는 applied: false다', async () => {
    const { approval } = await waiting()
    const decide = () => api.post(`/api/approvals/${approval.id}/decision`, { verdict: 'approve', artifactHash: approval.artifactHash })
    api.kick.mockClear()
    expect(shaped(decisionResultSchema, await decide())).toEqual({ applied: true, state: 'approved' })
    expect(api.kick).toHaveBeenCalledTimes(1)
    expect(shaped(decisionResultSchema, await decide())).toEqual({ applied: false, state: 'approved' })
    expect(api.kick).toHaveBeenCalledTimes(1)
    expect(api.h.db.prepare('SELECT decided_by, decided_via FROM approvals').get()).toEqual({ decided_by: 'someone', decided_via: 'web' })
  })

  test('해시가 다르면 반영하지 않고 새로 보여 준다', async () => {
    const { approval } = await waiting()
    const res = await api.post(`/api/approvals/${approval.id}/decision`, { verdict: 'approve', artifactHash: 'x' })
    expect(shaped(decisionResultSchema, res)).toEqual({ applied: false, state: 'invalidated' })
  })

  test.each<[string, Record<string, unknown>, number]>([
    ['by를 넣음', { verdict: 'approve', by: 'other' }, 400],
    ['via를 넣음', { verdict: 'approve', via: 'web' }, 400],
    ['해시가 없음', { verdict: 'approve', artifactHash: undefined }, 400],
    ['모르는 판정', { verdict: 'ok' }, 400],
    ['사유 없는 반려', { verdict: 'reject' }, 409],
  ])('거절: %s', async (_name, body, code) => {
    const { approval } = await waiting()
    api.kick.mockClear()
    refused(await api.post(`/api/approvals/${approval.id}/decision`, { artifactHash: approval.artifactHash, ...body }), code)
    expect(api.h.db.prepare('SELECT state FROM approvals').pluck().get()).toBe('pending')
    expect(api.kick).not.toHaveBeenCalled()
  })

  test('저장해 둔 정의를 읽을 수 없으면 입력 오류가 아니라 409와 이유다', async () => {
    const { approval } = await waiting()
    api.h.db.prepare("UPDATE work_versions SET definition = 'id: ['").run()
    const body = refused(
      await api.post(`/api/approvals/${approval.id}/decision`, { verdict: 'approve', artifactHash: approval.artifactHash }), 409, 'YAML',
    )
    expect(body.problems!.length).toBeGreaterThan(0)
    refused(await api.post('/api/approvals/none/decision', { verdict: 'approve', artifactHash: 'x' }), 404)
  })
})

describe('취소, 이어 가기, 확정, 재전송', () => {
  test('취소', async () => {
    api.h.register(plain('w'))
    const runId = await api.run('w', 'k')
    api.kick.mockClear()
    expect((await api.post(`/api/runs/${runId}/cancel`)).statusCode).toBe(204)
    expect(api.h.run(runId)).toBe('cancelled')
    expect(api.kick).toHaveBeenCalledTimes(1)
    refused(await api.post(`/api/runs/${runId}/cancel`), 409)
    refused(await api.post(`/api/runs/none/cancel`), 404)
    refused(await api.post(`/api/runs/${runId}/cancel`, { reason: 'x' }), 400)
    expect(api.kick).toHaveBeenCalledTimes(1)
  })

  async function unknownJob() {
    api.h.register(plain('w'))
    const runId = await api.run('w', 'k')
    api.h.follow(runId)
    await api.h.tick()
    const stepId = api.h.stepRow('a').id
    api.h.runner.forget(stepId)
    await api.h.tick()
    expect(api.h.run(runId)).toBe('needs_check')
    api.kick.mockClear()
    return { runId, stepId }
  }

  test('resume', async () => {
    const { runId } = await unknownJob()
    expect((await api.post(`/api/runs/${runId}/resume`)).statusCode).toBe(204)
    expect(api.h.run(runId)).toBe('running')
    expect(api.kick).toHaveBeenCalledTimes(1)
    refused(await api.post(`/api/runs/${runId}/resume`), 409)
    refused(await api.post('/api/runs/none/resume'), 404)
  })

  test('한도에 걸린 실행도 resume으로 이어 간다', async () => {
    api.h.register(agent)
    const runId = await api.run('ag', 'k')
    await api.h.tick()
    api.h.engine.turnFailed('ag', 'rate_limit')
    expect(api.h.run(runId)).toBe('waiting_limit')
    expect((await api.post(`/api/runs/${runId}/resume`)).statusCode).toBe(204)
    await api.h.tick()
    expect([api.h.run(runId), api.h.transport.sent.map((s) => s.msg.kind)]).toEqual(['running', ['instruction', 'continue']])
  })

  test('resolve는 Runner가 답한 거절 이유를 그대로 보여 준다', async () => {
    const { stepId } = await unknownJob()
    api.h.runner.recall(stepId)
    const resolve = (body: unknown, id = stepId) => api.post(`/api/steps/${id}/resolve`, body)
    refused(await resolve({ outcome: 'succeeded' }), 409, '스크립트가 아직 실행 중입니다')
    refused(await resolve({ outcome: 'ok' }), 400)
    refused(await resolve({ outcome: 'failed' }, 'none'), 404)
    expect(api.kick).not.toHaveBeenCalled()
    expect((await resolve({ outcome: 'failed' })).statusCode).toBe(204)
    expect(api.kick).toHaveBeenCalledTimes(1)
  })

  test('미확인 지시를 다시 보낸다', async () => {
    api.h.register(agent)
    const runId = await api.run('ag', 'k')
    await api.h.tick()
    const id = api.h.db.prepare('SELECT id FROM messages').pluck().get() as string
    api.kick.mockClear()
    refused(await api.post(`/api/messages/${id}/resend`), 409)
    api.h.clock.advance(121_000)
    await api.h.tick()
    const detail = shaped(runDetailSchema, await api.get(`/api/runs/${runId}`))
    expect(detail.messages).toEqual([expect.objectContaining({ id, state: 'unconfirmed' })])
    expect(JSON.stringify(detail.messages)).not.toContain('비밀 목표')
    expect((await api.post(`/api/messages/${id}/resend`)).statusCode).toBe(204)
    expect(api.kick).toHaveBeenCalledTimes(1)
    refused(await api.post('/api/messages/none/resend'), 404)
  })
})

describe('산출물 내려받기', () => {
  const allClosed = () => vi.waitFor(() => expect(opened.map((h) => h.fd)).toEqual(opened.map(() => -1)))

  test('attachment와 sandbox로 나가고 한글 파일 이름이 맞다', async () => {
    const { artifact } = await waiting()
    const res = await api.get(`/api/artifacts/${artifact.id}`)
    expect([res.statusCode, res.body]).toEqual([200, CONTENT])
    expect(res.headers).toMatchObject({
      'content-type': 'application/octet-stream',
      'content-length': String(Buffer.byteLength(CONTENT)),
      'content-security-policy': 'sandbox',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    })
    const disposition = res.headers['content-disposition'] as string
    expect(disposition).toMatch(/^attachment; filename="[\w.-]+"; filename\*=UTF-8''[A-Za-z0-9%!.~_-]+$/)
    expect(decodeURIComponent(disposition.split("''")[1]!)).toBe(OUTPUT)
    expect(opened).toHaveLength(1)
    await allClosed()
  })

  test('하위 폴더의 산출물은 파일 이름만 쓰고, 정의를 읽을 수 없으면 단계 이름을 쓴다', async () => {
    const { artifact } = await waiting(CONTENT, '폴더/a.txt')
    const disposition = async () => (await api.get(`/api/artifacts/${artifact.id}`)).headers['content-disposition']
    expect(await disposition()).toBe(`attachment; filename="a.txt"; filename*=UTF-8''a.txt`)
    api.h.db.prepare("UPDATE work_versions SET definition = 'id: ['").run()
    expect(await disposition()).toBe(`attachment; filename="collect"; filename*=UTF-8''collect`)
  })

  test('사본이 바뀌었거나 없으면 409이고 내용이 나가지 않는다', async () => {
    const { artifact } = await waiting()
    writeFileSync(api.h.artifacts.pathOf(artifact.sha256), '바뀐 비밀')
    const changed = await api.get(`/api/artifacts/${artifact.id}`)
    refused(changed, 409, '바뀌었')
    expect(changed.body).not.toContain('비밀')
    await allClosed()
    rmSync(api.h.artifacts.pathOf(artifact.sha256))
    refused(await api.get(`/api/artifacts/${artifact.id}`), 409, '읽을 수 없')
    refused(await api.get('/api/artifacts/none'), 404)
  })

  test('받는 쪽이 중간에 끊어도 파일을 닫는다', async () => {
    const { artifact } = await waiting('x'.repeat(8 * 1024 * 1024))
    await api.app.listen({ host: '127.0.0.1', port: 0 })
    const { port } = api.app.server.address() as { port: number }
    await new Promise<void>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => {
        const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`)
        socket.write([`GET /api/artifacts/${artifact.id} HTTP/1.1`, ...lines, '', ''].join('\r\n'))
      })
      socket.once('data', () => {
        socket.destroy()
        resolve()
      })
      socket.on('error', reject)
    })
    expect(opened).toHaveLength(1)
    await allClosed()
  })
})

describe('영구 삭제한 업무', () => {
  test('정의, 요청, 결과는 어느 경로로도 나오지 않는다', async () => {
    const { runId, detail, approval, artifact } = await waiting()
    api.h.db.prepare("UPDATE runs SET request = '비밀 요청'").run()
    api.h.register(agent)
    const agentRun = await api.run('ag', 'k-ag')
    await api.h.tick()
    const messageId = api.h.db.prepare('SELECT id FROM messages').pluck().get() as string
    for (const [work, run] of [['w', runId], ['ag', agentRun]] as const) {
      await api.post(`/api/runs/${run}/cancel`)
      await api.post(`/api/works/${work}/archive`)
      expect((await api.del(`/api/works/${work}`)).statusCode).toBe(204)
      expect((await api.del(`/api/works/${work}?permanent=true`)).statusCode).toBe(200)
    }
    api.kick.mockClear()

    const stepId = detail.steps[0]!.id
    const byId = [
      () => api.get('/api/works/w'), () => api.get('/api/works/w/delete-impact'), () => api.get('/api/works/w/versions'),
      () => api.get('/api/works/w/versions/1'), () => api.get(`/api/runs/${runId}`), () => api.get(`/api/runs/${agentRun}`),
      () => api.get(`/api/artifacts/${artifact.id}`),
      () => api.put('/api/works/w/definition', { baseVersion: 1, yaml: plain('w'), files: {} }),
      () => api.post('/api/works/w/validate', { yaml: plain('w'), files: {} }),
      () => api.patch('/api/works/w', { priority: 1 }),
      () => api.post('/api/works/w/duplicate', { id: 'copy', name: 'x' }),
      () => api.post('/api/works/w/activate'), () => api.post('/api/works/w/pause'), () => api.post('/api/works/w/resume'),
      () => api.post('/api/works/w/archive'), () => api.post('/api/works/w/restore'),
      () => api.del('/api/works/w'), () => api.del('/api/works/w?permanent=true'),
      () => api.post('/api/works/w/versions/1/revert', { baseVersion: 1 }),
      () => api.post('/api/works/w/runs', {}, { 'idempotency-key': 'key-w' }),
      () => api.post(`/api/runs/${runId}/cancel`), () => api.post(`/api/runs/${runId}/resume`),
      () => api.post(`/api/steps/${stepId}/resolve`, { outcome: 'failed' }),
      () => api.post(`/api/approvals/${approval.id}/decision`, { verdict: 'approve', artifactHash: approval.artifactHash }),
      () => api.post(`/api/messages/${messageId}/resend`),
    ]
    for (const [i, call] of byId.entries()) expect([i, (await call()).statusCode]).toEqual([i, 404])

    for (const url of ['/api/me', '/api/snapshot', '/api/projects', '/api/works']) {
      const res = await api.get(url)
      expect(res.statusCode).toBe(200)
      for (const secret of ['비밀', OUTPUT, runId, artifact.id, approval.id]) expect(res.body).not.toContain(secret)
    }
    expect(api.kick).not.toHaveBeenCalled()
  })
})
