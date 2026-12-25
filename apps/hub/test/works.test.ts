import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { ArtifactStore } from '../src/artifacts/store.ts'
import { eventsAfter } from '../src/db/events.ts'
import { acquireLease, type Ctx, writeTx } from '../src/db/lease.ts'
import type { Db } from '../src/db/open.ts'
import { InvalidDefinition, VersionConflict, type WorkFiles, type Works } from '../src/works/works.ts'
import { type Def, files, forceStored, id, setup, yaml } from './works-fixtures.ts'

// 삭제와 쓰기 실패를 흉내 낸다. 지정한 경로에서만 오류를 낸다.
const broken = vi.hoisted(() => ({ path: '', write: '' }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    rmSync: (path: string, options?: import('node:fs').RmOptions) => {
      if (path === broken.path) throw new Error('EBUSY')
      fs.rmSync(path, options)
    },
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      if (args[0] === broken.write) throw new Error('ENOSPC')
      fs.writeFileSync(...args)
    },
  }
})

let env: ReturnType<typeof setup>
let tmp: string
let db: Db
let ctx: Ctx
let store: ArtifactStore
let dirs: ReturnType<typeof setup>['dirs']
let works: Works
/** git 대신 커밋 요청만 기록한다. 실제 git은 works-git.test.ts에서 확인한다. */
let commits: { message: string; exclude: string[] }[]

beforeEach(() => {
  commits = []
  env = setup((_, message, exclude) => void commits.push({ message, exclude }))
  ;({ tmp, db, ctx, store, dirs, works } = env)
})
afterEach(() => {
  broken.path = ''
  broken.write = ''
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

test('만들면 초안이 되고 버전 폴더와 업무 폴더에 그대로 저장해 커밋을 요청한다', () => {
  expect(create()).toEqual({ workId: id, version: 1 })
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

test('이미 쓴 업무 ID는 영구 삭제한 뒤에도 다시 쓸 수 없다', () => {
  create()
  expect(() => create()).toThrow(/이미/)
  trash()
  works.purge(id)
  expect(() => create()).toThrow(/이미/)
  expect(existsSync(join(dirs.versions, id))).toBe(false)
})

test('나중에 저장한 쪽에 충돌을 알린다', () => {
  create()
  works.update(id, 1, yaml({ name: '둘' }), files)
  expect(() => works.update(id, 1, yaml({ name: '셋' }), files)).toThrow(VersionConflict)
  expect(work()).toMatchObject({ current_version: 2, name: '둘' })
  expect(readFileSync(join(works.versionDir(id, 2), 'work.yaml'), 'utf8')).toBe(yaml({ name: '둘' }))
  expect(existsSync(join(dirs.versions, id, '3'))).toBe(false)
})

test('저장하면 새 버전이 되고 이전 버전은 그대로이며, 뺀 파일은 업무 폴더에서 지운다', () => {
  create()
  expect(works.update(id, 1, yaml(), { 'scripts/collect.py': 'print(2)\n' })).toBe(2)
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

test('업무 폴더를 쓰다 실패하면 원인을 남기고 커밋에서 빼며, 다음 저장 때 다시 쓴다', () => {
  create()
  const script = join(dirs.works, id, 'scripts', 'collect.py')
  broken.write = script
  expect(works.update(id, 1, yaml({ name: '둘' }), files)).toBe(2)

  const failed = eventsAfter(db, 0).filter((e) => e.type === 'works.copy_failed')
  expect(failed).toMatchObject([{ work_id: id }])
  expect(failed[0]!.payload).toContain('ENOSPC')
  expect(eventTypes()).not.toContain('works.git_failed')
  expect(existsSync(script)).toBe(false)
  expect(commits.at(-1)!.exclude).toEqual([id])

  broken.write = ''
  create({ id: 'other' })
  expect(readFileSync(script, 'utf8')).toBe('print(1)\n')
  expect(readFileSync(join(dirs.works, id, 'work.yaml'), 'utf8')).toBe(yaml({ name: '둘' }))
  expect(commits.at(-1)).toEqual({ message: 'work: other v1', exclude: [] })
})

test('저장하다 꺼져서 옛 내용이 남은 업무 폴더는 다음 저장 때 다시 쓴다', () => {
  create()
  writeFileSync(join(dirs.works, id, 'work.yaml'), '일부만')
  writeFileSync(join(dirs.works, id, 'extra'), 'x')
  create({ id: 'other' })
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

test('휴지통이 아니면 복원과 영구 삭제를 거부하고, 활성 업무는 지울 수 없다', () => {
  create()
  expect(() => works.restore(id)).toThrow(/휴지통/)
  expect(() => works.purge(id)).toThrow(/휴지통/)
  works.activate(id)
  expect(() => trash()).toThrow(/전이/)
  expect(status()).toBe('active')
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

test('영구 삭제해도 외부 반영, 승인, 이벤트 기록은 남고 내용과 파일은 지운다', () => {
  create()
  const sha = artifact('산출물')
  addRun(id, 'r', 'succeeded', sha)
  db.exec(`
    UPDATE runs SET request = '요청 내용';
    UPDATE steps SET result = '결과 내용', feedback = '의견 내용';
    INSERT INTO approvals (id, work_id, kind, payload, state, reason, created_at) VALUES ('p', '${id}', 'step', '승인 내용', 'approved', '사유', 1);
    INSERT INTO effects (key, run_id, action, target, state) VALUES ('k', 'r', 'file.publish', 'reports', 'done');
    INSERT INTO messages (id, work_id, direction, body, state) VALUES ('m', '${id}', 'out', '대화', 'done');
  `)
  mkdirSync(join(dirs.workspaces, id), { recursive: true })
  writeFileSync(join(dirs.workspaces, id, '읽기 전용'), 'x')
  chmodSync(join(dirs.workspaces, id, '읽기 전용'), 0o444)
  trash()
  const before = count('SELECT COUNT(*) FROM events')

  works.purge(id)

  expect(count('SELECT COUNT(*) FROM effects')).toBe(1)
  expect(count('SELECT COUNT(*) FROM events')).toBeGreaterThan(before)
  expect(work().purged_at).toBe(1000)
  expect(db.prepare('SELECT definition FROM work_versions').pluck().all()).toEqual([''])
  expect(db.prepare('SELECT body FROM messages').pluck().all()).toEqual([''])
  expect(db.prepare('SELECT request FROM runs').pluck().all()).toEqual([null])
  expect(db.prepare('SELECT result, feedback FROM steps').all()).toEqual([{ result: null, feedback: null }])
  expect(db.prepare('SELECT payload, reason FROM approvals').all()).toEqual([{ payload: '승인 내용', reason: '사유' }])
  expect(db.prepare('SELECT path, sha256 FROM artifacts').all()).toEqual([{ path: '', sha256: sha }])
  for (const dir of [dirs.versions, dirs.works, dirs.workspaces]) expect(existsSync(join(dir, id))).toBe(false)
  expect(store.verify(sha)).toBe(false)
  expect(commits.at(-1)).toEqual({ message: `work: ${id} 삭제`, exclude: [] })
})

test('다른 업무가 같은 산출물을 쓰면 남기고, 그 업무도 영구 삭제하면 지운다', () => {
  create()
  create({ id: 'other' })
  const sha = artifact('같은 내용')
  addRun(id, 'r1', 'succeeded', sha)
  addRun('other', 'r2', 'succeeded', sha)
  trash()
  works.purge(id)
  expect(store.verify(sha)).toBe(true)
  expect(existsSync(join(dirs.works, 'other'))).toBe(true)
  works.setStatus('other', 'trashed')
  works.purge('other')
  expect(store.verify(sha)).toBe(false)
})

test('영구 삭제한 업무는 모든 동작을 거부한다', () => {
  create()
  trash()
  works.purge(id)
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

test('파일 삭제에 실패하면 경로를 남기고, 다시 영구 삭제하면 마저 지운다', () => {
  create()
  const sha = artifact('산출물')
  addRun(id, 'r', 'succeeded', sha)
  trash()
  broken.path = join(dirs.versions, id)

  expect(() => works.purge(id)).toThrow(broken.path)

  const failed = eventsAfter(db, 0).filter((e) => e.type === 'works.purge_failed')
  expect(failed.map((e) => JSON.parse(e.payload!).path)).toEqual([broken.path])
  expect(work().purged_at).not.toBeNull()
  expect(store.verify(sha)).toBe(false) // 나머지는 지운다
  expect(existsSync(broken.path)).toBe(true)

  broken.path = ''
  works.purge(id)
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

test('영구 삭제하면 그 업무의 작업 폴더를 모두 지우고 다른 업무의 것은 남긴다', () => {
  create()
  create({ id: 'other' })
  for (const [workId, run] of [[id, 'r1'], [id, 'r2'], ['other', 'r3']] as const) addRun(workId, run, 'succeeded')
  const mine = [addJob('r1'), addJob('r2', 'unknown')]
  const other = addJob('r3')
  // log_path는 지울 위치로 쓰지 않는다.
  mkdirSync(join(tmp, 'elsewhere'))
  writeFileSync(join(tmp, 'elsewhere', 'output.log'), 'x')
  trash()
  works.purge(id)
  expect([...mine, other].map((dir) => existsSync(dir))).toEqual([false, false, true])
  expect(existsSync(join(tmp, 'elsewhere', 'output.log'))).toBe(true)
  expect(logPaths()).toEqual(['s-r3'])
})

test('작업 폴더를 지우지 못하면 알리고, 다시 영구 삭제하면 마저 지운다', () => {
  create()
  for (const run of ['r1', 'r2']) addRun(id, run, 'succeeded')
  const [locked, free] = [addJob('r1'), addJob('r2')]
  trash()
  broken.path = locked
  expect(() => works.purge(id)).toThrow(locked)
  expect(purgeFailures()).toEqual([{ path: locked, message: 'Error: EBUSY' }])
  expect([existsSync(locked), existsSync(free)]).toEqual([true, false])
  broken.path = ''
  works.purge(id)
  expect(existsSync(locked)).toBe(false)
  expect(purgeFailures()).toHaveLength(1)
})

test.each(['running', 'new_state'])('아직 돌 수 있는 작업(%s)이 있으면 아무것도 지우지 않고 알리며, 끝난 뒤 다시 영구 삭제한다', (state) => {
  create()
  addRun(id, 'r', 'cancelled')
  const dir = addJob('r', state)
  trash()
  expect(() => works.purge(id)).toThrow(/아직 실행 중/)
  expect(purgeFailures()).toEqual([{ path: dir, message: expect.stringContaining('아직 실행 중') }])
  expect(work().purged_at).toBeNull()
  for (const path of [dir, join(dirs.versions, id), join(dirs.works, id)]) expect(existsSync(path)).toBe(true)
  db.prepare("UPDATE jobs SET state = 'exited'").run()
  works.purge(id)
  expect([existsSync(dir), logPaths()]).toEqual([false, []])
})

test('폴더 이름으로 쓸 수 없는 작업 id는 지우지 않고 알린다', () => {
  create()
  addRun(id, 'r', 'succeeded')
  addJob('r', 'exited', '..')
  trash()
  expect(() => works.purge(id)).toThrow(/지우지 못한/)
  expect(purgeFailures()).toHaveLength(1)
  expect(existsSync(join(tmp, 'runner', 'output.log'))).toBe(true)
})

test('영구 삭제는 junction을 따라 폴더 밖을 지우지 않는다', () => {
  create()
  const outside = join(tmp, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'keep'), 'x')
  mkdirSync(join(dirs.workspaces, id, 'sub'), { recursive: true })
  symlinkSync(outside, join(dirs.workspaces, id, 'sub', 'j'), 'junction')
  symlinkSync(outside, join(dirs.versions, id, 'j'), 'junction')
  rmSync(join(dirs.works, id), { recursive: true })
  symlinkSync(outside, join(dirs.works, id), 'junction')
  trash()

  works.purge(id)

  expect(readFileSync(join(outside, 'keep'), 'utf8')).toBe('x')
  for (const dir of [dirs.versions, dirs.works, dirs.workspaces]) expect(existsSync(join(dir, id))).toBe(false)
})

test.each(['versions', 'works', 'workspaces'] as const)('%s/<id>가 junction이어도 링크만 지운다', (root) => {
  create()
  const outside = mkdtempSync(join(tmp, 'outside-'))
  writeFileSync(join(outside, 'keep'), 'x')
  rmSync(join(dirs[root], id), { recursive: true, force: true })
  mkdirSync(dirs[root], { recursive: true })
  symlinkSync(outside, join(dirs[root], id), 'junction')
  trash()
  works.purge(id)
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
