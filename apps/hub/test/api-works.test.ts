import {
  deleteImpactSchema, meSchema, projectsSchema, purgeResultSchema, savedSchema, snapshotSchema, validationSchema,
  versionSchema, versionsSchema, workDetailSchema, worksSchema,
} from '@hub/protocol'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { type Api, refused, setupApi, shaped } from './api-helpers.ts'

let api: Api
beforeEach(() => { api = setupApi() })
afterEach(() => api.close())

const yaml = (d: { id?: string; name?: string; project?: string; run?: string; triggers?: string } = {}) => `# 주석
id: ${d.id ?? 'w'}
name: ${d.name ?? '보고서'}
project: ${d.project ?? 'p'}
type: document
lifetime: recurring
dataPolicy: external_ok
triggers: ${d.triggers ?? '[]'}
steps:
  - { id: a, kind: script, run: ${d.run ?? 'a.py'} }
`
const files = { 'scripts/a.py': '1', 'instructions.md': '지침' }

async function create(d: Parameters<typeof yaml>[0] = {}) {
  shaped(savedSchema, await api.post('/api/works', { yaml: yaml(d), files }), 201)
}
async function activated(d: Parameters<typeof yaml>[0] = {}) {
  await create(d)
  expect((await api.post(`/api/works/${d.id ?? 'w'}/activate`)).statusCode).toBe(204)
}
const status = (id = 'w') => api.h.db.prepare('SELECT status FROM works WHERE id = ?').pluck().get(id)
const version = (id = 'w') => api.h.db.prepare('SELECT current_version FROM works WHERE id = ?').pluck().get(id)

describe('로그인 상태', () => {
  test('me는 로그인한 사용자다', async () => {
    expect(shaped(meSchema, await api.get('/api/me')).name).toBe('someone')
  })

  test('로그아웃하면 그 쿠키로는 들어갈 수 없고, 쿠키를 지우게 한다', async () => {
    const res = await api.post('/api/auth/logout')
    expect(res.statusCode).toBe(204)
    expect(res.headers['set-cookie']).toBe('__Host-hub=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0')
    refused(await api.get('/api/me'), 401)
    expect(api.kick).not.toHaveBeenCalled()
  })

  test('본문에 모르는 키가 있으면 로그아웃하지 않는다', async () => {
    refused(await api.post('/api/auth/logout', { all: true }), 400)
    expect((await api.get('/api/me')).statusCode).toBe(200)
  })
})

describe('프로젝트', () => {
  test('등록하고 목록으로 본다', async () => {
    expect((await api.post('/api/projects', { id: 'q', name: '새 것' })).statusCode).toBe(201)
    expect(shaped(projectsSchema, await api.get('/api/projects')).projects).toEqual([
      { id: 'p', name: '프로젝트' }, { id: 'q', name: '새 것' },
    ])
  })

  test.each<[string, unknown, number]>([
    ['이미 있는 id', { id: 'p', name: '다른' }, 409],
    ['쓸 수 없는 id', { id: '../x', name: 'n' }, 400],
    ['빈 이름', { id: 'q', name: '' }, 400],
    ['모르는 키', { id: 'q', name: 'n', folders: [] }, 400],
  ])('거절: %s', async (_name, body, code) => {
    refused(await api.post('/api/projects', body), code)
  })
})

describe('업무 만들기와 읽기', () => {
  test('만들고 목록과 정의, 파일을 읽는다', async () => {
    await create()
    const [work] = shaped(worksSchema, await api.get('/api/works')).works
    expect(work).toMatchObject({ id: 'w', projectId: 'p', name: '보고서', status: 'draft', version: 1, priority: 0 })
    const detail = shaped(workDetailSchema, await api.get('/api/works/w'))
    expect(detail).toEqual({ work, yaml: yaml(), files })
  })

  test('같은 id를 다시 만들면 409다', async () => {
    await create()
    refused(await api.post('/api/works', { yaml: yaml(), files }), 409, '이미 쓴')
  })

  test('등록되지 않은 프로젝트의 업무는 만들 수도 고칠 수도 없다', async () => {
    const body = refused(await api.post('/api/works', { yaml: yaml({ project: 'none' }), files }), 400)
    expect(body.problems).toEqual([expect.objectContaining({ path: 'project' })])
    expect((await api.get('/api/works/w')).statusCode).toBe(404)
    await create()
    refused(await api.put('/api/works/w/definition', { baseVersion: 1, yaml: yaml({ project: 'none' }), files }), 400)
    expect(version()).toBe(1)
  })

  test('틀린 정의, 긴 id, 모르는 키는 400이다', async () => {
    refused(await api.post('/api/works', { yaml: 'id: [', files }), 400)
    refused(await api.post('/api/works', { yaml: yaml({ id: 'a'.repeat(101) }), files }), 400)
    refused(await api.post('/api/works', { yaml: yaml(), files, status: 'active' }), 400)
    expect(api.kick).not.toHaveBeenCalled()
  })

  test('없는 업무와 버전은 404다', async () => {
    refused(await api.get('/api/works/none'), 404)
    refused(await api.get('/api/works/none/versions'), 404)
    await create()
    for (const v of ['2', '0', 'x', '1.0']) refused(await api.get(`/api/works/w/versions/${v}`), 404)
  })
})

describe('정의 고치기', () => {
  test('두 화면이 같은 baseVersion으로 저장하면 나중 것은 409이고 저장되지 않는다', async () => {
    await create()
    const first = await api.put('/api/works/w/definition', { baseVersion: 1, yaml: yaml({ name: '첫째' }), files })
    expect(first.json()).toEqual({ workId: 'w', version: 2 })
    refused(await api.put('/api/works/w/definition', { baseVersion: 1, yaml: yaml({ name: '둘째' }), files }), 409, '먼저 저장')
    expect(shaped(workDetailSchema, await api.get('/api/works/w')).work.name).toBe('첫째')
  })

  test('버전 목록과 내용, 되돌리기', async () => {
    await create()
    await api.put('/api/works/w/definition', { baseVersion: 1, yaml: yaml({ name: '둘' }), files })
    expect(shaped(versionsSchema, await api.get('/api/works/w/versions')).versions).toEqual([
      { version: 2, current: true }, { version: 1, current: false },
    ])
    expect(shaped(versionSchema, await api.get('/api/works/w/versions/1'))).toEqual({ version: 1, yaml: yaml(), files })
    refused(await api.post('/api/works/w/versions/1/revert', { baseVersion: 1 }), 409)
    refused(await api.post('/api/works/w/versions/9/revert', { baseVersion: 2 }), 404)
    expect((await api.post('/api/works/w/versions/1/revert', { baseVersion: 2 })).json()).toEqual({ workId: 'w', version: 3 })
    expect(shaped(workDetailSchema, await api.get('/api/works/w')).work.name).toBe('보고서')
  })

  test('validate는 저장하지 않고 검사하며 없는 id도 받는다', async () => {
    const check = async (id: string, body: object) => shaped(validationSchema, await api.post(`/api/works/${id}/validate`, body))
    expect(await check('new', { yaml: yaml({ id: 'new' }), files })).toEqual({ problems: [], activation: [] })
    expect((await check('new', { yaml: yaml({ id: 'new' }), files: {} })).activation).toEqual([expect.objectContaining({ path: 'steps.0.run' })])
    expect((await check('new', { yaml: 'id: [', files })).problems.length).toBeGreaterThan(0)
    expect((await check('new', { yaml: yaml({ id: 'other', project: 'none' }), files })).problems.map((p) => p.path)).toEqual(['id', 'project'])
    refused(await api.post('/api/works/new/validate', { yaml: 'x' , baseVersion: 1 }), 400)
    expect((await api.get('/api/works/new')).statusCode).toBe(404)
    expect(api.kick).not.toHaveBeenCalled()
  })

  test('우선순위만 고친다', async () => {
    await create()
    expect((await api.patch('/api/works/w', { priority: 5 })).statusCode).toBe(204)
    expect(shaped(worksSchema, await api.get('/api/works')).works[0]!.priority).toBe(5)
    for (const body of [{ name: 'x' }, { priority: 1.5 }, {}]) refused(await api.patch('/api/works/w', body), 400)
    refused(await api.patch('/api/works/none', { priority: 1 }), 404)
  })

  test('복제하면 새 초안이고 주석이 남는다', async () => {
    await activated()
    expect((await api.post('/api/works/w/duplicate', { id: 'copy', name: '사본: 2' })).statusCode).toBe(201)
    const copy = shaped(workDetailSchema, await api.get('/api/works/copy'))
    expect(copy.work).toMatchObject({ id: 'copy', name: '사본: 2', status: 'draft', version: 1 })
    expect(copy.yaml).toContain('# 주석')
    expect(copy.files).toEqual(files)
    refused(await api.post('/api/works/w/duplicate', { id: 'copy', name: 'x' }), 409)
    refused(await api.post('/api/works/w/duplicate', { id: 'Bad Id', name: 'x' }), 400)
    refused(await api.post('/api/works/none/duplicate', { id: 'c2', name: 'x' }), 404)
  })
})

describe('상태 바꾸기', () => {
  const act = (name: string, id = 'w') => api.post(`/api/works/${id}/${name}`)

  test('activate, pause, resume, archive, restore', async () => {
    await create()
    for (const [name, to] of [['activate', 'active'], ['pause', 'paused'], ['resume', 'active'], ['archive', 'archived'], ['restore', 'active']] as const) {
      expect([name, (await act(name)).statusCode]).toEqual([name, 204])
      expect(status()).toBe(to)
    }
  })

  test.each(['pause', 'resume', 'archive', 'restore'])('초안에는 %s를 할 수 없다', async (name) => {
    await create()
    refused(await act(name), 409)
    expect(status()).toBe('draft')
  })

  test('실행할 수 없는 정의는 activate가 문제 목록과 함께 400이다', async () => {
    await create({ run: 'none.py' })
    expect(refused(await act('activate'), 400).problems).toEqual([expect.objectContaining({ path: 'steps.0.run' })])
    refused(await act('activate', 'none'), 404)
  })

  test('휴지통에서 복원한 초안은 draft이고, 정의가 틀리면 activate가 400이다', async () => {
    await create({ run: 'none.py' })
    expect((await api.del('/api/works/w')).statusCode).toBe(204)
    expect(status()).toBe('trashed')
    expect((await act('restore')).statusCode).toBe(204)
    expect(status()).toBe('draft')
    expect(refused(await act('activate'), 400).problems!.length).toBeGreaterThan(0)
    expect(status()).toBe('draft')
  })

  test('상태를 바꾸는 요청 뒤에만 kick을 부른다', async () => {
    const calls: [() => Promise<{ statusCode: number }>, boolean][] = [
      [() => api.post('/api/works', { yaml: yaml(), files }), true],
      [() => api.post('/api/works', { yaml: yaml(), files }), false],
      [() => api.put('/api/works/w/definition', { baseVersion: 1, yaml: yaml(), files }), true],
      [() => api.put('/api/works/w/definition', { baseVersion: 1, yaml: yaml(), files }), false],
      [() => api.patch('/api/works/w', { priority: 1 }), true],
      [() => api.patch('/api/works/w', {}), false],
      [() => act('activate'), true],
      [() => act('activate'), false],
      [() => act('pause'), true],
      [() => act('resume'), true],
      [() => act('resume'), false],
      [() => api.del('/api/works/w'), false],
      [() => act('archive'), true],
      [() => act('restore'), true],
      [() => act('archive'), true],
      [() => api.del('/api/works/w'), true],
      [() => act('restore'), true],
      [() => api.post('/api/works/w/versions/1/revert', { baseVersion: 2 }), false],
      [() => api.del('/api/works/w'), true],
      [() => api.del('/api/works/w?permanent=true'), true],
      [() => api.del('/api/works/w?permanent=true'), false],
    ]
    for (const [i, [call, kicks]] of calls.entries()) {
      api.kick.mockClear()
      const res = await call()
      expect([i, res.statusCode < 300, api.kick.mock.calls.length]).toEqual([i, kicks, Number(kicks)])
    }
  })
})

describe('삭제', () => {
  const trigger = '[{ kind: work_done, work: w }]'

  test('delete-impact는 진행 중인 실행, 남을 저장 기록, 기다리는 업무를 알린다', async () => {
    await activated()
    await api.run('w', 'k1')
    await create({ id: 'next', name: '다음', triggers: trigger })
    api.h.db.prepare("INSERT INTO effects (key, run_id, action, target, state) SELECT 'e', id, 'file.publish', 't', 'done' FROM runs").run()
    expect(shaped(deleteImpactSchema, await api.get('/api/works/w/delete-impact'))).toEqual({
      openRuns: 1, records: 1, waiting: [{ id: 'next', name: '다음' }],
    })
    refused(await api.get('/api/works/none/delete-impact'), 404)
  })

  test('연결된 업무가 있으면 삭제가 409다', async () => {
    await create()
    await create({ id: 'next', triggers: trigger })
    refused(await api.del('/api/works/w'), 409, 'next')
    expect(status()).toBe('draft')
    expect((await api.del('/api/works/next')).statusCode).toBe(204)
    expect((await api.del('/api/works/w')).statusCode).toBe(204)
  })

  test('휴지통에 없는 업무의 영구 삭제는 409다', async () => {
    await create()
    refused(await api.del('/api/works/w?permanent=true'), 409, '휴지통')
    for (const query of ['permanent=1', 'permanent=true&permanent=true', 'force=true']) refused(await api.del(`/api/works/w?${query}`), 400)
    expect(status()).toBe('draft')
    refused(await api.del('/api/works/none'), 404)
  })

  test('영구 삭제하면 지우지 못한 것을 돌려주고, 그 뒤로는 404다', async () => {
    await create()
    await api.del('/api/works/w?permanent=false')
    expect(shaped(purgeResultSchema, await api.del('/api/works/w?permanent=true'))).toEqual({ remaining: [] })
    refused(await api.del('/api/works/w?permanent=true'), 404)
    refused(await api.del('/api/works/w'), 404)
  })
})

describe('snapshot', () => {
  test('프로젝트, 업무, 끝나지 않은 실행과 마지막 실행, 마지막 seq를 한 번에 준다', async () => {
    await activated()
    const old = await api.run('w', 'k1')
    await api.post(`/api/runs/${old}/cancel`)
    const last = await api.run('w', 'k2')
    await api.post(`/api/runs/${last}/cancel`)
    await activated({ id: 'two' })
    const open = await api.run('two', 'k3')
    await create({ id: 'trashed' })
    await api.del('/api/works/trashed')
    await create({ id: 'gone' })
    await api.del('/api/works/gone')
    await api.del('/api/works/gone?permanent=true')

    const snapshot = shaped(snapshotSchema, await api.get('/api/snapshot'))
    expect(snapshot.projects).toEqual([{ id: 'p', name: '프로젝트' }])
    expect(snapshot.works.map((w) => [w.id, w.status])).toEqual([['trashed', 'trashed'], ['two', 'active'], ['w', 'active']])
    expect(snapshot.runs.map((r) => r.id).sort()).toEqual([last, open].sort())
    expect(snapshot.approvals).toEqual([])
    expect(snapshot.more).toBe(false)
    expect(snapshot.seq).toBe(api.h.db.prepare('SELECT MAX(seq) FROM events').pluck().get())
  })

  test('대기 중인 실행이 아주 많으면 500개까지만 주고 더 있다고 알린다', async () => {
    await activated()
    const insert = api.h.db.prepare(
      "INSERT INTO runs (id, work_id, version, trigger_kind, status, created_at) VALUES (?, 'w', 1, 'manual', 'queued', ?)",
    )
    for (let i = 0; i < 501; i++) insert.run(`r${i}`, i)
    const snapshot = shaped(snapshotSchema, await api.get('/api/snapshot'))
    expect([snapshot.runs.length, snapshot.more]).toEqual([500, true])
    expect(snapshot.runs[0]!.id).toBe('r500')
  })
})
