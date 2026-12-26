import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import type { WorkDefinition } from '@hub/protocol'
import { contains, resolveInside } from '../artifacts/store.ts'
import { appendEvent } from '../db/events.ts'
import { assertLease, type Ctx, LeaseLostError, writeTx } from '../db/lease.ts'
import { isLockedRename, LOCK_RETRIES, LOCK_RETRY_MS } from '../locked.ts'
import type { Deps, RunRow } from './steps/handler.ts'
import { ENDED_SQL, transition } from './transition.ts'

interface CopiedFile {
  /** '/'로 구분한 상대 경로 */
  path: string
  size: number
  sha256: string
}

/** 원본의 문제. 실행을 실패로 끝낸다. 대상 쪽 문제(디스크 부족 등)는 그대로 던져 다음 tick에 다시 한다. */
class InputError extends Error {}

/** 복사하는 사이에 취소하거나 일시정지했거나, Hub가 멈추라고 했다. 오류가 아니다. */
class Stopped extends Error {}
/** 더 복사해도 되는지 확인하고, 안 되면 던진다. */
type Guard = () => void

async function reading<T>(path: string, work: Promise<T>): Promise<T> {
  try {
    return await work
  } catch (error) {
    throw new InputError(`입력을 읽을 수 없습니다: ${path} (${(error as Error).message})`)
  }
}

async function copyFile(from: string, to: string, guard: Guard): Promise<Omit<CopiedFile, 'path'>> {
  const source = await reading(from, open(from, 'r'))
  try {
    const { atime, mtime } = await reading(from, source.stat())
    const target = await open(to, 'wx')
    try {
      const hash = createHash('sha256')
      const buffer = Buffer.allocUnsafe(1024 * 1024)
      let size = 0
      for (;;) {
        const { bytesRead } = await reading(from, source.read(buffer, 0, buffer.length))
        if (bytesRead === 0) break
        guard()
        const chunk = buffer.subarray(0, bytesRead)
        hash.update(chunk)
        size += bytesRead
        await target.writeFile(chunk)
      }
      await target.utimes(atime, mtime)
      return { size, sha256: hash.digest('hex') }
    } finally {
      await target.close()
    }
  } finally {
    await source.close()
  }
}

/** 복사할 것. 경로는 모두 '/'로 구분한 상대 경로이고 상위 폴더가 먼저다. */
interface Tree {
  from: string
  dirs: string[]
  files: string[]
  skipped: string[]
}

/** 폴더 안의 링크와 junction은 복사하지 않고 skipped에 적는다. */
async function listTree(from: string, guard: Guard): Promise<Tree> {
  const tree: Tree = { from, dirs: [], files: [], skipped: [] }
  const walk = async (rel: string) => {
    tree.dirs.push(rel)
    const names = await reading(join(from, rel), readdir(join(from, rel)))
    guard()
    for (const name of names.sort()) {
      const path = rel === '' ? name : `${rel}/${name}`
      const full = join(from, path)
      // readdir의 종류는 클라우드 동기화 파일도 링크로 볼 수 있어 lstat을 쓴다.
      const stat = await reading(full, lstat(full))
      if (stat.isSymbolicLink()) tree.skipped.push(path)
      else if (stat.isDirectory()) await walk(path)
      else tree.files.push(path)
    }
  }
  await walk('')
  return tree
}

/** to를 새로 만든다. 상위 폴더는 만들지 않는다. 그래서 복사하는 사이에 지운 폴더를 되살리지 않고 오류로 끝난다. */
async function copyTree({ from, dirs, files }: Tree, to: string, guard: Guard): Promise<CopiedFile[]> {
  for (const dir of dirs) {
    guard()
    await mkdir(join(to, dir))
  }
  const copied: CopiedFile[] = []
  for (const path of files) {
    guard()
    copied.push({ path, ...(await copyFile(join(from, path), join(to, path), guard)) })
  }
  return copied
}

/** Windows와 Office가 스스로 만드는 파일. 이것만 있으면 자료가 없는 것이다. */
const isSystemFile = (path: string): boolean => /^(desktop\.ini|thumbs\.db|~\$.*)$/i.test(path.split('/').at(-1)!)

/** 작업 공간을 품은 입력은 복사가 자기 사본을 다시 복사해 끝나지 않는다. 자기 업무의 폴더도 입력으로 받지 않는다. */
async function assertOutsideWorkspace(input: string, workspaceRoot: string, workDir: string): Promise<void> {
  const source = await reading(input, realpath(input))
  if (contains(source, await realpath(workspaceRoot)) || contains(await realpath(workDir), source)) {
    throw new InputError(`작업 공간과 겹치는 폴더는 입력으로 쓸 수 없습니다: ${input} (작업 공간 ${workspaceRoot})`)
  }
}

export function runDir(deps: Deps, run: Pick<RunRow, 'id' | 'work_id'>): string {
  return resolveInside(deps.workspaceRoot, `${run.work_id}/runs/${run.id}`)
}

const tempPrefix = (runId: string): string => `.tmp-${runId}-`

/** 링크와 junction이 아닌 실제 폴더인가 */
async function isRealDir(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * 복사하다 꺼진 뒤에 끝난 실행의 임시 폴더를 지운다. 끝나지 않은 실행의 것은 다시 준비할 때 지운다.
 * 이 Hub의 lease 번호가 붙은 것은 아직 복사하는 중일 수 있어 두고, 그 복사가 스스로 지운다.
 * 앞의 Hub가 아직 떠 있어도 lease를 잃어 더 쓰지 않으므로, 앞 번호의 것은 지워도 된다.
 * 하나를 지우지 못해도 나머지를 지우고, 모두 본 뒤 던진다. stop 뒤에는 다음 폴더로 넘어가지 않는다.
 */
export async function removeLeftovers(ctx: Ctx, workspaceRoot: string, stop: AbortSignal): Promise<void> {
  const works = ctx.db.prepare('SELECT id FROM works WHERE purged_at IS NULL ORDER BY id').pluck().all() as string[]
  const ended = ctx.db.prepare(`SELECT id FROM runs WHERE work_id = ? AND status IN ${ENDED_SQL}`).pluck()
  const errors: unknown[] = []
  for (const workId of works) {
    if (stop.aborted) break
    try {
      const workDir = join(workspaceRoot, workId)
      const runs = join(workDir, 'runs')
      if (!(await isRealDir(workDir)) || !(await isRealDir(runs))) continue
      const names = (await readdir(runs)).filter((name) => name.startsWith('.tmp-'))
      if (names.length === 0) continue
      const prefixes = new Set((ended.all(workId) as string[]).map(tempPrefix))
      for (const name of names) {
        if (stop.aborted) break
        const at = name.lastIndexOf('-') + 1
        const epoch = name.slice(at)
        if (!prefixes.has(name.slice(0, at)) || !/^\d+$/.test(epoch) || Number(epoch) >= ctx.lease.epoch) continue
        try {
          if (!(await isRealDir(join(runs, name)))) continue
          // 앞의 삭제를 기다리는 사이에 다른 Hub가 이어받았을 수 있다.
          assertLease(ctx)
          await rm(join(runs, name), { recursive: true, force: true })
        } catch (error) {
          if (error instanceof LeaseLostError) throw error
          errors.push(error)
        }
      }
    } catch (error) {
      if (error instanceof LeaseLostError) throw error
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, `임시 폴더 ${errors.length}건을 지우지 못했습니다`)
}

/** 실행 폴더를 준비한 적이 있는가 */
export function isPrepared({ db }: Ctx, runId: string): boolean {
  return db.prepare(`SELECT 1 FROM events WHERE run_id = ? AND type = 'runs.prepared'`).get(runId) !== undefined
}

/**
 * 실행 폴더를 만들고 running으로 바꾼다. 원본에 문제가 있으면 failed로 끝낸다.
 * 준비하기 전에 확인(needs_check)을 거쳐 이미 running인 실행도 받는다.
 * 임시 폴더에 모두 복사한 뒤 상태와 함께 바꾸므로, 도중에 꺼지면 queued에서 처음부터 다시 한다.
 * 다른 업무와 함께 돌 수 있다. 취소, 일시정지, lease를 잃은 것, stop은 파일마다, 큰 파일은 1 MiB마다 확인해 멈춘다.
 * stop 뒤에는 DB가 닫혔을 수 있어 읽지도 쓰지도 않는다.
 */
export async function prepareRun(deps: Deps, run: RunRow, def: WorkDefinition, stop: AbortSignal): Promise<void> {
  const { ctx } = deps
  // lease 번호를 넣어 이전 Hub의 복사와 섞이지 않게 한다.
  const temp = join(runDir(deps, run), '..', `${tempPrefix(run.id)}${ctx.lease.epoch}`)
  try {
    await copyAndStart(deps, run, def, stop, temp)
  } catch (error) {
    // 준비하지 못한 이유가 더 중요하다.
    await removeTemp(temp).catch((left: unknown) => (ctx.log ?? console.error)(`임시 폴더를 지우지 못했습니다: ${temp}`, left))
    throw error
  }
  await removeTemp(temp)
}

/** 다른 프로그램이 잠깐 열고 있으면 모두 0.3초까지 다시 한다. */
const removeTemp = (temp: string): Promise<void> => rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })

async function copyAndStart(deps: Deps, run: RunRow, def: WorkDefinition, stop: AbortSignal, temp: string): Promise<void> {
  const { ctx, works } = deps
  const final = runDir(deps, run)
  const parent = join(final, '..')
  const prefix = tempPrefix(run.id)
  /** 복사하는 사이에 취소하거나 일시정지했으면 false */
  const waiting = () =>
    ctx.db
      .prepare(`SELECT 1 FROM runs r JOIN works w ON w.id = r.work_id WHERE r.id = ? AND r.status = ? AND w.status = 'active'`)
      .get(run.id, run.status) !== undefined

  const guard: Guard = () => {
    if (stop.aborted) throw new Stopped()
    assertLease(ctx)
    if (!waiting()) throw new Stopped()
  }
  const start = () => {
    if (run.status === 'queued') transition(ctx, 'run', run.id, 'running')
  }

  try {
    await removeTemp(temp)
    // 상위 폴더까지 만드는 것은 확인한 바로 뒤에 동기로만 한다. 그래야 영구 삭제한 업무의 폴더를 다시 만들지 않는다.
    guard()
    mkdirSync(parent, { recursive: true })
    // 임시 폴더를 만들기 전에 목록을 모두 만든다. 겹침 검사가 알아보지 못한 이름으로 작업 공간을 읽어도 복사가 끝난다.
    const sources: { id: string; path: string; tree: Tree }[] = []
    for (const { id, path } of def.inputs) {
      await assertOutsideWorkspace(path, deps.workspaceRoot, join(parent, '..'))
      const tree = await listTree(path, guard)
      if (tree.files.every(isSystemFile)) throw new InputError(`입력 폴더에 파일이 없습니다: ${path}`)
      sources.push({ id, path, tree })
    }

    guard()
    mkdirSync(temp, { recursive: true })
    for (const name of ['in', 'out']) await mkdir(join(temp, name))
    const inputs: { id: string; path: string; files: CopiedFile[]; skipped: string[] }[] = []
    for (const { id, path, tree } of sources) {
      inputs.push({ id, path, files: await copyTree(tree, join(temp, 'in', id), guard), skipped: tree.skipped })
    }
    guard()
    const templates = join(works.versionDir(run.work_id, run.version), 'templates')
    if (existsSync(templates)) await copyTree(await listTree(templates, guard), join(temp, 'templates'), guard)
    else await mkdir(join(temp, 'templates'))

    const save = () => writeTx(ctx, () => {
      if (!waiting()) return
      mkdirSync(parent, { recursive: true })
      rmSync(final, { recursive: true, force: true })
      renameSync(temp, final)
      for (const name of readdirSync(parent)) {
        if (name.startsWith(prefix)) rmSync(join(parent, name), { recursive: true, force: true })
      }
      appendEvent(ctx.db, { type: 'runs.prepared', workId: run.work_id, runId: run.id, payload: { inputs } }, ctx.clock.now())
      start()
    })
    for (let left = LOCK_RETRIES; ; left--) {
      guard()
      try {
        save()
        break
      } catch (error) {
        // 모두 다시 복사하지 않게 잠깐 기다린다. 이름을 바꾸지 못한 트랜잭션은 되돌려져 아무것도 저장하지 않았다.
        if (left === 0 || !isLockedRename(error)) throw error
      }
      await setTimeout(LOCK_RETRY_MS)
    }
  } catch (error) {
    if (error instanceof Stopped || stop.aborted) return
    if (!(error instanceof InputError)) {
      assertLease(ctx)
      // 그사이 취소하고 영구 삭제했으면 복사하던 폴더가 없어 나는 오류다.
      if (!waiting()) return
      throw error
    }
    writeTx(ctx, () => {
      if (!waiting()) return
      start()
      transition(ctx, 'run', run.id, 'failed', { reason: error.message })
    })
  }
}
