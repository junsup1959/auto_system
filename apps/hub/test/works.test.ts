import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { ArtifactStore } from '../src/artifacts/store.ts'
import { eventsAfter } from '../src/db/events.ts'
import { acquireLease, type Ctx, LeaseLostError, writeTx } from '../src/db/lease.ts'
import type { Db } from '../src/db/open.ts'
import { Refused } from '../src/errors.ts'
import { InvalidDefinition, VersionConflict, type WorkFiles, type Works } from '../src/works/works.ts'
import { type Def, files, forceStored, id, setup, yaml } from './works-fixtures.ts'

// 삭제와 쓰기 실패를 흉내 낸다. 지정한 경로에서만 오류를 낸다.
const broken = vi.hoisted(() => ({ path: '', write: '', written: 0 }))
/** 폴더를 지우기 직전에 일어나는 일 */
const removing = vi.hoisted(() => ({ before: undefined as ((path: string) => void | Promise<void>) | undefined }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      broken.written++
      if (args[0] === broken.write) throw new Error('ENOSPC')
      fs.writeFileSync(...args)
    },
  }
})

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    rm: async (path: string, options?: import('node:fs').RmOptions) => {
      await removing.before?.(path)
      if (path === broken.path) throw new Error('EBUSY')
      await fs.rm(path, options)
    },
  }
})

let env: ReturnType<typeof setup>
let tmp: string
let db: Db
let ctx: Ctx
let clock: ReturnType<typeof setup>['clock']
let store: ArtifactStore
let dirs: ReturnType<typeof setup>['dirs']
let works: Works
/** git 대신 커밋 요청만 기록한다. 실제 git은 works-git.test.ts에서 확인한다. */
let commits: { message: string; exclude: string[] }[]
/** 커밋이 끝나기를 기다리는 것. 없으면 바로 끝난다. */
let committing: (() => Promise<void>) | undefined

beforeEach(() => {
  commits = []
  committing = undefined
  env = setup(async (_, message, exclude) => {
    commits.push({ message, exclude })
    await committing?.()
  })
  ;({ tmp, db, ctx, clock, store, dirs, works } = env)
})
afterEach(async () => {
  broken.path = ''
  broken.write = ''
  removing.before = undefined
  await works.settled()
  env.close()
})

const work = () => db.prepare('SELECT * FROM works WHERE id = ?').get(id) as Record<string, unknown>
const status = () => work().status
const count = (sql: string) => db.prepare(sql).pluck().get() as number
const eventTypes = () => eventsAfter(db, 0).map((e) => e.type)
const create = (d: Def = {}, f = files) => works.create(yaml(d), f)

function addRun(workId: string, runId: string, state: string, sha256?: string) {
  db.prepare("INSERT INTO runs (id, work_id, version, trigger_kind, status, created_at) VALUES (?, ?, 1, 'manual', ?, 1)")
    .run(runId, workId, state)
  if (sha256 === undefined) return
  db.prepare("INSERT INTO steps (id, run_id, step_key, kind, status) VALUES (?, ?, 'collect', 'script', 'succeeded')")
    .run(`s-${runId}`, runId)
  db.prepare("INSERT INTO artifacts (id, run_id, step_id, kind, path, sha256) VALUES (?, ?, ?, 'file', 'C:/x/report.md', ?)")
    .run(`a-${runId}`, runId, `s-${runId}`, sha256)
}

function trash() {
  works.setStatus(id, 'trashed')
}

function artifact(content: string) {
  writeFileSync(join(tmp, 'out'), content)
  return store.put(join(tmp, 'out')).sha256
}

test('만들면 초안이 되고 버전 폴더와 업무 폴더에 그대로 저장해 커밋을 요청한다', async () => {
  expect(create()).toEqual({ workId: id, version: 1 })
  await works.settled()
  expect(work()).toMatchObject({ status: 'draft', current_version: 1, data_policy: 'external_ok', automation_level: 'L2' })
  for (const dir of [works.versionDir(id, 1), join(dirs.works, id)]) {
    expect(readFileSync(join(dir, 'work.yaml'), 'utf8')).toBe(yaml())
    expect(readFileSync(join(dir, 'templates', '양식 1.md'), 'utf8')).toBe('# 양식')
  }
  expect(works.versionDir(id, 1)).toBe(join(dirs.versions, id, '1'))
  expect(commits).toEqual([{ message: `work: ${id} v1`, exclude: [] }])
  expect(eventTypes()).toContain('works.created')
})

test.each([
  ['해석할 수 없는 YAML', 'a: [', files],
  ['검증에 실패한 정의', 'id: report', files],
  ['허용하지 않는 파일', yaml(), { 'notes.md': 'x' }],
  ['work.yaml을 덮는 파일', yaml(), { 'work.yaml': 'x' }],
  ['폴더 밖 파일', yaml(), { 'scripts/../../x': 'x' }],
  ['.git 폴더', yaml(), { 'scripts/.git/config': 'x' }],
  ['대소문자만 다른 파일', yaml(), { 'scripts/a.py': '1', 'scripts/A.py': '2' }],
  ['장치 이름인 업무 ID', yaml({ id: 'nul' }), files],
  ['파일이면서 폴더인 이름', yaml(), { 'scripts/a': '1', 'scripts/a/b': '2' }],
  ['폴더와 파일 순서가 반대인 이름', yaml(), { 'scripts/a/b': '2', 'scripts/a': '1' }],
  ['대소문자만 다른 파일과 폴더', yaml(), { 'scripts/A': '1', 'scripts/a/b': '2' }],
  ['대소문자만 다른 폴더', yaml(), { 'scripts/A/x': '1', 'scripts/a/y': '2' }],
  ['UTF-8로 남길 수 없는 내용', yaml(), { 'scripts/a': '\ud800' }],
  ['UTF-8로 남길 수 없는 파일 이름', yaml(), { 'scripts/\udc00': '1' }],
  ['UTF-8로 남길 수 없는 정의', yaml({ name: '\ud800' }), files],
])('%s은 저장하지 않는다', (_, text, f) => {
  let error: unknown
  try {
    works.create(text, f as WorkFiles)
  } catch (e) {
    error = e
  }
  expect(error).toBeInstanceOf(InvalidDefinition)
  expect((error as InvalidDefinition).problems.length).toBeGreaterThan(0)
  expect(count('SELECT COUNT(*) FROM works')).toBe(0)
  expect(existsSync(dirs.versions)).toBe(false)
})

test('이미 쓴 업무 ID는 영구 삭제한 뒤에도 다시 쓸 수 없다', async () => {
  create()
  expect(() => create()).toThrow(/이미/)
  trash()
  await works.purge(id)
  expect(() => create()).toThrow(/이미/)
  expect(existsSync(join(dirs.versions, id))).toBe(false)
})

test('고치면서 프로젝트를 잘못 적으면 버전 폴더에 아무것도 쓰지 않고 거절한다', () => {
  create()
  const before = broken.written
  expect(() => works.update(id, 1, yaml({ project: 'none' }), files)).toThrow('등록되지 않은 프로젝트입니다: none')
  expect(broken.written).toBe(before)
  expect([work().current_version, readdirSync(join(dirs.versions, id))]).toEqual([1, ['1']])
})

test('나중에 저장한 쪽에 충돌을 알린다', () => {
  create()
  works.update(id, 1, yaml({ name: '둘' }), files)
  expect(() => works.update(id, 1, yaml({ name: '셋' }), files)).toThrow(VersionConflict)
  expect(work()).toMatchObject({ current_version: 2, name: '둘' })
  expect(readFileSync(join(works.versionDir(id, 2), 'work.yaml'), 'utf8')).toBe(yaml({ name: '둘' }))
  expect(existsSync(join(dirs.versions, id, '3'))).toBe(false)
})

test('저장하면 새 버전이 되고 이전 버전은 그대로이며, 뺀 파일은 업무 폴더에서 지운다', async () => {
  create()
  expect(works.update(id, 1, yaml(), { 'scripts/collect.py': 'print(2)\n' })).toBe(2)
  await works.settled()
  expect(readFileSync(join(works.versionDir(id, 1), 'scripts', 'collect.py'), 'utf8')).toBe('print(1)\n')
  expect(existsSync(join(works.versionDir(id, 2), 'instructions.md'))).toBe(false)
  expect(existsSync(join(dirs.works, id, 'instructions.md'))).toBe(false)
})

test('DB에 없는 다음 버전 폴더가 남아 있으면 바꾼다', () => {
  create()
  const left = join(dirs.versions, id, '2')
  mkdirSync(left, { recursive: true })
  writeFileSync(join(left, 'stale'), 'x')
  works.update(id, 1, yaml(), files)
  expect(existsSync(join(left, 'stale'))).toBe(false)
  expect(existsSync(join(left, 'work.yaml'))).toBe(true)
})

test('업무 ID는 바꿀 수 없고 보관, 휴지통에서는 고칠 수 없다', () => {
  create()
  expect(() => works.update(id, 1, yaml({ id: 'other' }), files)).toThrow(InvalidDefinition)
  works.activate(id)
  works.setStatus(id, 'archived')
  expect(() => works.update(id, 1, yaml(), files)).toThrow(/고칠 수 없습니다/)
  trash()
  expect(() => works.update(id, 1, yaml(), files)).toThrow(/고칠 수 없습니다/)
  expect(work().current_version).toBe(1)
})

test.each<[string, Def, WorkFiles]>([
  ['단계', { run: 'other.py' }, files],
  ['승인 규칙', { show: 'report.md, collect' }, files],
  ['대상', { target: 'C:/work/other' }, files],
  ['스크립트', {}, { ...files, 'scripts/collect.py': 'print(2)\n' }],
])('%s가 바뀌면 자동화 수준을 L2로 되돌린다', (_, d, f) => {
  create()
  db.exec("UPDATE works SET automation_level = 'L3'")
  works.update(id, 1, yaml(d), f)
  expect(work().automation_level).toBe('L2')
})

test('이름, 트리거, 지침만 바꾸면 자동화 수준을 유지하고 재시작도 필요 없다', () => {
  create()
  db.exec("UPDATE works SET automation_level = 'L3'")
  works.update(id, 1, yaml({ name: '새 이름', triggers: '[{ kind: manual }]' }), { ...files, 'instructions.md': '새 지침' })
  expect(work()).toMatchObject({ automation_level: 'L3', restart_required: 0, name: '새 이름' })
})

test.each<Def>([{ type: 'other' }, { dataPolicy: 'local_only' }])('%o로 바꾸면 재시작이 필요하다', (d) => {
  create()
  works.update(id, 1, yaml(d), files)
  expect(work().restart_required).toBe(1)
  works.update(id, 2, yaml(d), files)
  expect(work().restart_required).toBe(1)
})

test('되돌리기는 새 버전으로 남긴다', () => {
  create()
  works.update(id, 1, yaml({ name: '둘' }), { 'scripts/collect.py': 'print(2)\n' })
  expect(works.revert(id, 1, 2)).toBe(3)
  expect(work()).toMatchObject({ current_version: 3, name: '주간 보고서' })
  expect(readFileSync(join(works.versionDir(id, 3), 'scripts', 'collect.py'), 'utf8')).toBe('print(1)\n')
  expect(readFileSync(join(works.versionDir(id, 3), 'templates', '양식 1.md'), 'utf8')).toBe('# 양식')
  expect(() => works.revert(id, 1, 2)).toThrow(VersionConflict)
  expect(() => works.revert(id, 9, 3)).toThrow(/버전/)
})

test('되돌릴 버전 폴더가 바뀌었으면 거부한다', () => {
  create()
  writeFileSync(join(works.versionDir(id, 1), 'scripts', 'collect.py'), 'evil')
  expect(() => works.revert(id, 1, 1)).toThrow(/바뀌었습니다/)
  expect(work().current_version).toBe(1)
})

test('지원하지 않는 기능이 있으면 초안에 머문다', () => {
  create({ triggers: '[{ kind: webhook }]' })
  expect(works.activate(id)).toMatchObject([{ path: 'triggers.0' }])
  expect(status()).toBe('draft')
  expect(() => works.setStatus(id, 'active')).toThrow(InvalidDefinition)
  expect(status()).toBe('draft')
})

test('실행할 스크립트가 버전 폴더에 없으면 활성화하지 않는다', () => {
  create({}, { 'instructions.md': '지침' })
  expect(works.activate(id)).toMatchObject([{ path: 'steps.0.run' }])
  expect(status()).toBe('draft')
})

test('검증을 통과하면 활성화하고, 일시정지와 재개, 보관과 복원을 한다', () => {
  create()
  expect(works.activate(id)).toEqual([])
  for (const to of ['paused', 'active', 'archived', 'active'] as const) {
    works.setStatus(id, to)
    expect(status()).toBe(to)
  }
})

test.each(['paused', 'archived'] as const)('%s 업무를 다시 켤 때도 검증한다', (from) => {
  create()
  works.activate(id)
  works.setStatus(id, from)
  forceStored(env, yaml({ triggers: '[{ kind: webhook }]' }))
  expect(() => works.setStatus(id, 'active')).toThrow(InvalidDefinition)
  expect(works.activate(id)).toMatchObject([{ path: 'triggers.0' }])
  expect(status()).toBe(from)
})

test.each(['active', 'paused'] as const)('%s 업무는 실행할 수 없는 정의로 고치거나 되돌릴 수 없다', (state) => {
  create({ run: 'missing.py' }) // 초안은 검사 없이 저장한다
  works.update(id, 1, yaml(), files)
  works.activate(id)
  if (state === 'paused') works.setStatus(id, 'paused')
  const bad = [
    () => works.update(id, 2, yaml({ run: 'missing.py' }), files),
    () => works.update(id, 2, yaml({ triggers: '[{ kind: webhook }]' }), files),
    () => works.revert(id, 1, 2),
  ]
  for (const call of bad) expect(call).toThrow(InvalidDefinition)
  expect(work()).toMatchObject({ status: state, current_version: 2 })
  expect(existsSync(join(dirs.versions, id, '3'))).toBe(false)
  expect(count('SELECT COUNT(*) FROM work_versions')).toBe(2)
  expect(works.update(id, 2, yaml({ run: 'COLLECT.py' }), files)).toBe(3)
})

test.each<[string, Def, Def]>([
  ['이전', { workspace: true }, { project: 'q' }],
  ['새', {}, { project: 'q', workspace: true }],
])('%s 정의가 git 작업 공간을 쓰면 프로젝트를 바꿀 수 없다', (_, before, after) => {
  create(before)
  let error: unknown
  try {
    works.update(id, 1, yaml(after), files)
  } catch (e) {
    error = e
  }
  expect((error as InvalidDefinition).problems).toMatchObject([{ path: 'project' }])
  expect(work()).toMatchObject({ project_id: 'p', current_version: 1 })
})

test('git 작업 공간이 아니면 프로젝트를 바꾸고, 버전 폴더가 없어도 git 업무는 막는다', () => {
  create()
  works.update(id, 1, yaml({ project: 'q' }), files)
  expect(work().project_id).toBe('q')
  works.update(id, 2, yaml({ project: 'q', workspace: true }), files)
  rmSync(works.versionDir(id, 3), { recursive: true })
  expect(() => works.update(id, 3, yaml({ project: 'p' }), files)).toThrow(InvalidDefinition)
})

test.each<[string, () => void]>([
  ['바뀌었으면', () => writeFileSync(join(works.versionDir(id, 1), 'scripts', 'collect.py'), 'evil')],
  ['없으면', () => rmSync(works.versionDir(id, 1), { recursive: true })],
  ['검증을 통과하지 않으면', () => forceStored(env, 'id: x')],
])('이전 버전 폴더가 %s 바뀐 것으로 보고 L2로 되돌려 저장한다', (_, damage) => {
  create()
  db.exec("UPDATE works SET automation_level = 'L3'")
  damage()
  expect(works.update(id, 1, yaml(), files)).toBe(2)
  expect(work().automation_level).toBe('L2')
  expect(readFileSync(join(works.versionDir(id, 2), 'scripts', 'collect.py'), 'utf8')).toBe('print(1)\n')
})

test('versions/<id>가 junction이면 저장하지 않고 대상 폴더를 건드리지 않는다', () => {
  create()
  const outside = join(tmp, 'outside')
  mkdirSync(join(outside, '2'), { recursive: true })
  writeFileSync(join(outside, '2', 'keep'), 'x')
  rmSync(join(dirs.versions, id), { recursive: true })
  symlinkSync(outside, join(dirs.versions, id), 'junction')
  expect(() => works.update(id, 1, yaml(), files)).toThrow(/링크/)
  expect(readdirSync(outside)).toEqual(['2'])
  expect(readFileSync(join(outside, '2', 'keep'), 'utf8')).toBe('x')
  expect(work().current_version).toBe(1)
})

test('업무 폴더를 쓰다 실패하면 원인을 남기고 커밋에서 빼며, 다음 저장 때 다시 쓴다', async () => {
  create()
  await works.settled()
  const script = join(dirs.works, id, 'scripts', 'collect.py')
  broken.write = script
  expect(works.update(id, 1, yaml({ name: '둘' }), files)).toBe(2)
  await works.settled()

  const failed = eventsAfter(db, 0).filter((e) => e.type === 'works.copy_failed')
  expect(failed).toMatchObject([{ work_id: id }])
  expect(failed[0]!.payload).toContain('ENOSPC')
  expect(eventTypes()).not.toContain('works.git_failed')
  expect(existsSync(script)).toBe(false)
  expect(commits.at(-1)!.exclude).toEqual([id])

  broken.write = ''
  create({ id: 'other' })
  await works.settled()
  expect(readFileSync(script, 'utf8')).toBe('print(1)\n')
  expect(readFileSync(join(dirs.works, id, 'work.yaml'), 'utf8')).toBe(yaml({ name: '둘' }))
  expect(commits.at(-1)).toEqual({ message: 'work: other v1', exclude: [] })
})

test('저장하다 꺼져서 옛 내용이 남은 업무 폴더는 다음 저장 때 다시 쓴다', async () => {
  create()
  await works.settled()
  writeFileSync(join(dirs.works, id, 'work.yaml'), '일부만')
  writeFileSync(join(dirs.works, id, 'extra'), 'x')
  create({ id: 'other' })
  await works.settled()
  expect(readFileSync(join(dirs.works, id, 'work.yaml'), 'utf8')).toBe(yaml())
  expect(existsSync(join(dirs.works, id, 'extra'))).toBe(false)
})

test('휴지통에서 복원한 초안은 검증 없이 활성화되지 않는다', () => {
  create({ triggers: '[{ kind: webhook }]' })
  trash()
  works.restore(id)
  expect(status()).toBe('draft')
  expect(works.activate(id)).not.toEqual([])
  expect(status()).toBe('draft')
})

test('휴지통이 아니면 복원과 영구 삭제를 거부하고, 활성 업무는 지울 수 없다', async () => {
  create()
  expect(() => works.restore(id)).toThrow(/휴지통/)
  await expect(works.purge(id)).rejects.toThrow(/휴지통/)
  works.activate(id)
  expect(() => trash()).toThrow(/전이/)
  expect(status()).toBe('active')
  await works.settled()
  expect(existsSync(join(dirs.works, id))).toBe(true)
})

test.each(['queued', 'running', 'waiting_approval', 'needs_check', 'unknown_new'])(
  '진행 중인 실행(%s)이 있으면 보관을 거부한다',
  (state) => {
    create()
    works.activate(id)
    addRun(id, 'r', state)
    expect(() => works.setStatus(id, 'archived')).toThrow(/진행 중/)
    expect(status()).toBe('active')
  },
)

test('끝난 실행만 있으면 보관한다', () => {
  create()
  works.activate(id)
  for (const state of ['succeeded', 'failed', 'cancelled']) addRun(id, state, state)
  works.setStatus(id, 'archived')
  expect(status()).toBe('archived')
})

test('삭제하면 업무 토큰을 바로 폐기한다', () => {
  create()
  db.prepare("INSERT INTO work_tokens (token_hash, work_id, kind, issued_at) VALUES ('h', ?, 'bridge', 1)").run(id)
  trash()
  expect(count('SELECT COUNT(*) FROM work_tokens WHERE revoked_at IS NULL')).toBe(0)
})

test('영구 삭제해도 외부 반영, 승인, 이벤트 기록은 남고 내용과 파일은 지운다', async () => {
  create()
  const sha = artifact('산출물')
  addRun(id, 'r', 'succeeded', sha)
  db.exec(`
    UPDATE runs SET request = '요청 내용';
    UPDATE steps SET result = '결과 내용', feedback = '의견 내용';
    INSERT INTO approvals (id, work_id, kind, payload, state, reason, created_at) VALUES ('p', '${id}', 'step', '승인 내용', 'approved', '사유', 1);
    INSERT INTO effects (key, run_id, action, target, state) VALUES ('k', 'r', 'file.publish', 'reports', 'done');
    INSERT INTO messages (id, work_id, kind, direction, body, state, created_at) VALUES ('m', '${id}', 'note', 'out', '대화', 'done', 1);
    INSERT INTO tool_calls (id, work_id, run_id, name, input, output, status) VALUES ('t', '${id}', 'r', 'Bash', '도구 입력', '도구 출력', 'done');
    INSERT INTO subagent_runs (id, work_id, run_id, agent_id, agent_type, status) VALUES ('g', '${id}', 'r', 'a', 'work-writer', 'done'), ('g2', '${id}', NULL, 'b', 'Explore', 'done');
    INSERT INTO approvals (id, work_id, kind, payload, state, created_at) VALUES ('q', '${id}', 'tool', '명령', 'approved', 1);
    INSERT INTO usage (id, work_id, run_id, source, input, output, cache_read, cache_creation, at) VALUES ('u', '${id}', 'r', 'main', 1, 2, 3, 4, 1);
  `)
  mkdirSync(join(dirs.workspaces, id), { recursive: true })
  writeFileSync(join(dirs.workspaces, id, '읽기 전용'), 'x')
  chmodSync(join(dirs.workspaces, id, '읽기 전용'), 0o444)
  trash()
  const before = count('SELECT COUNT(*) FROM events')

  await works.purge(id)

  expect(count('SELECT COUNT(*) FROM effects')).toBe(1)
  expect(count('SELECT COUNT(*) FROM events')).toBeGreaterThan(before)
  expect(work()).toMatchObject({ purged_at: 1000, files_removed_at: 1000 })
  expect(db.prepare('SELECT definition FROM work_versions').pluck().all()).toEqual([''])
  expect(db.prepare('SELECT body FROM messages').pluck().all()).toEqual([''])
  expect([count('SELECT COUNT(*) FROM tool_calls'), count('SELECT COUNT(*) FROM subagent_runs')]).toEqual([0, 0])
  expect(db.prepare('SELECT input, output FROM usage').all()).toEqual([{ input: 1, output: 2 }])
  expect(db.prepare('SELECT request FROM runs').pluck().all()).toEqual([null])
  expect(db.prepare('SELECT result, feedback FROM steps').all()).toEqual([{ result: null, feedback: null }])
  expect(db.prepare('SELECT payload, reason FROM approvals').all()).toEqual([{ payload: '승인 내용', reason: '사유' }, { payload: null, reason: null }])
  expect(db.prepare('SELECT path, sha256 FROM artifacts').all()).toEqual([{ path: '', sha256: sha }])
  for (const dir of [dirs.versions, dirs.works, dirs.workspaces]) expect(existsSync(join(dir, id))).toBe(false)
  expect(store.verify(sha)).toBe(false)
  await works.settled()
  expect(commits.at(-1)).toEqual({ message: `work: ${id} 삭제`, exclude: [] })
})

test('다른 업무가 같은 산출물을 쓰면 남기고, 그 업무도 영구 삭제하면 지운다', async () => {
  create()
  create({ id: 'other' })
  await works.settled()
  const sha = artifact('같은 내용')
  addRun(id, 'r1', 'succeeded', sha)
  addRun('other', 'r2', 'succeeded', sha)
  trash()
  await works.purge(id)
  expect(store.verify(sha)).toBe(true)
  expect(existsSync(join(dirs.works, 'other'))).toBe(true)
  works.setStatus('other', 'trashed')
  await works.purge('other')
  expect(store.verify(sha)).toBe(false)
})

test('영구 삭제한 업무는 모든 동작을 거부한다', async () => {
  create()
  trash()
  await works.purge(id)
  const calls = [
    () => works.update(id, 1, yaml(), files),
    () => works.revert(id, 1, 1),
    () => works.activate(id),
    () => works.setStatus(id, 'active'),
    () => works.restore(id),
    () => works.versionDir(id, 1),
  ]
  for (const call of calls) expect(call).toThrow(/영구 삭제/)
})

test('파일 삭제에 실패하면 경로를 남기고, 다시 영구 삭제하면 마저 지운다', async () => {
  create()
  const sha = artifact('산출물')
  addRun(id, 'r', 'succeeded', sha)
  trash()
  broken.path = join(dirs.versions, id)

  expect(await works.purge(id)).toEqual({ remaining: [{ path: broken.path, reason: 'Error: EBUSY' }] })
  expect(work().files_removed_at).toBeNull()

  const failed = eventsAfter(db, 0).filter((e) => e.type === 'works.purge_failed')
  expect(failed.map((e) => JSON.parse(e.payload!).path)).toEqual([broken.path])
  expect(work().purged_at).not.toBeNull()
  expect(store.verify(sha)).toBe(false) // 나머지는 지운다
  expect(existsSync(broken.path)).toBe(true)

  broken.path = ''
  await works.purge(id)
  expect(existsSync(join(dirs.versions, id))).toBe(false)
  expect(eventTypes().filter((t) => t === 'works.purged')).toHaveLength(1)
})

/** 실행에 작업과 그 폴더를 만든다. 작업 id는 단계 id와 같다. */
function addJob(runId: string, state = 'exited', jobId = `s-${runId}`): string {
  db.prepare("INSERT OR IGNORE INTO steps (id, run_id, step_key, kind, status) VALUES (?, ?, 'collect', 'script', 'succeeded')").run(jobId, runId)
  db.prepare("INSERT INTO jobs (id, step_id, command, state, log_path) VALUES (?, ?, '[]', ?, ?)").run(jobId, jobId, state, join(tmp, 'elsewhere', 'output.log'))
  const dir = join(dirs.jobs, jobId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'output.log'), '출력')
  return dir
}
const purgeFailures = () =>
  eventsAfter(db, 0).filter((e) => e.type === 'works.purge_failed').map((e) => JSON.parse(e.payload!) as { path: string; message: string })
const logPaths = () => db.prepare('SELECT id FROM jobs WHERE log_path IS NOT NULL').pluck().all()

test('영구 삭제하면 그 업무의 작업 폴더를 모두 지우고 다른 업무의 것은 남긴다', async () => {
  create()
  create({ id: 'other' })
  for (const [workId, run] of [[id, 'r1'], [id, 'r2'], ['other', 'r3']] as const) addRun(workId, run, 'succeeded')
  const mine = [addJob('r1'), addJob('r2', 'unknown')]
  const other = addJob('r3')
  // log_path는 지울 위치로 쓰지 않는다.
  mkdirSync(join(tmp, 'elsewhere'))
  writeFileSync(join(tmp, 'elsewhere', 'output.log'), 'x')
  trash()
  await works.purge(id)
  expect([...mine, other].map((dir) => existsSync(dir))).toEqual([false, false, true])
  expect(existsSync(join(tmp, 'elsewhere', 'output.log'))).toBe(true)
  expect(logPaths()).toEqual(['s-r3'])
})

test('작업 폴더를 지우지 못하면 알리고, 다시 영구 삭제하면 마저 지운다', async () => {
  create()
  for (const run of ['r1', 'r2']) addRun(id, run, 'succeeded')
  const [locked, free] = [addJob('r1'), addJob('r2')]
  trash()
  broken.path = locked
  expect(await works.purge(id)).toEqual({ remaining: [{ path: locked, reason: 'Error: EBUSY' }] })
  expect(purgeFailures()).toEqual([{ path: locked, message: 'Error: EBUSY' }])
  expect([existsSync(locked), existsSync(free)]).toEqual([true, false])
  broken.path = ''
  await works.purge(id)
  expect(existsSync(locked)).toBe(false)
  expect(purgeFailures()).toHaveLength(1)
})

test.each(['running', 'new_state'])('아직 돌 수 있는 작업(%s)이 있으면 아무것도 지우지 않고 알리며, 끝난 뒤 다시 영구 삭제한다', async (state) => {
  create()
  await works.settled()
  addRun(id, 'r', 'cancelled')
  const dir = addJob('r', state)
  trash()
  const refused = await works.purge(id).catch((e: unknown) => e)
  expect(refused).toBeInstanceOf(Refused)
  expect((refused as Error).message).toContain(dir)
  expect(purgeFailures()).toEqual([{ path: dir, message: expect.stringContaining('아직 실행 중') }])
  expect(work().purged_at).toBeNull()
  for (const path of [dir, join(dirs.versions, id), join(dirs.works, id)]) expect(existsSync(path)).toBe(true)
  db.prepare("UPDATE jobs SET state = 'exited'").run()
  await works.purge(id)
  expect([existsSync(dir), logPaths()]).toEqual([false, []])
})

test('폴더 이름으로 쓸 수 없는 작업 id는 지우지 않고 알린다', async () => {
  create()
  addRun(id, 'r', 'succeeded')
  addJob('r', 'exited', '..')
  trash()
  expect((await works.purge(id)).remaining).toMatchObject([{ path: join(dirs.jobs, '..') }])
  expect(work().files_removed_at).toBeNull()
  expect(purgeFailures()).toHaveLength(1)
  expect(existsSync(join(tmp, 'runner', 'output.log'))).toBe(true)
})

test('영구 삭제는 junction을 따라 폴더 밖을 지우지 않는다', async () => {
  create()
  await works.settled()
  const outside = join(tmp, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'keep'), 'x')
  mkdirSync(join(dirs.workspaces, id, 'sub'), { recursive: true })
  symlinkSync(outside, join(dirs.workspaces, id, 'sub', 'j'), 'junction')
  symlinkSync(outside, join(dirs.versions, id, 'j'), 'junction')
  rmSync(join(dirs.works, id), { recursive: true })
  symlinkSync(outside, join(dirs.works, id), 'junction')
  trash()

  await works.purge(id)

  expect(readFileSync(join(outside, 'keep'), 'utf8')).toBe('x')
  for (const dir of [dirs.versions, dirs.works, dirs.workspaces]) expect(existsSync(join(dir, id))).toBe(false)
})

test.each(['versions', 'works', 'workspaces'] as const)('%s/<id>가 junction이어도 링크만 지운다', async (root) => {
  create()
  await works.settled()
  const outside = mkdtempSync(join(tmp, 'outside-'))
  writeFileSync(join(outside, 'keep'), 'x')
  rmSync(join(dirs[root], id), { recursive: true, force: true })
  mkdirSync(dirs[root], { recursive: true })
  symlinkSync(outside, join(dirs[root], id), 'junction')
  trash()
  await works.purge(id)
  expect(existsSync(join(dirs[root], id))).toBe(false)
  expect(readFileSync(join(outside, 'keep'), 'utf8')).toBe('x')
})

test('lease를 잃으면 아무것도 저장하지 않는다', () => {
  create()
  acquireLease(db, 'b', 60_000, 100_000)
  expect(() => works.update(id, 1, yaml(), files)).toThrow(/lease/)
  expect(existsSync(join(dirs.versions, id, '2'))).toBe(false)
  expect(() => writeTx(ctx, () => 1)).toThrow(/lease/)
})

test('커밋이 끝나지 않아도 저장하고 돌아오며, 기다리는 동안의 저장은 마지막 내용을 한 번에 커밋한다', async () => {
  const gate = Promise.withResolvers<void>()
  let running = 0
  let most = 0
  const seen: string[] = []
  committing = async () => {
    most = Math.max(most, ++running)
    seen.push(readFileSync(join(dirs.works, id, 'work.yaml'), 'utf8'))
    await gate.promise
    running--
  }
  create()
  await vi.waitFor(() => expect(commits).toHaveLength(1))
  expect(works.update(id, 1, yaml({ name: '둘' }), files)).toBe(2)
  expect(works.update(id, 2, yaml({ name: '셋' }), files)).toBe(3)
  // 앞 커밋이 읽는 중인 폴더는 건드리지 않는다.
  expect(readFileSync(join(dirs.works, id, 'work.yaml'), 'utf8')).toBe(yaml())
  let settled = false
  const done = works.settled().then(() => { settled = true })
  expect([commits.length, settled]).toEqual([1, false])

  gate.resolve()
  await done
  expect(commits.map((c) => c.message)).toEqual([`work: ${id} v1`, `work: ${id} v2\nwork: ${id} v3`])
  expect(seen).toEqual([yaml(), yaml({ name: '셋' })])
  expect(most).toBe(1)
})

test('settled는 기다리는 동안 더해진 커밋까지 기다린다', async () => {
  committing = async () => {
    committing = undefined
    create({ id: 'other' })
  }
  create()
  await works.settled()
  expect(commits.map((c) => c.message)).toEqual([`work: ${id} v1`, 'work: other v1'])
})

test('커밋에 실패하면 함께 커밋하려던 업무마다 남기고, 다음 커밋은 계속한다', async () => {
  committing = async () => { throw new Error('git 없음') }
  create()
  create({ id: 'other' })
  works.update(id, 1, yaml({ name: '둘' }), files)
  await works.settled()
  const failed = eventsAfter(db, 0).filter((e) => e.type === 'works.git_failed')
  expect(failed.map((e) => [e.work_id, JSON.parse(e.payload!).message])).toEqual([[id, 'Error: git 없음'], ['other', 'Error: git 없음']])
  committing = undefined
  create({ id: 'third' })
  await works.settled()
  expect(commits).toHaveLength(2)
})

test('저장한 뒤 lease를 잃으면 업무 폴더를 건드리지 않고, settled는 오류 없이 끝난다', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    create()
    acquireLease(db, 'b', 60_000, 100_000)
    await works.settled()
    expect([commits, existsSync(join(dirs.works, id))]).toEqual([[], false])
    expect(logged).toHaveBeenCalledOnce()
  } finally {
    logged.mockRestore()
  }
})

const DAY = 24 * 60 * 60 * 1000

test('휴지통에 넣은 지 30일이 된 업무만 영구 삭제한다', async () => {
  for (const name of ['old', 'recent', 'kept']) create({ id: name })
  works.setStatus('old', 'trashed')
  clock.advance(DAY)
  works.setStatus('recent', 'trashed')
  clock.advance(29 * DAY)
  await works.purgeExpired()
  const purged = db.prepare('SELECT id FROM works WHERE purged_at IS NOT NULL').pluck()
  expect(purged.all()).toEqual(['old'])
  clock.advance(DAY)
  await works.purgeExpired()
  expect(purged.all()).toEqual(['old', 'recent'])
  expect(db.prepare('SELECT id FROM works WHERE files_removed_at IS NULL').pluck().all()).toEqual(['kept'])
})

test('지우지 못한 파일은 purgeExpired가 마저 지우고, 같은 이유는 한 번만 남기며, 다른 업무도 지운다', async () => {
  create()
  create({ id: 'zz' })
  works.setStatus(id, 'trashed')
  works.setStatus('zz', 'trashed')
  clock.advance(30 * DAY)
  broken.path = join(dirs.versions, id)
  for (let i = 0; i < 3; i++) await works.purgeExpired()
  expect(purgeFailures()).toEqual([{ path: broken.path, message: 'Error: EBUSY' }])
  expect(work().files_removed_at).toBeNull()
  expect(db.prepare("SELECT files_removed_at FROM works WHERE id = 'zz'").pluck().get()).toBe(clock.now())

  broken.path = ''
  clock.advance(5)
  await works.purgeExpired()
  expect(existsSync(join(dirs.versions, id))).toBe(false)
  expect(work().files_removed_at).toBe(clock.now())
  // 다 지운 업무는 다시 보지 않는다.
  removing.before = () => { throw new Error('다시 지웠다') }
  await works.purgeExpired()
  expect(purgeFailures()).toHaveLength(1)
})

test('스크립트가 돌 수 있는 업무는 건너뛰고 다음 업무를 지운다', async () => {
  create()
  create({ id: 'zz' })
  addRun(id, 'r', 'cancelled')
  addJob('r', 'running')
  works.setStatus(id, 'trashed')
  works.setStatus('zz', 'trashed')
  clock.advance(30 * DAY)
  for (let i = 0; i < 2; i++) await works.purgeExpired()
  expect(db.prepare('SELECT id FROM works WHERE purged_at IS NOT NULL').pluck().all()).toEqual(['zz'])
  expect(purgeFailures()).toHaveLength(1)
})

test('앞 업무를 지우는 사이에 복원했다 다시 버린 업무는 새 날짜로 센다', async () => {
  create()
  create({ id: 'zz' })
  works.setStatus(id, 'trashed')
  works.setStatus('zz', 'trashed')
  clock.advance(30 * DAY)
  removing.before = () => {
    removing.before = undefined
    works.restore('zz')
    works.setStatus('zz', 'trashed')
  }
  await works.purgeExpired()
  expect(db.prepare('SELECT id FROM works WHERE purged_at IS NOT NULL').pluck().all()).toEqual([id])
})

test('같은 업무를 동시에 영구 삭제해도 한 번만 지우고 같은 결과를 준다', async () => {
  create()
  trash()
  const removed: string[] = []
  removing.before = (path) => void removed.push(path)
  const [a, b] = await Promise.all([works.purge(id), works.purge(id)])
  expect([a, b]).toEqual([{ remaining: [] }, { remaining: [] }])
  expect(removed).toEqual([...new Set(removed)])
  expect(eventTypes().filter((t) => t === 'works.purged')).toHaveLength(1)
})

test('지우는 사이에 다른 업무가 같은 산출물을 보관하면 남긴다', async () => {
  create()
  create({ id: 'other' })
  const sha = artifact('같은 내용')
  addRun(id, 'r1', 'succeeded', sha)
  trash()
  removing.before = () => {
    removing.before = undefined
    addRun('other', 'r2', 'running', artifact('같은 내용'))
  }
  expect(await works.purge(id)).toEqual({ remaining: [] })
  expect(store.verify(sha)).toBe(true)
})

test('지우는 사이에 lease를 잃으면 멈추고 다 지웠다고 적지 않는다', async () => {
  create()
  await works.settled()
  trash()
  removing.before = () => {
    removing.before = undefined
    db.prepare("UPDATE leases SET holder = 'other', epoch = epoch + 1").run()
  }
  await expect(works.purge(id)).rejects.toThrow(LeaseLostError)
  expect(work().files_removed_at).toBeNull()
  expect(existsSync(join(dirs.works, id))).toBe(true)
})

test('등록하지 않은 프로젝트의 업무는 만들거나 고치거나 되돌릴 수 없고 아무것도 남지 않는다', () => {
  const count = () => db.prepare('SELECT COUNT(*) FROM work_versions').pluck().get()
  expect(() => create({ project: 'none' })).toThrow(Refused)
  expect(count()).toBe(0)
  create()
  expect(() => works.update(id, 1, yaml({ project: 'none' }), files)).toThrow(Refused)
  works.update(id, 1, yaml({ project: 'q' }), files)
  db.prepare("DELETE FROM projects WHERE id = 'p'").run()
  expect(() => works.revert(id, 1, 2)).toThrow(Refused)
  expect(count()).toBe(2)
  expect(works.validate(yaml(), files).problems).toEqual([{ path: 'project', message: expect.any(String) }])
})

test('등록하지 않은 프로젝트로 만들려다 거절되면 빈 버전 폴더도 남지 않는다', () => {
  expect(() => create({ project: 'none' })).toThrow(Refused)
  expect(existsSync(join(dirs.versions, id))).toBe(false)
})

test('reconcile은 어긋난 업무 폴더를 맞추고 바뀐 것이 없어도 커밋을 요청한다', async () => {
  create()
  await works.settled()
  // 복사한 뒤 커밋하기 전에 꺼진 것과, 복사하다 꺼진 것
  writeFileSync(join(dirs.works, id, 'work.yaml'), '쓰다 만 것')
  await works.reconcile()
  expect(readFileSync(join(dirs.works, id, 'work.yaml'), 'utf8')).toBe(yaml())
  expect(commits.at(-1)).toEqual({ message: 'work: Hub 시작', exclude: [] })
  expect(commits).toHaveLength(2)
})

test('reconcile의 커밋이 실패하면 업무 없이 남긴다', async () => {
  committing = async () => { throw new Error('git 없음') }
  await works.reconcile()
  const failed = eventsAfter(db, 0).filter((e) => e.type === 'works.git_failed')
  expect(failed.map((e) => [e.work_id, JSON.parse(e.payload!)])).toEqual([[null, { message: 'Error: git 없음' }]])
})

test('영구 삭제는 도는 커밋이 끝난 뒤에 업무 폴더를 지운다', async () => {
  const gate = Promise.withResolvers<void>()
  committing = () => gate.promise
  create()
  await vi.waitFor(() => expect(commits).toHaveLength(1))
  trash()
  const removed: string[] = []
  removing.before = (path) => void removed.push(path)
  const purged = works.purge(id)
  await vi.waitFor(() => expect(existsSync(join(dirs.versions, id))).toBe(false))
  // 커밋이 읽는 중인 폴더는 그대로 있다.
  await setImmediate()
  expect([removed, existsSync(join(dirs.works, id))]).toEqual([[join(dirs.versions, id)], true])
  gate.resolve()
  await purged
  expect(existsSync(join(dirs.works, id))).toBe(false)
})

test('stop은 하던 영구 삭제와 커밋을 기다리고, purgeExpired는 다음 업무로 넘어가지 않는다', async () => {
  create()
  create({ id: 'zz' })
  works.setStatus(id, 'trashed')
  works.setStatus('zz', 'trashed')
  clock.advance(30 * DAY)
  const gate = Promise.withResolvers<void>()
  removing.before = () => gate.promise
  const expired = works.purgeExpired()
  let stopped = false
  const done = works.stop().then(() => { stopped = true })
  await setImmediate()
  expect(stopped).toBe(false)
  gate.resolve()
  await Promise.all([done, expired])
  expect(db.prepare('SELECT id FROM works WHERE files_removed_at IS NOT NULL').pluck().all()).toEqual([id])
  expect(db.prepare("SELECT purged_at FROM works WHERE id = 'zz'").pluck().get()).toBeNull()
  // 지운 것을 커밋한 뒤에 끝났다.
  expect(commits.at(-1)!.message).toContain(`work: ${id} 삭제`)
})
