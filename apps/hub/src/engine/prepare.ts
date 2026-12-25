import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { WorkDefinition } from '@hub/protocol'
import { resolveInside } from '../artifacts/store.ts'
import { appendEvent } from '../db/events.ts'
import { type Ctx, writeTx } from '../db/lease.ts'
import type { Deps, RunRow } from './steps/handler.ts'
import { transition } from './transition.ts'

interface CopiedFile {
  /** '/'로 구분한 상대 경로 */
  path: string
  size: number
  sha256: string
}

/** 원본의 문제. 실행을 실패로 끝낸다. 대상 쪽 문제(디스크 부족 등)는 그대로 던져 다음 tick에 다시 한다. */
class InputError extends Error {}

async function reading<T>(path: string, work: Promise<T>): Promise<T> {
  try {
    return await work
  } catch (error) {
    throw new InputError(`입력을 읽을 수 없습니다: ${path} (${(error as Error).message})`)
  }
}

async function copyFile(from: string, to: string): Promise<Omit<CopiedFile, 'path'>> {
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
async function listTree(from: string): Promise<Tree> {
  const tree: Tree = { from, dirs: [], files: [], skipped: [] }
  const walk = async (rel: string) => {
    tree.dirs.push(rel)
    const names = await reading(join(from, rel), readdir(join(from, rel)))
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

async function copyTree({ from, dirs, files }: Tree, to: string): Promise<CopiedFile[]> {
  for (const dir of dirs) await mkdir(join(to, dir), { recursive: true })
  const copied: CopiedFile[] = []
  for (const path of files) copied.push({ path, ...(await copyFile(join(from, path), join(to, path))) })
  return copied
}

/** Windows와 Office가 스스로 만드는 파일. 이것만 있으면 자료가 없는 것이다. */
const isSystemFile = (path: string): boolean => /^(desktop\.ini|thumbs\.db|~\$.*)$/i.test(path.split('/').at(-1)!)

/** 둘 다 실제 경로여야 한다. path.relative는 Windows에서 대소문자를 구분하지 않는다. */
function contains(folder: string, path: string): boolean {
  const rel = relative(folder, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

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

/** 실행 폴더를 준비한 적이 있는가 */
export function isPrepared({ db }: Ctx, runId: string): boolean {
  return db.prepare(`SELECT 1 FROM events WHERE run_id = ? AND type = 'runs.prepared'`).get(runId) !== undefined
}

/**
 * 실행 폴더를 만들고 running으로 바꾼다. 원본에 문제가 있으면 failed로 끝낸다.
 * 준비하기 전에 확인(needs_check)을 거쳐 이미 running인 실행도 받는다.
 * 임시 폴더에 모두 복사한 뒤 상태와 함께 바꾸므로, 도중에 꺼지면 queued에서 처음부터 다시 한다.
 */
export async function prepareRun(deps: Deps, run: RunRow, def: WorkDefinition): Promise<void> {
  const { ctx, works } = deps
  const final = runDir(deps, run)
  const parent = join(final, '..')
  const prefix = `.tmp-${run.id}-`
  // lease 번호를 넣어 이전 Hub의 복사와 섞이지 않게 한다.
  const temp = join(parent, `${prefix}${ctx.lease.epoch}`)
  /** 복사하는 사이에 취소하거나 일시정지했으면 false */
  const waiting = () =>
    ctx.db
      .prepare(`SELECT 1 FROM runs r JOIN works w ON w.id = r.work_id WHERE r.id = ? AND r.status = ? AND w.status = 'active'`)
      .get(run.id, run.status) !== undefined

  const start = () => {
    if (run.status === 'queued') transition(ctx, 'run', run.id, 'running')
  }

  try {
    await rm(temp, { recursive: true, force: true })
    await mkdir(parent, { recursive: true })
    // 임시 폴더를 만들기 전에 목록을 모두 만든다. 겹침 검사가 알아보지 못한 이름으로 작업 공간을 읽어도 복사가 끝난다.
    const sources: { id: string; path: string; tree: Tree }[] = []
    for (const { id, path } of def.inputs) {
      await assertOutsideWorkspace(path, deps.workspaceRoot, join(parent, '..'))
      const tree = await listTree(path)
      if (tree.files.every(isSystemFile)) throw new InputError(`입력 폴더에 파일이 없습니다: ${path}`)
      sources.push({ id, path, tree })
    }

    for (const name of ['in', 'out', 'templates']) await mkdir(join(temp, name), { recursive: true })
    const inputs: { id: string; path: string; files: CopiedFile[]; skipped: string[] }[] = []
    for (const { id, path, tree } of sources) {
      inputs.push({ id, path, files: await copyTree(tree, join(temp, 'in', id)), skipped: tree.skipped })
    }
    const templates = join(works.versionDir(run.work_id, run.version), 'templates')
    if (existsSync(templates)) await copyTree(await listTree(templates), join(temp, 'templates'))

    writeTx(ctx, () => {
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
  } catch (error) {
    if (!(error instanceof InputError)) throw error
    writeTx(ctx, () => {
      if (!waiting()) return
      start()
      transition(ctx, 'run', run.id, 'failed', { reason: error.message })
    })
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
