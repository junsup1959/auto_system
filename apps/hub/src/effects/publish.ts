import { createHash } from 'node:crypto'
import { createReadStream, readdirSync } from 'node:fs'
import { constants, copyFile } from 'node:fs/promises'
import { join, parse } from 'node:path'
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

/** effects.result에 넣는 JSON */
interface Outcome {
  sha256: string
  path?: string
  reason?: string
  confirmedBy?: 'user'
}

/** 같은 실행의 같은 단계가 같은 내용을 같은 대상에 저장하면 같은 키다. 다시 시도해도 바뀌지 않는다. */
export function effectKey(p: { runId: string; stepKey: string; target: string; sha256: string }): string {
  return JSON.stringify([p.runId, p.stepKey, p.target, p.sha256])
}

// 연도처럼 큰 수는 버전 번호가 아니다.
const VERSION = /^(.*\S) \(([2-9]|[1-9]\d{1,2})\)$/s

/** dir에서 아직 쓰지 않는 이름. 폴더도 쓰는 이름으로 본다. taken은 목록에 없어도 쓸 수 없는 이름이다. */
export function nextVersionName(dir: string, name: string, taken: readonly string[] = []): string {
  // Windows처럼 대소문자를 구분하지 않는다.
  const used = new Set([...readdirSync(dir), ...taken].map((n) => n.toLowerCase()))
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

const codeOf = (error: unknown): string => String((error as NodeJS.ErrnoException).code)
const cause = (error: unknown): string => CAUSES[codeOf(error)] ?? (error as Error).message

async function hashOf(path: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(path), hash)
  return hash.digest('hex')
}

/** 저장하기로 한 경로에 지금 있는 것. 문제가 있으면 확인해야 하는 이유다. */
async function look(path: string, sha256: string): Promise<'absent' | 'same' | { problem: string }> {
  try {
    return (await hashOf(path)) === sha256 ? 'same' : { problem: '내용이 다른 파일이 있습니다' }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(codeOf(error))) return 'absent'
    return { problem: `파일을 확인할 수 없습니다. ${cause(error)}` }
  }
}

const find = ({ db }: Ctx, key: string): EffectRow | undefined =>
  db.prepare('SELECT state, planned_path, result FROM effects WHERE key = ?').get(key) as EffectRow | undefined

const isRunning = ({ db }: Ctx, stepId: string): boolean =>
  db
    .prepare(`SELECT 1 FROM steps s JOIN runs r ON r.id = s.run_id WHERE s.id = ? AND s.status = 'running' AND r.status = 'running'`)
    .get(stepId) !== undefined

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

/**
 * 승인된 사본을 지정 폴더에 한 번만 저장한다. 저장할 경로를 먼저 적으므로 도중에 꺼져도 그 경로를 보고 이어 간다.
 * 대상 폴더의 파일은 고치거나 지우지 않고, 폴더를 만들지도 않는다. 승인은 부르는 쪽이 확인한다.
 */
export async function publishFile(ctx: Ctx, p: Publish): Promise<PublishResult> {
  const key = effectKey(p)
  const done = (path: string): PublishResult => {
    writeTx(ctx, () => settle(ctx, key, 'done', { path }))
    return { state: 'done', path }
  }
  const stop = (state: 'failed' | 'needs_check', reason: string): PublishResult => {
    writeTx(ctx, () => settle(ctx, key, state, { reason }))
    return { state, reason }
  }
  const doubtful = (path: string, problem: string) => stop('needs_check', `저장 결과를 확인해야 합니다: ${path} (${problem})`)

  const row = find(ctx, key)
  if (row?.state === 'done') return { state: 'done', path: row.planned_path }
  if (row?.state === 'needs_check') {
    const { reason } = JSON.parse(row.result) as Outcome
    return { state: 'needs_check', reason: reason ?? `저장 결과를 확인해야 합니다: ${row.planned_path}` }
  }
  if (row && !isKnownStatus('effect', row.state)) return doubtful(row.planned_path, '이 버전이 모르는 상태입니다')

  // 계획만 남았으면 꺼지기 전에 복사했을 수 있다.
  const resumed = row?.state === 'planned' ? row.planned_path : undefined
  if (resumed !== undefined) {
    const now = await look(resumed, p.sha256)
    if (now === 'same') return done(resumed)
    if (now !== 'absent') return doubtful(resumed, now.problem)
  }

  const refuse = (reason: string): PublishResult => (resumed === undefined ? { state: 'failed', reason } : stop('failed', reason))
  const source = await look(p.source, p.sha256)
  if (source !== 'same') {
    return refuse(`보관한 사본을 쓸 수 없습니다: ${p.source} (${source === 'absent' ? '파일이 없습니다' : source.problem})`)
  }

  const tried: string[] = []
  for (;;) {
    const next = writeTx(ctx, (): { path: string } | { refused: string } => {
      // 사본을 확인하는 사이에 취소됐을 수 있다. 여기서부터 복사를 시작할 때까지 await가 없다.
      if (!isRunning(ctx, p.stepId)) return { refused: `진행 중인 단계가 아니라 저장하지 않았습니다: ${join(p.dir, p.name)}` }
      if (resumed !== undefined) return { path: resumed }
      let path: string
      try {
        path = join(p.dir, nextVersionName(p.dir, p.name, tried))
      } catch (error) {
        const reason = `저장할 폴더를 쓸 수 없습니다: ${p.dir} (${cause(error)})`
        plan(ctx, key, p, join(p.dir, p.name))
        settle(ctx, key, 'failed', { reason })
        return { refused: reason }
      }
      plan(ctx, key, p, path)
      return { path }
    })
    if ('refused' in next) {
      return find(ctx, key)?.state === 'planned' ? stop('failed', next.refused) : { state: 'failed', reason: next.refused }
    }

    const { path } = next
    let failure: unknown
    try {
      await copyFile(p.source, path, constants.COPYFILE_EXCL)
    } catch (error) {
      failure = error
    }
    if (failure !== undefined && codeOf(failure) === 'EEXIST' && resumed === undefined) {
      // 계획한 뒤 다른 프로그램이 같은 이름을 만들었다. 이어받은 계획이면 우리 것일 수 있어 아래에서 확인한다.
      tried.push(parse(path).base)
      continue
    }

    const now = await look(path, p.sha256)
    if (now === 'same') return done(path)
    if (now !== 'absent') return doubtful(path, now.problem)
    // 복사했는데 없으면 누군가 옮겼을 수 있으므로 다시 저장하지 않는다.
    if (failure === undefined || codeOf(failure) === 'EEXIST') return doubtful(path, '저장한 파일이 없습니다')
    return stop('failed', `저장하지 못했습니다: ${path} (${cause(failure)})`)
  }
}

/** 끝난 실행에 남은 계획을 실제 파일에 맞춘다. 새로 복사하지 않는다. */
export async function settleLeftover(ctx: Ctx, key: string): Promise<void> {
  const { planned_path: path, result } = find(ctx, key)!
  const now = await look(path, (JSON.parse(result) as Outcome).sha256)
  writeTx(ctx, () => {
    if (now === 'same') settle(ctx, key, 'done', { path })
    else if (now === 'absent') settle(ctx, key, 'failed', { reason: `저장하기 전에 실행이 끝났습니다: ${path}` })
    else settle(ctx, key, 'needs_check', { reason: `저장 결과를 확인해야 합니다: ${path} (${now.problem})` })
  })
}

/** 사용자가 단계를 확정한 대로 반영 기록을 맞춘다. 성공으로 확정할 수 없으면 이유를 돌려준다. writeTx 안에서 부른다. */
export function confirmEffect(ctx: Ctx, key: string | undefined, outcome: 'succeeded' | 'failed'): string | undefined {
  const row = key === undefined ? undefined : find(ctx, key)
  if (!row || row.state === 'failed') return outcome === 'succeeded' ? '저장을 시도한 기록이 없거나 저장하지 못했습니다' : undefined
  if (row.state === 'done') return undefined
  const reason = '사용자가 확정'
  if (!isKnownStatus('effect', row.state)) transition(ctx, 'effect', key!, 'needs_check', { reason })
  const more = { reason, confirmedBy: 'user' } as const
  if (outcome === 'succeeded') settle(ctx, key!, 'done', { ...more, path: row.planned_path })
  else settle(ctx, key!, 'failed', more)
  return undefined
}
