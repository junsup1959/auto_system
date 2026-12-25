import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { constants, copyFile, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, parse, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { EffectState } from '@hub/protocol'
import { appendEvent } from '../db/events.ts'
import { type Ctx, writeTx } from '../db/lease.ts'
import { isKnownStatus, transition } from '../engine/transition.ts'

export interface Publish {
  runId: string
  stepId: string
  stepKey: string
  /** targets에 등록한 이름 */
  target: string
  dir: string
  name: string
  sha256: string
  /** 보관한 사본의 경로 */
  source: string
}

export type PublishResult = { state: 'done'; path: string } | { state: 'failed' | 'needs_check'; reason: string }

interface EffectRow {
  state: EffectState
  planned_path: string
  result: string
}

/** 저장할 경로에서 본 것. unreachable은 파일이나 폴더를 읽지 못해 있는지도 모르는 것이다. */
type Found = 'matched' | 'differs' | 'missing' | 'unreachable'

/** effects.result에 넣는 JSON. sha256은 승인한 내용의 해시다. */
interface Outcome {
  sha256: string
  path?: string
  found?: Found
  /** found를 본 시각 */
  foundAt?: number
  reason?: string
  confirmedBy?: 'user'
}

/** 같은 실행의 같은 단계가 같은 내용을 같은 대상에 저장하면 같은 키다. 다시 시도해도 바뀌지 않는다. */
export function effectKey(p: { runId: string; stepKey: string; target: string; sha256: string }): string {
  return JSON.stringify([p.runId, p.stepKey, p.target, p.sha256])
}

// 연도처럼 큰 수는 버전 번호가 아니다.
const VERSION = /^(.*\S) \(([2-9]|[1-9]\d{1,2})\)$/s

/** existing에 없는 이름. name이 비어 있으면 그대로다. */
export function nextVersionName(existing: Iterable<string>, name: string): string {
  // Windows처럼 대소문자를 구분하지 않는다.
  const used = new Set([...existing].map((n) => n.toLowerCase()))
  if (!used.has(name.toLowerCase())) return name

  let { name: stem, ext } = parse(name)
  // '보고서 1.0 (2)'의 '.0 (2)'는 확장자가 아니다.
  if (/\s/.test(ext)) [stem, ext] = [name, '']
  const numbered = VERSION.exec(stem)
  if (numbered) stem = numbered[1]!
  for (let n = numbered ? Number(numbered[2]) + 1 : 2; ; n++) {
    const next = `${stem} (${n})${ext}`
    if (!used.has(next.toLowerCase())) return next
  }
}

const CAUSES: Record<string, string> = {
  ENOENT: '없는 경로입니다',
  ENOTDIR: '폴더가 아닙니다',
  EACCES: '접근할 수 없습니다',
  EPERM: '접근할 수 없습니다',
  EBUSY: '다른 프로그램이 쓰고 있습니다',
  ENOSPC: '디스크가 가득 찼습니다',
}

const codeOf = (error: unknown): string => String((error as NodeJS.ErrnoException).code ?? '코드 없음')
const cause = (error: unknown): string => CAUSES[codeOf(error)] ?? `알 수 없는 파일 오류입니다 [${codeOf(error)}]`

async function hashOf(path: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(path), hash)
  return hash.digest('hex')
}

interface Look {
  found: Found
  problem: string
}

/** 경로에 지금 있는 것. 폴더의 목록에도 없을 때만 missing이다. 드라이브가 빠진 것을 저장하지 않은 것으로 보면 두 번 저장한다. */
async function look(path: string, sha256: string): Promise<Look> {
  try {
    const same = (await hashOf(path)) === sha256
    return same ? { found: 'matched', problem: '' } : { found: 'differs', problem: '내용이 다른 파일이 있습니다' }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(codeOf(error))) {
      return { found: 'unreachable', problem: `파일을 확인할 수 없습니다. ${cause(error)}` }
    }
  }
  try {
    const name = basename(path).toLowerCase()
    const listed = (await readdir(dirname(path))).some((n) => n.toLowerCase() === name)
    return listed
      ? { found: 'unreachable', problem: '목록에는 있지만 파일을 열 수 없습니다' }
      : { found: 'missing', problem: '파일이 없습니다' }
  } catch (error) {
    return { found: 'unreachable', problem: `폴더를 확인할 수 없습니다. ${cause(error)}` }
  }
}

const find = ({ db }: Ctx, key: string): EffectRow | undefined =>
  db.prepare('SELECT state, planned_path, result FROM effects WHERE key = ?').get(key) as EffectRow | undefined

const isRunning = ({ db }: Ctx, stepId: string): boolean =>
  db
    .prepare(`SELECT 1 FROM steps s JOIN runs r ON r.id = s.run_id WHERE s.id = ? AND s.status = 'running' AND r.status = 'running'`)
    .get(stepId) !== undefined

/** 끝나지 않은 다른 저장이 정해 둔 경로. 파일이 아직 없어도 곧 생기거나 이미 저장됐을 수 있다. 메일 같은 다른 동작에는 경로가 없다. */
const reserved = ({ db }: Ctx, key: string): string[] =>
  db
    .prepare(
      `SELECT planned_path FROM effects
       WHERE action = 'file.publish' AND planned_path IS NOT NULL AND key <> ? AND state NOT IN ('done', 'failed')`,
    )
    .pluck()
    .all(key) as string[]

/** 이 단계의 끝나지 않은 저장. 정의를 읽을 수 없어 effectKey를 만들 수 없을 때 쓴다. */
export function openEffect({ db }: Ctx, runId: string, stepKey: string): string | undefined {
  const keys = db
    .prepare(`SELECT key FROM effects WHERE action = 'file.publish' AND run_id = ? AND state NOT IN ('done', 'failed')`)
    .pluck()
    .all(runId) as string[]
  return keys.find((key) => key.startsWith(`${JSON.stringify([runId, stepKey]).slice(0, -1)},`))
}

/** 링크를 푼 폴더 경로. 풀 수 없으면 적힌 경로다. */
async function realFolder(dir: string): Promise<string> {
  try {
    return (await realpath(dir)).toLowerCase()
  } catch {
    return resolve(dir).toLowerCase()
  }
}

/** 저장할 경로를 정해 planned로 적는다. writeTx 안에서 부른다. */
function plan(ctx: Ctx, key: string, p: Publish, path: string): void {
  const { db, clock } = ctx
  const now = clock.now()
  if (find(ctx, key)?.state === 'failed') transition(ctx, 'effect', key, 'planned', { reason: '다시 시도' })
  db.prepare(
    `INSERT INTO effects (key, run_id, action, target, state, result, planned_path, updated_at)
     VALUES (?, ?, 'file.publish', ?, 'planned', ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET result = excluded.result, planned_path = excluded.planned_path, updated_at = excluded.updated_at`,
  ).run(key, p.runId, p.target, JSON.stringify({ sha256: p.sha256 } satisfies Outcome), path, now)
  const { workId } = db.prepare('SELECT work_id AS workId FROM runs WHERE id = ?').get(p.runId) as { workId: string }
  appendEvent(db, { type: 'effects.planned', workId, runId: p.runId, payload: { key, path } }, now)
}

/** 결과를 적고 상태를 바꾼다. writeTx 안에서 부른다. */
function settle(ctx: Ctx, key: string, to: Exclude<EffectState, 'planned'>, more: Omit<Outcome, 'sha256'>): void {
  const { sha256 } = JSON.parse(find(ctx, key)!.result) as Outcome
  ctx.db.prepare('UPDATE effects SET result = ? WHERE key = ?').run(JSON.stringify({ sha256, ...more } satisfies Outcome), key)
  transition(ctx, 'effect', key, to, { reason: more.reason })
}

const needsLook = (path: string, problem: string): string => `저장 결과를 확인해야 합니다: ${path} (${problem})`

/**
 * 승인된 사본을 지정 폴더에 한 번만 저장한다. 저장할 경로를 먼저 적으므로 도중에 꺼져도 그 경로를 보고 이어 간다.
 * 대상 폴더의 파일은 고치거나 지우지 않고, 폴더를 만들지도 않는다. 승인은 부르는 쪽이 확인한다.
 */
export async function publishFile(ctx: Ctx, p: Publish): Promise<PublishResult> {
  const key = effectKey(p)
  const done = (path: string): PublishResult => {
    writeTx(ctx, () => settle(ctx, key, 'done', { path, found: 'matched', foundAt: ctx.clock.now() }))
    return { state: 'done', path }
  }
  const failed = (reason: string): PublishResult => {
    writeTx(ctx, () => settle(ctx, key, 'failed', { reason }))
    return { state: 'failed', reason }
  }
  const doubtful = (path: string, { found, problem }: Look): PublishResult => {
    const reason = needsLook(path, problem)
    writeTx(ctx, () => settle(ctx, key, 'needs_check', { path, found, foundAt: ctx.clock.now(), reason }))
    return { state: 'needs_check', reason }
  }

  let row = find(ctx, key)
  if (row?.state === 'done') return { state: 'done', path: row.planned_path }
  if (row?.state === 'needs_check') {
    const { reason } = JSON.parse(row.result) as Outcome
    return { state: 'needs_check', reason: reason ?? `저장 결과를 확인해야 합니다: ${row.planned_path}` }
  }
  if (row && !isKnownStatus('effect', row.state)) {
    const { found } = await look(row.planned_path, p.sha256)
    return doubtful(row.planned_path, { found, problem: '이 버전이 모르는 상태입니다' })
  }

  // 계획만 남았으면 꺼지기 전에 복사했을 수 있다.
  const resumed = row?.state === 'planned' ? row.planned_path : undefined
  if (resumed !== undefined) {
    const now = await look(resumed, p.sha256)
    if (now.found === 'matched') return done(resumed)
    if (now.found !== 'missing') return doubtful(resumed, now)
  }

  const source = await look(p.source, p.sha256)
  if (source.found !== 'matched') {
    const reason = `보관한 사본을 쓸 수 없습니다: ${p.source} (${source.problem})`
    return resumed === undefined ? { state: 'failed', reason } : failed(reason)
  }

  const tried: string[] = []
  for (;;) {
    // 느린 폴더가 DB를 막지 않게 트랜잭션 밖에서 읽는다. 그사이 생긴 이름은 COPYFILE_EXCL이 막는다.
    const names = resumed === undefined ? await listFolder(ctx, key, p.dir) : undefined
    const next = writeTx(ctx, (): { path: string } | { refused: string } | 'changed' => {
      const now = find(ctx, key)
      if (now?.state !== row?.state || now?.planned_path !== row?.planned_path) return 'changed'
      // 읽는 사이에 취소됐을 수 있다. 여기서부터 복사를 시작할 때까지 await가 없다.
      if (!isRunning(ctx, p.stepId)) {
        const refused = `진행 중인 단계가 아니라 저장하지 않았습니다: ${join(p.dir, p.name)}`
        if (now?.state === 'planned') settle(ctx, key, 'failed', { reason: refused })
        return { refused }
      }
      if (names === undefined) return { path: resumed! }
      if (typeof names === 'string') {
        plan(ctx, key, p, join(p.dir, p.name))
        settle(ctx, key, 'failed', { reason: names })
        return { refused: names }
      }
      const path = join(p.dir, nextVersionName([...names, ...tried], p.name))
      plan(ctx, key, p, path)
      return { path }
    })
    if (next === 'changed') return publishFile(ctx, p)
    if ('refused' in next) return { state: 'failed', reason: next.refused }

    const { path } = next
    let failure: unknown
    try {
      await copyFile(p.source, path, constants.COPYFILE_EXCL)
    } catch (error) {
      failure = error
    }
    if (failure !== undefined && codeOf(failure) === 'EEXIST' && resumed === undefined) {
      // 계획한 뒤 다른 프로그램이 같은 이름을 만들었다. 이어받은 계획이면 우리 것일 수 있어 아래에서 확인한다.
      tried.push(basename(path))
      row = find(ctx, key)
      continue
    }

    const now = await look(path, p.sha256)
    if (now.found === 'matched') return done(path)
    // 복사했는데 없으면 누군가 옮겼을 수 있으므로 다시 저장하지 않는다.
    if (now.found !== 'missing' || failure === undefined || codeOf(failure) === 'EEXIST') return doubtful(path, now)
    return failed(`저장하지 못했습니다: ${path} (${cause(failure)})`)
  }
}

/** 폴더에서 쓸 수 없는 이름. 다른 저장이 정해 둔 이름도 넣는다. 읽을 수 없으면 이유다. */
async function listFolder(ctx: Ctx, key: string, dir: string): Promise<string[] | string> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    return `저장할 폴더를 쓸 수 없습니다: ${dir} (${cause(error)})`
  }
  const here = await realFolder(dir)
  for (const path of reserved(ctx, key)) if ((await realFolder(dirname(path))) === here) names.push(basename(path))
  return names
}

/** 끝난 실행에 남은 계획을 실제 파일에 맞춘다. 새로 복사하지 않는다. */
export async function settleLeftover(ctx: Ctx, key: string): Promise<void> {
  const { planned_path: path, result } = find(ctx, key)!
  const { found, problem } = await look(path, (JSON.parse(result) as Outcome).sha256)
  writeTx(ctx, () => {
    const seen = { path, found, foundAt: ctx.clock.now() }
    if (found === 'matched') settle(ctx, key, 'done', seen)
    else if (found === 'missing') settle(ctx, key, 'failed', { reason: `저장하기 전에 실행이 끝났습니다: ${path}` })
    else settle(ctx, key, 'needs_check', { ...seen, reason: needsLook(path, problem) })
  })
}

/** 확정한 단계의 결과에 남기는 것. found는 지금이 아니라 foundAt에 본 것이고, not_checked면 본 적이 없다. */
export interface Confirmed {
  path: string
  sha256: string
  found: Found | 'not_checked'
  foundAt?: number
}

/** 사용자가 단계를 확정한 대로 반영 기록을 맞춘다. 성공으로 확정할 수 없으면 이유다. writeTx 안에서 부른다. */
export function confirmEffect(
  ctx: Ctx,
  key: string | undefined,
  outcome: 'succeeded' | 'failed',
): { problem: string } | { record?: Confirmed } {
  const row = key === undefined ? undefined : find(ctx, key)
  if (!row || row.state === 'failed') {
    return outcome === 'succeeded' ? { problem: '저장을 시도한 기록이 없거나 저장하지 못했습니다' } : {}
  }
  const { sha256, found = 'not_checked', foundAt } = JSON.parse(row.result) as Outcome
  const record: Confirmed = { path: row.planned_path, sha256, found, foundAt }
  if (row.state === 'done') return { record }
  const reason = '사용자가 확정'
  if (!isKnownStatus('effect', row.state)) transition(ctx, 'effect', key!, 'needs_check', { reason })
  const seen = found === 'not_checked' ? {} : { found, foundAt }
  settle(ctx, key!, outcome === 'succeeded' ? 'done' : 'failed', { path: row.planned_path, ...seen, reason, confirmedBy: 'user' })
  return { record }
}
