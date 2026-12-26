import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  activationProblems, isInsidePath, jobIdSchema, parseDefinition, type Problem, usesGitWorkspace, type WorkDefinition,
  type WorkStatus,
} from '@hub/protocol'
import { type ArtifactStore, resolveInside } from '../artifacts/store.ts'
import { appendEvent } from '../db/events.ts'
import { type Ctx, writeTx } from '../db/lease.ts'
import { ENDED_SQL, transition } from '../engine/transition.ts'
import { NotFound, Refused } from '../errors.ts'
import { commitAll } from './git.ts'

export interface WorkFiles {
  [relPath: string]: string
}

export class InvalidDefinition extends Error {
  readonly problems: Problem[]

  constructor(problems: Problem[]) {
    super(`업무 정의를 쓸 수 없습니다: ${problems.map((p) => `${p.path} ${p.message}`).join(', ')}`)
    this.name = 'InvalidDefinition'
    this.problems = problems
  }
}

export class VersionConflict extends Error {
  constructor(workId: string, base: number, current: number) {
    super(`다른 곳에서 먼저 저장했습니다: ${workId} (바탕 버전 ${base}, 현재 버전 ${current})`)
    this.name = 'VersionConflict'
  }
}

interface WorkRow {
  status: WorkStatus
  project_id: string
  type: string
  data_policy: string
  current_version: number
  trashed_from: WorkStatus | null
  purged_at: number | null
}

/** 저장할 내용 전체. work.yaml은 받은 그대로다. */
interface Content {
  def: WorkDefinition
  yaml: string
  /** 키는 '/'로 구분한 상대 경로 */
  files: WorkFiles
}

const DEFINITION = 'work.yaml'

function check(yaml: string, files: WorkFiles): Content {
  // 짝 없는 서로게이트는 UTF-8로 쓰면 바뀌어, 저장한 내용을 다시 읽을 수 없다.
  if (!yaml.isWellFormed()) throw new InvalidDefinition([{ path: DEFINITION, message: 'UTF-8로 저장할 수 없는 글자가 있습니다' }])
  const parsed = parseDefinition(yaml)
  if (!parsed.ok) throw new InvalidDefinition(parsed.problems)

  const problems: Problem[] = []
  const normalized: WorkFiles = {}
  // 소문자 경로 -> 처음 나온 이름과 종류. Windows에서는 대소문자만 다른 이름이 같은 것이다.
  const seen = new Map<string, { name: string; folder: boolean }>()
  const collides = (parts: string[]) =>
    parts.some((_, i) => {
      const name = parts.slice(0, i + 1).join('/')
      const folder = i < parts.length - 1
      const found = seen.get(name.toLowerCase())
      if (!found) seen.set(name.toLowerCase(), { name, folder })
      // 같은 폴더를 다시 지나는 것만 괜찮다.
      return found !== undefined && !(folder && found.folder && found.name === name)
    })
  for (const [key, content] of Object.entries(files)) {
    const path = key.replaceAll('\\', '/')
    const parts = path.split('/')
    const allowed = path === 'instructions.md' || (parts.length > 1 && (parts[0] === 'scripts' || parts[0] === 'templates'))
    if (!allowed || !isInsidePath(path) || !path.isWellFormed() || parts.some((p) => p.toLowerCase() === '.git') || collides(parts)) {
      problems.push({ path: `files.${key}`, message: '저장할 수 없는 파일 이름입니다' })
    }
    if (!content.isWellFormed()) problems.push({ path: `files.${key}`, message: 'UTF-8로 저장할 수 없는 글자가 있습니다' })
    normalized[path] = content
  }
  if (!isInsidePath(parsed.value.id)) problems.push({ path: 'id', message: '폴더 이름으로 쓸 수 없는 ID입니다' })
  if (problems.length > 0) throw new InvalidDefinition(problems)
  return { def: parsed.value, yaml, files: normalized }
}

function hashContent({ yaml, files }: Pick<Content, 'yaml' | 'files'>): string {
  const entries = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))
  return createHash('sha256').update(JSON.stringify([yaml, entries])).digest('hex')
}

function writeFolder(dir: string, { yaml, files }: Pick<Content, 'yaml' | 'files'>): void {
  mkdirSync(dir, { recursive: true })
  for (const [path, content] of [[DEFINITION, yaml] as const, ...Object.entries(files)]) {
    const file = resolveInside(dir, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
}

function readFolder(dir: string): Pick<Content, 'yaml' | 'files'> {
  const files: WorkFiles = {}
  let yaml = ''
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const full = join(entry.parentPath, entry.name)
    const path = full.slice(dir.length + 1).replaceAll('\\', '/')
    if (path === DEFINITION) yaml = readFileSync(full, 'utf8')
    else files[path] = readFileSync(full, 'utf8')
  }
  return { yaml, files }
}

/** 폴더가 없거나 읽을 수 없으면 undefined */
function folderHash(dir: string): string | undefined {
  try {
    return hashContent(readFolder(dir))
  } catch {
    return undefined
  }
}

/** 단계, 대상, 스크립트. 승인 규칙은 단계에 들어 있다. */
function behaviour({ def, files }: Pick<Content, 'def' | 'files'>) {
  const scripts = Object.entries(files).filter(([path]) => path.startsWith('scripts/'))
  return { steps: def.steps, targets: def.targets, scripts: Object.fromEntries(scripts) }
}

/** 지금 실행할 수 없는 이유. 활성 상태가 되거나 활성 업무를 고칠 때 확인한다. */
function runProblems({ def, files }: Pick<Content, 'def' | 'files'>): Problem[] {
  const names = new Set(Object.keys(files).map((path) => path.toLowerCase()))
  const problems = activationProblems(def)
  def.steps.forEach((step, i) => {
    if ((step.kind !== 'script' && step.kind !== 'check') || step.run === undefined) return
    if (!names.has(`scripts/${step.run.replaceAll('\\', '/').toLowerCase()}`)) {
      problems.push({ path: `steps.${i}.run`, message: `scripts 폴더에 없는 파일입니다: ${step.run}` })
    }
  })
  return problems
}

function assertNotLink(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Refused(`링크인 폴더에는 저장할 수 없습니다: ${path}`)
  }
}

type Commit = typeof commitAll

export interface WorkDirs {
  works: string
  versions: string
  workspaces: string
  /** Runner의 작업 폴더들이 든 폴더 */
  jobs: string
}

export class Works {
  private readonly ctx: Ctx
  private readonly dirs: WorkDirs
  private readonly artifacts: ArtifactStore
  private readonly commitStep: Commit

  constructor(
    ctx: Ctx,
    dirs: WorkDirs,
    artifacts: ArtifactStore,
    commit: Commit = commitAll,
  ) {
    this.ctx = ctx
    this.dirs = {
      works: resolve(dirs.works), versions: resolve(dirs.versions), workspaces: resolve(dirs.workspaces), jobs: resolve(dirs.jobs),
    }
    this.artifacts = artifacts
    this.commitStep = commit
  }

  create(yaml: string, files: WorkFiles): { workId: string; version: number } {
    const content = check(yaml, files)
    const { def } = content
    const taken = () => {
      if (this.row(def.id)) throw new Refused(`이미 쓴 업무 ID입니다: ${def.id}`)
    }
    taken()

    this.saveVersion(content, 1, taken, () => {
      this.ctx.db
        .prepare(
          `INSERT INTO works (id, project_id, type, lifetime, name, status, data_policy, current_version)
           VALUES (?, ?, ?, ?, ?, 'draft', ?, 1)`,
        )
        .run(def.id, def.project, def.type, def.lifetime, def.name, def.dataPolicy)
      this.event('works.created', def.id, { version: 1 })
    })
    this.publish(def.id, `work: ${def.id} v1`)
    return { workId: def.id, version: 1 }
  }

  update(workId: string, baseVersion: number, yaml: string, files: WorkFiles): number {
    const editable = () => {
      const work = this.work(workId)
      if (work.status === 'archived' || work.status === 'trashed') {
        throw new Refused(`보관하거나 삭제한 업무는 고칠 수 없습니다: ${workId}`)
      }
      if (work.current_version !== baseVersion) throw new VersionConflict(workId, baseVersion, work.current_version)
      return work
    }
    const work = editable()
    const content = check(yaml, files)
    const { def } = content
    if (def.id !== workId) throw new InvalidDefinition([{ path: 'id', message: '업무 ID는 바꿀 수 없습니다' }])

    if (def.project !== work.project_id && (def.workspace?.kind === 'git' || this.usedGit(workId, baseVersion))) {
      throw new InvalidDefinition([{ path: 'project', message: 'git 작업 공간을 쓰는 업무는 프로젝트를 바꿀 수 없습니다' }])
    }
    if (work.status === 'active' || work.status === 'paused') {
      const problems = runProblems(content)
      if (problems.length > 0) throw new InvalidDefinition(problems)
    }
    let changed: boolean
    try {
      changed = !isDeepStrictEqual(behaviour(this.readVersion(workId, baseVersion)), behaviour(content))
    } catch {
      // 이전 버전을 믿을 수 없으면 바뀐 것으로 본다. 저장까지 막으면 고칠 방법이 없다.
      changed = true
    }
    const restart = def.type !== work.type || def.dataPolicy !== work.data_policy
    const version = baseVersion + 1

    this.saveVersion(content, version, editable, () => {
      this.ctx.db
        .prepare(
          `UPDATE works SET project_id = ?, type = ?, lifetime = ?, name = ?, data_policy = ?, current_version = ?,
             restart_required = MAX(restart_required, ?),
             automation_level = CASE WHEN ? THEN 'L2' ELSE automation_level END
           WHERE id = ?`,
        )
        .run(def.project, def.type, def.lifetime, def.name, def.dataPolicy, version, Number(restart), Number(changed), workId)
      this.event('works.updated', workId, { version })
    })
    this.publish(workId, `work: ${workId} v${version}`)
    return version
  }

  revert(workId: string, version: number, baseVersion: number): number {
    this.work(workId)
    const { yaml, files } = this.readVersion(workId, version)
    return this.update(workId, baseVersion, yaml, files)
  }

  activate(workId: string): Problem[] {
    const problems = this.problems(workId)
    if (problems.length === 0) writeTx(this.ctx, () => transition(this.ctx, 'work', workId, 'active'))
    return problems
  }

  setStatus(workId: string, to: 'active' | 'paused' | 'archived' | 'trashed'): void {
    this.work(workId)
    if (to === 'active') {
      const problems = this.activate(workId)
      if (problems.length > 0) throw new InvalidDefinition(problems)
      return
    }
    const { db, clock } = this.ctx
    writeTx(this.ctx, () => {
      if (to === 'archived') {
        // 모르는 상태도 진행 중으로 본다.
        const open = db
          .prepare(`SELECT 1 FROM runs WHERE work_id = ? AND status NOT IN ${ENDED_SQL}`)
          .get(workId)
        if (open) throw new Refused(`진행 중인 실행이 있어 보관할 수 없습니다: ${workId}`)
      }
      transition(this.ctx, 'work', workId, to)
      if (to === 'trashed') {
        db.prepare('UPDATE work_tokens SET revoked_at = ? WHERE work_id = ? AND revoked_at IS NULL').run(clock.now(), workId)
      }
    })
  }

  restore(workId: string): void {
    const { status, trashed_from } = this.work(workId)
    if (status !== 'trashed') throw new Refused(`휴지통에 있는 업무가 아닙니다: ${workId}`)
    writeTx(this.ctx, () => transition(this.ctx, 'work', workId, trashed_from!))
  }

  /** 행과 외부 반영, 이벤트 기록은 남긴다. 파일 삭제에 실패하면 다시 불러 마저 지운다. */
  purge(workId: string): void {
    const work = this.row(workId)
    if (!work) throw new NotFound(`업무가 없습니다: ${workId}`)
    if (work.purged_at === null && work.status !== 'trashed') throw new Refused(`휴지통에 있는 업무만 영구 삭제할 수 있습니다: ${workId}`)
    const { db, clock } = this.ctx

    const failed: string[] = []
    const fail = (path: string, message: string) => {
      failed.push(path)
      writeTx(this.ctx, () => this.event('works.purge_failed', workId, { path, message }))
    }
    const jobs = db
      .prepare('SELECT j.id, j.state FROM jobs j JOIN steps s ON s.id = j.step_id JOIN runs r ON r.id = s.run_id WHERE r.work_id = ? ORDER BY j.rowid')
      .all(workId) as { id: string; state: string }[]
    // 도는 스크립트의 파일을 지우지 않는다. 모르는 상태도 도는 것으로 본다.
    for (const { id, state } of jobs) {
      if (state !== 'exited' && state !== 'unknown') fail(join(this.dirs.jobs, id), '스크립트가 아직 실행 중일 수 있습니다')
    }
    if (failed.length > 0) {
      throw new Refused(`스크립트가 아직 실행 중일 수 있어 지우지 않았습니다. 끝난 뒤 다시 영구 삭제하세요: ${failed.join(', ')}`)
    }

    // 표시를 먼저 남겨야 도중에 꺼져도 지운 파일을 쓰려는 일이 없다.
    if (work.purged_at === null) {
      writeTx(this.ctx, () => {
        db.prepare('UPDATE works SET purged_at = ? WHERE id = ?').run(clock.now(), workId)
        db.prepare(`UPDATE work_versions SET definition = '' WHERE work_id = ?`).run(workId)
        db.prepare(`UPDATE messages SET body = '' WHERE work_id = ?`).run(workId)
        db.prepare('UPDATE runs SET request = NULL WHERE work_id = ?').run(workId)
        db.prepare('UPDATE steps SET result = NULL, feedback = NULL WHERE run_id IN (SELECT id FROM runs WHERE work_id = ?)').run(workId)
        db.prepare(`UPDATE artifacts SET path = '' WHERE run_id IN (SELECT id FROM runs WHERE work_id = ?)`).run(workId)
        db.prepare(
          'UPDATE jobs SET log_path = NULL WHERE step_id IN (SELECT s.id FROM steps s JOIN runs r ON r.id = s.run_id WHERE r.work_id = ?)',
        ).run(workId)
        this.event('works.purged', workId)
      })
    }

    const attempt = (path: string, remove: () => void) => {
      try {
        remove()
      } catch (error) {
        fail(path, String(error))
      }
    }
    // rmSync는 링크와 junction을 따라가지 않고 링크만 지운다.
    const removeDir = (root: string) => {
      const path = join(root, workId)
      attempt(path, () => rmSync(path, { recursive: true, force: true }))
    }
    removeDir(this.dirs.versions)
    removeDir(this.dirs.works)
    removeDir(this.dirs.workspaces)
    this.publish(workId, `work: ${workId} 삭제`)
    for (const { id } of jobs) {
      const path = join(this.dirs.jobs, id)
      attempt(path, () => {
        // 폴더 이름이 아닌 id면 다른 폴더를 지울 수 있다.
        jobIdSchema.parse(id)
        rmSync(path, { recursive: true, force: true })
      })
    }

    // 영구 삭제하지 않은 다른 업무가 같은 내용을 쓰면 남긴다.
    const unused = db
      .prepare(
        `SELECT DISTINCT a.sha256 FROM artifacts a JOIN runs r ON r.id = a.run_id
         WHERE r.work_id = ? AND NOT EXISTS (
           SELECT 1 FROM artifacts o JOIN runs x ON x.id = o.run_id JOIN works w ON w.id = x.work_id
           WHERE o.sha256 = a.sha256 AND w.id <> r.work_id AND w.purged_at IS NULL)`,
      )
      .pluck()
      .all(workId) as string[]
    for (const sha256 of unused) attempt(sha256, () => this.artifacts.remove(sha256))

    if (failed.length > 0) throw new Refused(`지우지 못한 파일이 있습니다. 다시 영구 삭제하세요: ${failed.join(', ')}`)
  }

  versionDir(workId: string, version: number): string {
    this.work(workId)
    return join(this.dirs.versions, workId, String(version))
  }

  private row(workId: string): WorkRow | undefined {
    return this.ctx.db.prepare('SELECT * FROM works WHERE id = ?').get(workId) as WorkRow | undefined
  }

  /** 영구 삭제하지 않은 업무 */
  private work(workId: string): WorkRow {
    const work = this.row(workId)
    if (!work) throw new NotFound(`업무가 없습니다: ${workId}`)
    if (work.purged_at !== null) throw new NotFound(`영구 삭제한 업무입니다: ${workId}`)
    return work
  }

  private event(type: string, workId: string, payload?: unknown): void {
    appendEvent(this.ctx.db, { type, workId, payload }, this.ctx.clock.now())
  }

  /** 저장한 뒤 바뀌지 않았는지 확인하고 읽는다. */
  private readVersion(workId: string, version: number): Content {
    const hash = this.ctx.db
      .prepare('SELECT files_hash FROM work_versions WHERE work_id = ? AND version = ?')
      .pluck()
      .get(workId, version)
    if (hash === undefined) throw new NotFound(`없는 버전입니다: ${workId} ${version}`)
    const stored = readFolder(this.versionDir(workId, version))
    if (hashContent(stored) !== hash) throw new Refused(`버전 폴더의 내용이 바뀌었습니다: ${workId} ${version}`)
    return check(stored.yaml, stored.files)
  }

  private usedGit(workId: string, version: number): boolean {
    const text = this.ctx.db
      .prepare('SELECT definition FROM work_versions WHERE work_id = ? AND version = ?')
      .pluck()
      .get(workId, version) as string
    return usesGitWorkspace(text)
  }

  /**
   * 버전 폴더를 임시 이름으로 쓴 뒤 DB 트랜잭션 안에서 이름을 바꾼다.
   * lease와 버전을 확인한 뒤라서, 같은 이름의 폴더는 DB에 없는 남은 것이므로 바꿔도 된다.
   */
  private saveVersion(content: Content, version: number, verify: () => void, save: () => void): void {
    const workId = content.def.id
    const parent = join(this.dirs.versions, workId)
    const temp = join(parent, `.tmp-${randomUUID()}`)
    // 상위 폴더가 링크면 아래의 삭제와 쓰기가 다른 폴더에서 일어난다.
    assertNotLink(parent)
    try {
      writeFolder(temp, content)
      writeTx(this.ctx, () => {
        verify()
        assertNotLink(parent)
        const final = join(parent, String(version))
        rmSync(final, { recursive: true, force: true })
        renameSync(temp, final)
        save()
        this.ctx.db
          .prepare('INSERT INTO work_versions (work_id, version, definition, files_hash) VALUES (?, ?, ?, ?)')
          .run(workId, version, content.yaml, hashContent(content))
      })
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }

  /**
   * works/<id>를 현재 버전과 맞추고 커밋한다. 실패해도 저장은 유효하다.
   * 방금 저장한 업무뿐 아니라, 앞에서 쓰지 못했거나 도중에 꺼져 어긋난 업무도 다시 쓴다.
   */
  private publish(workId: string, message: string): void {
    const current = this.ctx.db
      .prepare(
        `SELECT w.id, v.version, v.files_hash AS hash FROM works w
         JOIN work_versions v ON v.work_id = w.id AND v.version = w.current_version
         WHERE w.purged_at IS NULL`,
      )
      .all() as { id: string; version: number; hash: string }[]

    // 다 쓰지 못한 업무 폴더는 커밋하지 않는다.
    const failed: string[] = []
    for (const { id, version, hash } of current) {
      const dir = join(this.dirs.works, id)
      try {
        if (folderHash(dir) === hash) continue
        const stored = readFolder(this.versionDir(id, version))
        if (hashContent(stored) !== hash) throw new Error(`버전 폴더의 내용이 바뀌었습니다: ${id} ${version}`)
        rmSync(dir, { recursive: true, force: true })
        writeFolder(dir, stored)
      } catch (error) {
        failed.push(id)
        writeTx(this.ctx, () => this.event('works.copy_failed', id, { message: String(error) }))
      }
    }

    try {
      this.commitStep(this.dirs.works, message, failed)
    } catch (error) {
      writeTx(this.ctx, () => this.event('works.git_failed', workId, { message: String(error) }))
    }
  }

  private problems(workId: string): Problem[] {
    const { current_version } = this.work(workId)
    return runProblems(this.readVersion(workId, current_version))
  }
}
