import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import {
  activationProblems, isInsidePath, jobIdSchema, MAX_ID, parseDefinition, type Problem, type Project, renameDefinition,
  usesGitWorkspace, type Validation, waitsFor, type Work, type WorkDefinition, type WorkStatus,
} from '@hub/protocol'
import { type ArtifactStore, assertNotLink, resolveInside } from '../artifacts/store.ts'
import { appendEvent } from '../db/events.ts'
import { assertLease, type Ctx, LeaseLostError, writeTx } from '../db/lease.ts'
import { ENDED_SQL, transition } from '../engine/transition.ts'
import { NotFound, Refused } from '../errors.ts'
import { renameWaiting } from '../locked.ts'
import type { WorkTokens } from '../session/tokens.ts'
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
  files_removed_at: number | null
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
  if (parsed.value.id.length > MAX_ID) problems.push({ path: 'id', message: `업무 ID는 ${MAX_ID}자까지입니다` })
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

type Commit = typeof commitAll

/** 영구 삭제하지 않은 업무의 요약 */
const SUMMARY = `SELECT id, project_id AS projectId, type, lifetime, name, status, priority, current_version AS version,
  restart_required AS restartRequired, automation_level AS automationLevel, data_policy AS dataPolicy, trashed_at AS trashedAt
  FROM works WHERE purged_at IS NULL`
/** 세션의 상태는 연결을 아는 API가 붙인다. */
export type Summary = Omit<Work, 'session'>
const toWork = (row: Omit<Summary, 'restartRequired'> & { restartRequired: number }): Summary => ({
  ...row,
  restartRequired: row.restartRequired !== 0,
})

/** 영구 삭제에서 지우지 못한 것. 파일을 막고 있는 것이 풀리면 purgeExpired가 마저 지운다. */
export interface Remaining {
  path: string
  reason: string
}

/** 휴지통에 둔 업무를 영구 삭제할 때까지의 시간. ARCHITECTURE.md 5장의 기본값이다. */
const TRASH_MS = 30 * 24 * 60 * 60 * 1000
const STILL_RUNNING = '스크립트가 아직 실행 중일 수 있습니다'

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
  private readonly tokens: WorkTokens
  private readonly commitStep: Commit
  /** works/ 폴더를 만지는 일의 줄. 한 번에 하나만 한다. 거부되지 않는다. */
  private tail: Promise<void> = Promise.resolve()
  /** 아직 커밋을 시작하지 않은 저장 */
  private unsaved: { workId?: string; message: string }[] = []
  private readonly stopping = new AbortController()
  private readonly purging = new Map<string, Promise<{ remaining: Remaining[] }>>()

  constructor(
    ctx: Ctx,
    dirs: WorkDirs,
    artifacts: ArtifactStore,
    tokens: WorkTokens,
    commit: Commit = commitAll,
  ) {
    this.ctx = ctx
    this.dirs = {
      works: resolve(dirs.works), versions: resolve(dirs.versions), workspaces: resolve(dirs.workspaces), jobs: resolve(dirs.jobs),
    }
    this.artifacts = artifacts
    this.tokens = tokens
    this.commitStep = commit
  }

  projects(): Project[] {
    return this.ctx.db.prepare('SELECT id, name FROM projects ORDER BY id').all() as Project[]
  }

  createProject({ id, name }: Project): void {
    writeTx(this.ctx, () => {
      if (this.ctx.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(id)) throw new Refused(`이미 있는 프로젝트입니다: ${id}`)
      this.ctx.db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run(id, name)
      appendEvent(this.ctx.db, { type: 'projects.created', payload: { id } }, this.ctx.clock.now())
    })
  }

  /** 휴지통의 것을 포함한 업무 목록 */
  list(): Summary[] {
    return (this.ctx.db.prepare(`${SUMMARY} ORDER BY priority DESC, id`).all() as Parameters<typeof toWork>[0][]).map(toWork)
  }

  /** 없거나 영구 삭제했으면 NotFound */
  summary(workId: string): Summary {
    this.work(workId)
    return toWork(this.ctx.db.prepare(`${SUMMARY} AND id = ?`).get(workId) as Parameters<typeof toWork>[0])
  }

  /** 새 버전부터 */
  versions(workId: string): { version: number; current: boolean }[] {
    const { current_version } = this.work(workId)
    const all = this.ctx.db.prepare('SELECT version FROM work_versions WHERE work_id = ? ORDER BY version DESC').pluck().all(workId)
    return (all as number[]).map((version) => ({ version, current: version === current_version }))
  }

  /** 영구 삭제한 업무의 id면 NotFound. 아직 없는 id는 괜찮다. */
  assertNotPurged(workId: string): void {
    if (this.row(workId)) this.work(workId)
  }

  /** 영구 삭제를 부를 수 있는 업무인지. 영구 삭제했어도 지우지 못한 파일이 남았으면 다시 부를 수 있다. 아니면 NotFound */
  assertPurgeable(workId: string): void {
    const work = this.row(workId)
    if (!work || (work.purged_at !== null && work.files_removed_at !== null)) this.work(workId)
  }

  /** 정의의 id가 workId와 다르면 그 문제 */
  definitionIdProblem(yaml: string, workId: string): Problem[] {
    const parsed = parseDefinition(yaml)
    return !parsed.ok || parsed.value.id === workId ? [] : [{ path: 'id', message: '업무 ID는 바꿀 수 없습니다' }]
  }

  /** 저장한 그대로의 정의와 파일. 이 버전이 해석하지 못하는 정의도 읽는다. 그래야 고칠 수 있다. */
  read(workId: string, version: number): { yaml: string; files: WorkFiles } {
    this.work(workId)
    const hash = this.ctx.db
      .prepare('SELECT files_hash FROM work_versions WHERE work_id = ? AND version = ?')
      .pluck()
      .get(workId, version)
    if (hash === undefined) throw new NotFound(`없는 버전입니다: ${workId} ${version}`)
    const dir = this.versionDir(workId, version)
    if (!existsSync(dir)) throw new Refused(`버전 폴더가 없습니다: ${workId} ${version}`)
    const stored = readFolder(dir)
    if (hashContent(stored) !== hash) throw new Refused(`버전 폴더의 내용이 바뀌었습니다: ${workId} ${version}`)
    return stored
  }

  /** 저장하지 않고 검사한다. problems는 저장할 수 없는 것, activation은 저장은 되지만 실행할 수 없는 것이다. */
  validate(yaml: string, files: WorkFiles): Validation {
    try {
      const content = check(yaml, files)
      const project = this.projectProblem(content.def.project)
      return { problems: project ? [{ path: 'project', message: project }] : [], activation: runProblems(content) }
    } catch (error) {
      if (!(error instanceof InvalidDefinition)) throw error
      return { problems: error.problems, activation: [] }
    }
  }

  /** 현재 버전을 id와 이름만 바꾼 내용. 저장한 정의를 쓸 수 없으면 InvalidDefinition */
  copyOf(workId: string, id: string, name: string): { yaml: string; files: WorkFiles } {
    const { yaml, files } = this.readVersion(workId, this.work(workId).current_version)
    return { yaml: renameDefinition(yaml, id, name), files }
  }

  setPriority(workId: string, priority: number): void {
    writeTx(this.ctx, () => {
      this.work(workId)
      this.ctx.db.prepare('UPDATE works SET priority = ? WHERE id = ?').run(priority, workId)
      this.event('works.priority', workId, { priority })
    })
  }

  /** 이 업무가 끝나기를 기다리는(work_done) 업무. 휴지통의 것은 뺀다. */
  waitingFor(workId: string): { id: string; name: string }[] {
    const others = this.ctx.db
      .prepare(
        `SELECT w.id, w.name, v.definition FROM works w JOIN work_versions v ON v.work_id = w.id AND v.version = w.current_version
         WHERE w.purged_at IS NULL AND w.status <> 'trashed' AND w.id <> ? ORDER BY w.id`,
      )
      .all(workId) as { id: string; name: string; definition: string }[]
    return others.filter((w) => waitsFor(w.definition, workId)).map(({ id, name }) => ({ id, name }))
  }

  /** 일시정지한 업무를 다시 켠다. */
  resume(workId: string): void {
    if (this.work(workId).status !== 'paused') throw new Refused(`일시정지한 업무가 아닙니다: ${workId}`)
    this.setStatus(workId, 'active')
  }

  /** 업무가 쓸 수 없는 프로젝트면 그 이유. 등록한 것만 받아 오타로 프로젝트가 늘지 않게 한다. */
  private projectProblem(projectId: string): string | undefined {
    if (this.ctx.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) return undefined
    return `등록되지 않은 프로젝트입니다: ${projectId}`
  }

  private assertProject(projectId: string): void {
    const problem = this.projectProblem(projectId)
    if (problem) throw new Refused(problem)
  }

  create(yaml: string, files: WorkFiles): { workId: string; version: number } {
    const content = check(yaml, files)
    const { def } = content
    const taken = () => {
      if (this.row(def.id)) throw new Refused(`이미 쓴 업무 ID입니다: ${def.id}`)
    }
    taken()

    const verify = () => {
      taken()
      this.assertProject(def.project)
    }

    // 저장할 때도 다시 확인한다. 여기서도 보는 것은 거절할 업무의 빈 버전 폴더를 남기지 않기 위해서다.
    this.assertProject(def.project)
    this.saveVersion(content, 1, verify, () => {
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

    const verify = () => {
      editable()
      this.assertProject(def.project)
    }

    this.assertProject(def.project)
    this.saveVersion(content, version, verify, () => {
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
    if (problems.length === 0) this.tokens.during(workId, () => transition(this.ctx, 'work', workId, 'active'))
    return problems
  }

  setStatus(workId: string, to: 'active' | 'paused' | 'archived' | 'trashed'): void {
    this.work(workId)
    if (to === 'active') {
      const problems = this.activate(workId)
      if (problems.length > 0) throw new InvalidDefinition(problems)
      return
    }
    const { db } = this.ctx
    const write = () => {
      if (to === 'archived') {
        // 모르는 상태도 진행 중으로 본다.
        const open = db
          .prepare(`SELECT 1 FROM runs WHERE work_id = ? AND status NOT IN ${ENDED_SQL}`)
          .get(workId)
        if (open) throw new Refused(`진행 중인 실행이 있어 보관할 수 없습니다: ${workId}`)
      }
      if (to === 'trashed') {
        const waiting = this.waitingFor(workId).map((w) => w.id)
        if (waiting.length > 0) throw new Refused(`이 업무를 기다리는 업무가 있어 삭제할 수 없습니다: ${waiting.join(', ')}`)
      }
      transition(this.ctx, 'work', workId, to)
    }
    // 토큰을 그대로 두는 일시정지는 토큰 파일 때문에 거절되면 안 된다.
    if (to === 'paused') writeTx(this.ctx, write)
    else this.tokens.during(workId, write)
  }

  /** 휴지통의 업무는 지우기 전 상태로, 보관한 업무는 검사를 거쳐 활성으로 되돌린다. */
  restore(workId: string): void {
    const { status, trashed_from } = this.work(workId)
    if (status === 'archived') return this.setStatus(workId, 'active')
    if (status !== 'trashed') throw new Refused(`휴지통에 있거나 보관한 업무가 아닙니다: ${workId}`)
    writeTx(this.ctx, () => transition(this.ctx, 'work', workId, trashed_from!))
  }

  /** 뒤에서 하던 works/ 복사와 커밋이 모두 끝날 때까지 기다린다. 기다리는 동안 더해진 것도 기다린다. 거부되지 않는다. */
  async settled(): Promise<void> {
    let seen: Promise<void>
    do {
      seen = this.tail
      await seen
    } while (seen !== this.tail)
  }

  /** Hub가 뜰 때 한 번 부른다. 앞의 Hub가 복사나 커밋을 못 했거나 도중에 꺼진 것을 마저 한다. 거부되지 않는다. */
  reconcile(): Promise<void> {
    this.publish(undefined, 'work: Hub 시작')
    return this.settled()
  }

  /** 하던 영구 삭제와 커밋이 끝날 때까지 기다린다. git의 잠금이 오래되기를 기다리던 커밋은 그만둔다. purgeExpired는 다음 업무로 넘어가지 않는다. 거부되지 않는다. */
  async stop(): Promise<void> {
    this.stopping.abort()
    await Promise.allSettled(this.purging.values())
    await this.settled()
  }

  /**
   * 행과 외부 반영, 이벤트 기록은 남긴다. 스크립트가 돌 수 있으면 아무것도 지우지 않고 Refused다.
   * 지우지 못한 파일은 remaining으로 돌려주고, 다시 부르면 마저 지운다. 같은 업무를 동시에 부르면 한 번만 한다.
   */
  purge(workId: string): Promise<{ remaining: Remaining[] }> {
    const running = this.purging.get(workId) ?? this.purgeOnce(workId).finally(() => this.purging.delete(workId))
    this.purging.set(workId, running)
    return running
  }

  /** 휴지통에서 30일이 지난 업무를 영구 삭제하고, 앞에서 지우지 못한 파일을 마저 지운다. */
  async purgeExpired(): Promise<void> {
    const { db, clock } = this.ctx
    const due = `((purged_at IS NULL AND status = 'trashed' AND trashed_at <= ?) OR (purged_at IS NOT NULL AND files_removed_at IS NULL))`
    const ids = db.prepare(`SELECT id FROM works WHERE ${due} ORDER BY trashed_at, id`).pluck().all(clock.now() - TRASH_MS) as string[]
    const errors: unknown[] = []
    for (const id of ids) {
      if (this.stopping.signal.aborted) break
      // 앞 업무를 지우는 사이에 복원했거나 다시 버렸을 수 있다.
      if (!db.prepare(`SELECT 1 FROM works WHERE id = ? AND ${due}`).get(id, clock.now() - TRASH_MS)) continue
      try {
        await this.purge(id)
      } catch (error) {
        if (error instanceof LeaseLostError) throw error
        // 스크립트가 돌 수 있어 거절한 것은 works.purge_failed로 남았다. 다음에 다시 한다.
        if (!(error instanceof Refused)) errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, `업무 ${errors.length}건을 영구 삭제하지 못했습니다`)
  }

  private async purgeOnce(workId: string): Promise<{ remaining: Remaining[] }> {
    const work = this.row(workId)
    if (!work) throw new NotFound(`업무가 없습니다: ${workId}`)
    if (work.purged_at === null && work.status !== 'trashed') throw new Refused(`휴지통에 있는 업무만 영구 삭제할 수 있습니다: ${workId}`)
    const { db, clock } = this.ctx

    const jobs = db
      .prepare('SELECT j.id, j.state FROM jobs j JOIN steps s ON s.id = j.step_id JOIN runs r ON r.id = s.run_id WHERE r.work_id = ? ORDER BY j.rowid')
      .all(workId) as { id: string; state: string }[]
    // 도는 스크립트의 파일을 지우지 않는다. 모르는 상태도 도는 것으로 본다.
    const busy = jobs.filter(({ state }) => state !== 'exited' && state !== 'unknown').map(({ id }) => join(this.dirs.jobs, id))
    if (busy.length > 0) {
      for (const path of busy) this.purgeFailed(workId, { path, reason: STILL_RUNNING })
      throw new Refused(`스크립트가 아직 실행 중일 수 있어 지우지 않았습니다. 끝난 뒤 다시 영구 삭제하세요: ${busy.join(', ')}`)
    }

    // 표시를 먼저 남겨야 도중에 꺼져도 지운 파일을 쓰려는 일이 없다. 여기까지는 await가 없어 위에서 확인한 것이 그대로다.
    if (work.purged_at === null) {
      writeTx(this.ctx, () => {
        db.prepare('UPDATE works SET purged_at = ? WHERE id = ?').run(clock.now(), workId)
        db.prepare(`UPDATE work_versions SET definition = '' WHERE work_id = ?`).run(workId)
        db.prepare(`UPDATE messages SET body = '' WHERE work_id = ?`).run(workId)
        // 질문과 답은 대화이고 도구 승인에는 명령이 있다. 누가 언제 정했는지는 남긴다.
        db.prepare(`UPDATE approvals SET payload = NULL, reason = NULL WHERE work_id = ? AND kind IN ('decision', 'tool')`).run(workId)
        db.prepare('DELETE FROM work_tokens WHERE work_id = ?').run(workId)
        // 사용량은 내용이 없는 숫자라 남긴다.
        db.prepare('DELETE FROM tool_calls WHERE work_id = ?').run(workId)
        db.prepare('DELETE FROM subagent_runs WHERE work_id = ?').run(workId)
        db.prepare('UPDATE runs SET request = NULL WHERE work_id = ?').run(workId)
        db.prepare('UPDATE steps SET result = NULL, feedback = NULL WHERE run_id IN (SELECT id FROM runs WHERE work_id = ?)').run(workId)
        db.prepare(`UPDATE artifacts SET path = '' WHERE run_id IN (SELECT id FROM runs WHERE work_id = ?)`).run(workId)
        db.prepare(
          'UPDATE jobs SET log_path = NULL WHERE step_id IN (SELECT s.id FROM steps s JOIN runs r ON r.id = s.run_id WHERE r.work_id = ?)',
        ).run(workId)
        this.event('works.purged', workId)
      })
    }

    const remaining: Remaining[] = []
    const attempt = async (path: string, remove: () => void | Promise<void>) => {
      // 앞의 삭제를 기다리는 사이에 다른 Hub가 이어받았을 수 있다.
      assertLease(this.ctx)
      try {
        await remove()
      } catch (error) {
        const left = { path, reason: String(error) }
        remaining.push(left)
        this.purgeFailed(workId, left)
      }
    }
    // rm은 링크와 junction을 따라가지 않고 링크만 지운다.
    const removeDir = (path: string) => attempt(path, () => rm(path, { recursive: true, force: true }))
    await removeDir(join(this.dirs.versions, workId))
    await this.inTurn(() => removeDir(join(this.dirs.works, workId)))
    this.publish(workId, `work: ${workId} 삭제`)
    await removeDir(join(this.dirs.workspaces, workId))
    await removeDir(this.tokens.folder(workId))
    for (const { id } of jobs) {
      const path = join(this.dirs.jobs, id)
      await attempt(path, () => {
        // 폴더 이름이 아닌 id면 다른 폴더를 지울 수 있다.
        jobIdSchema.parse(id)
        return rm(path, { recursive: true, force: true })
      })
    }

    // 영구 삭제하지 않은 다른 업무가 같은 내용을 쓰면 남긴다.
    const unused = `NOT EXISTS (
      SELECT 1 FROM artifacts o JOIN runs x ON x.id = o.run_id JOIN works w ON w.id = x.work_id
      WHERE o.sha256 = a.sha256 AND w.id <> r.work_id AND w.purged_at IS NULL)`
    const copies = db
      .prepare(`SELECT DISTINCT a.sha256 FROM artifacts a JOIN runs r ON r.id = a.run_id WHERE r.work_id = ? AND ${unused}`)
      .pluck()
      .all(workId) as string[]
    const stillUnused = db.prepare(`SELECT 1 FROM artifacts a JOIN runs r ON r.id = a.run_id WHERE r.work_id = ? AND a.sha256 = ? AND ${unused}`)
    for (const sha256 of copies) {
      await setImmediate()
      // 확인과 삭제 사이에 await가 없어야 한다. 그사이 다른 업무가 같은 내용을 보관하면 그 사본을 지우게 된다.
      await attempt(this.artifacts.pathOf(sha256), () => {
        if (stillUnused.get(workId, sha256)) this.artifacts.remove(sha256)
      })
    }

    if (remaining.length === 0) {
      writeTx(this.ctx, () => db.prepare('UPDATE works SET files_removed_at = ? WHERE id = ?').run(clock.now(), workId))
    }
    return { remaining }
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

  /** 같은 경로를 같은 이유로 지우지 못하면 한 번만 남긴다. 풀릴 때까지 되풀이해 시도하기 때문이다. */
  private purgeFailed(workId: string, { path, reason }: Remaining): void {
    writeTx(this.ctx, () => {
      const known = this.ctx.db
        .prepare(
          `SELECT 1 FROM events WHERE work_id = ? AND type = 'works.purge_failed'
             AND json_extract(payload, '$.path') = ? AND json_extract(payload, '$.message') = ?`,
        )
        .get(workId, path, reason)
      if (!known) this.event('works.purge_failed', workId, { path, message: reason })
    })
  }

  private event(type: string, workId: string | undefined, payload?: unknown): void {
    appendEvent(this.ctx.db, { type, workId, payload }, this.ctx.clock.now())
  }

  /** 저장한 뒤 바뀌지 않았는지 확인하고 읽는다. */
  private readVersion(workId: string, version: number): Content {
    const stored = this.read(workId, version)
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
      // agent 단계가 생겼을 수 있다.
      this.tokens.during(workId, () => {
        verify()
        assertNotLink(parent)
        const final = join(parent, String(version))
        rmSync(final, { recursive: true, force: true })
        renameWaiting(temp, final)
        save()
        this.ctx.db
          .prepare('INSERT INTO work_versions (work_id, version, definition, files_hash) VALUES (?, ?, ?, ?)')
          .run(workId, version, content.yaml, hashContent(content))
      })
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }

  /** works/ 폴더를 만지는 일을 앞의 것이 끝난 뒤에 한다. */
  private inTurn<T>(job: () => Promise<T>): Promise<T> {
    const done = this.tail.then(job)
    this.tail = done.then(() => {}, () => {})
    return done
  }

  /** works/ 복사와 커밋을 줄에 넣고 기다리지 않는다. 아직 시작하지 않은 커밋이 있으면 거기에 함께 넣는다. */
  private publish(workId: string | undefined, message: string): void {
    this.unsaved.push({ workId, message })
    if (this.unsaved.length === 1) void this.inTurn(() => this.commitUnsaved())
  }

  /** 줄에서 차례가 됐을 때의 현재 버전을 커밋한다. 실패해도 저장은 유효하므로 던지지 않고 남긴다. */
  private async commitUnsaved(): Promise<void> {
    const saved = this.unsaved
    this.unsaved = []
    try {
      // 저장한 뒤 다른 Hub가 이어받았으면 works/를 건드리지 않는다.
      assertLease(this.ctx)
      const failed = this.copyCurrent()
      try {
        await this.commitStep(this.dirs.works, saved.map((s) => s.message).join('\n'), failed, this.stopping.signal)
      } catch (error) {
        writeTx(this.ctx, () => {
          for (const workId of new Set(saved.map((s) => s.workId))) this.event('works.git_failed', workId, { message: String(error) })
        })
      }
    } catch (error) {
      // 기다리지 않고 DB를 닫았으면 Hub가 꺼진 것과 같다. 다음 저장이 맞춘다.
      if (this.ctx.db.open) (this.ctx.log ?? console.error)('업무 폴더를 커밋하지 못했습니다', error)
    }
  }

  /**
   * works/<id>를 현재 버전과 맞추고, 쓰지 못한 업무를 돌려준다. 그 폴더는 커밋하지 않는다.
   * 방금 저장한 업무뿐 아니라, 앞에서 쓰지 못했거나 도중에 꺼져 어긋난 업무도 다시 쓴다.
   */
  private copyCurrent(): string[] {
    const current = this.ctx.db
      .prepare(
        `SELECT w.id, v.version, v.files_hash AS hash FROM works w
         JOIN work_versions v ON v.work_id = w.id AND v.version = w.current_version
         WHERE w.purged_at IS NULL`,
      )
      .all() as { id: string; version: number; hash: string }[]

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
    return failed
  }

  private problems(workId: string): Problem[] {
    const { current_version } = this.work(workId)
    return runProblems(this.readVersion(workId, current_version))
  }
}
