import { execFileSync } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ArtifactStore } from '../src/artifacts/store.ts'
import { eventsAfter } from '../src/db/events.ts'
import { acquireLease, type Ctx, writeTx } from '../src/db/lease.ts'
import { migrate } from '../src/db/migrate.ts'
import { type Db, openDb } from '../src/db/open.ts'
import { InvalidDefinition, VersionConflict, type WorkFiles, Works } from '../src/works/works.ts'
import { FakeClock } from './fakes.ts'

// 삭제 실패를 흉내 낸다. 이 경로를 지울 때만 오류를 낸다.
const broken = vi.hoisted(() => ({ path: '' }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    rmSync: (path: string, options?: import('node:fs').RmOptions) => {
      if (path === broken.path) throw new Error('EBUSY')
      fs.rmSync(path, options)
    },
  }
})

const id = 'report'
let tmp: string
let db: Db
let ctx: Ctx
let store: ArtifactStore
let dirs: { works: string; versions: string; workspaces: string }
let works: Works

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'hub 업무 '))
  db = openDb(join(tmp, 'hub.db'))
  migrate(db)
  const clock = new FakeClock(1000)
  ctx = { db, clock, lease: acquireLease(db, 'a', 60_000, 0)! }
  dirs = { works: join(tmp, 'works'), versions: join(tmp, 'versions'), workspaces: join(tmp, 'workspaces') }
  store = new ArtifactStore(join(tmp, 'artifacts'))
  works = new Works(ctx, dirs, store)
})
afterEach(() => {
  broken.path = ''
  db.close()
  rmSync(tmp, { recursive: true, force: true })
})

interface Def {
  id?: string
  name?: string
  type?: string
  dataPolicy?: string
  triggers?: string
  run?: string
  target?: string
  show?: string
}

const yaml = (d: Def = {}) => `# 주석도 그대로 남는다
id: ${d.id ?? id}
name: ${d.name ?? '주간 보고서'}
project: p
type: ${d.type ?? 'document'}
lifetime: recurring
dataPolicy: ${d.dataPolicy ?? 'external_ok'}
triggers: ${d.triggers ?? '[]'}
steps:
  - { id: collect, kind: script, run: ${d.run ?? 'collect.py'}, output: report.md }
  - { id: confirm, kind: approval, needs: [collect], show: [${d.show ?? 'report.md'}] }
  - { id: publish, kind: action, needs: [confirm], action: file.publish, artifact: report.md, target: reports }
targets:
  reports: { kind: folder, path: "${d.target ?? 'C:/work/reports'}" }
`
const files: WorkFiles = {
  'instructions.md': '지침',
  'scripts/collect.py': 'print(1)\n',
  'templates/양식 1.md': '# 양식',
}

const work = () => db.prepare('SELECT * FROM works WHERE id = ?').get(id) as Record<string, unknown>
const status = () => work().status
const count = (sql: string) => db.prepare(sql).pluck().get() as number
const eventTypes = () => eventsAfter(db, 0).map((e) => e.type)
const git = (...args: string[]) => execFileSync('git', args, { cwd: dirs.works, encoding: 'utf8' }).trim()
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

test('만들면 초안이 되고 버전 폴더와 업무 폴더에 그대로 저장해 커밋한다', () => {
  expect(create()).toEqual({ workId: id, version: 1 })
  expect(work()).toMatchObject({ status: 'draft', current_version: 1, data_policy: 'external_ok', automation_level: 'L2' })
  for (const dir of [works.versionDir(id, 1), join(dirs.works, id)]) {
    expect(readFileSync(join(dir, 'work.yaml'), 'utf8')).toBe(yaml())
    expect(readFileSync(join(dir, 'templates', '양식 1.md'), 'utf8')).toBe('# 양식')
  }
  expect(works.versionDir(id, 1)).toBe(join(dirs.versions, id, '1'))
  expect(git('status', '--porcelain')).toBe('')
  expect(git('log', '--format=%an <%ae>')).toBe('hub <hub@localhost>')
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
  expect(git('status', '--porcelain')).toBe('')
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
  works.setStatus(id, 'paused')
  if (from === 'paused') works.update(id, 1, yaml({ run: 'missing.py' }), files)
  else {
    works.update(id, 1, yaml({ run: 'missing.py' }), files)
    works.setStatus(id, 'archived')
  }
  expect(() => works.setStatus(id, 'active')).toThrow(InvalidDefinition)
  expect(status()).toBe(from)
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

test('영구 삭제해도 외부 반영과 이벤트 기록은 남고 내용과 파일은 지운다', () => {
  create()
  const sha = artifact('산출물')
  addRun(id, 'r', 'succeeded', sha)
  db.exec(`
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
  expect(db.prepare('SELECT path, sha256 FROM artifacts').all()).toEqual([{ path: '', sha256: sha }])
  for (const dir of [dirs.versions, dirs.works, dirs.workspaces]) expect(existsSync(join(dir, id))).toBe(false)
  expect(store.verify(sha)).toBe(false)
  expect(git('status', '--porcelain')).toBe('')
  expect(git('ls-files')).toBe('')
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

test('git 커밋에 실패해도 저장하고, 다음 저장 때 함께 커밋한다', () => {
  create()
  writeFileSync(join(dirs.works, '.git', 'index.lock'), '')
  expect(works.update(id, 1, yaml({ name: '둘' }), files)).toBe(2)
  expect(work().current_version).toBe(2)
  expect(eventTypes()).toContain('works.git_failed')
  rmSync(join(dirs.works, '.git', 'index.lock'))
  create({ id: 'other' })
  expect(git('status', '--porcelain')).toBe('')
  expect(git('show', `HEAD:${id}/work.yaml`)).toContain('name: 둘')
})

test('works 저장소의 hook은 실행하지 않는다', () => {
  create()
  writeFileSync(join(dirs.works, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  works.update(id, 1, yaml({ name: '둘' }), files)
  expect(eventTypes()).not.toContain('works.git_failed')
  expect(git('show', `HEAD:${id}/work.yaml`)).toContain('name: 둘')
})

test('lease를 잃으면 아무것도 저장하지 않는다', () => {
  create()
  acquireLease(db, 'b', 60_000, 100_000)
  expect(() => works.update(id, 1, yaml(), files)).toThrow(/lease/)
  expect(existsSync(join(dirs.versions, id, '2'))).toBe(false)
  expect(() => writeTx(ctx, () => 1)).toThrow(/lease/)
})
