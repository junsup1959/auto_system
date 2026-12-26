// 실행, 단계, 승인, 산출물, 메시지, snapshot 경로. 상태는 Engine만 바꾼다.
import { createHash } from 'node:crypto'
import { type FileHandle, open } from 'node:fs/promises'
import { basename } from 'node:path'
import {
  decisionBodySchema, emptyBodySchema, MAX_IDEMPOTENCY_KEY, parseDefinition, resolveBodySchema, type RunDetail,
  type Snapshot, startRunBodySchema,
} from '@hub/protocol'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { ENDED_SQL } from '../engine/transition.ts'
import { NotFound, Refused } from '../errors.ts'
import { InvalidDefinition } from '../works/works.ts'
import { BadRequest, parseBody } from './parse.ts'
import type { ServerDeps } from './server.ts'

/** 한 번에 주는 양. 더 있으면 있다고 알린다. */
const MAX_SNAPSHOT_ROWS = 500
const MAX_EVENTS = 200

type ById = { Params: { id: string } }

/** 업무로 이어지는 길. 영구 삭제한 업무의 것은 어느 id로 불러도 없는 것이다. */
const OWNERS = {
  run: ['runs x JOIN works w ON w.id = x.work_id', '실행'],
  step: ['steps x JOIN runs r ON r.id = x.run_id JOIN works w ON w.id = r.work_id', '단계'],
  approval: ['approvals x JOIN works w ON w.id = x.work_id', '승인'],
  artifact: ['artifacts x JOIN runs r ON r.id = x.run_id JOIN works w ON w.id = r.work_id', '산출물'],
  message: ['messages x JOIN works w ON w.id = x.work_id', '메시지'],
} as const

const RUN = `SELECT r.id, r.work_id AS workId, r.version, r.status, r.trigger_kind AS trigger, r.created_at AS createdAt,
  r.started_at AS startedAt, r.ended_at AS endedAt`
const APPROVAL = `a.id, a.work_id AS workId, a.run_id AS runId, a.step_id AS stepId, a.kind, a.state,
  a.artifact_hash AS artifactHash, a.created_at AS createdAt`

const json = (text: string | null): unknown => (text === null ? null : JSON.parse(text))

/** 저장해 둔 정의를 이 버전이 읽지 못한 것은 요청이 틀린 것이 아니다. */
function onStored<T>(work: () => T): T {
  try {
    return work()
  } catch (error) {
    if (error instanceof InvalidDefinition) throw new Refused(error.message)
    throw error
  }
}

/** 단계의 산출물 파일 이름. 정의를 읽을 수 없으면 단계 이름이다. */
function outputNames(definition: string): (stepKey: string) => string {
  const parsed = parseDefinition(definition)
  return (stepKey) => {
    const step = parsed.ok ? parsed.value.steps.find((s) => s.id === stepKey) : undefined
    return step && 'output' in step && step.output ? basename(step.output) : stepKey
  }
}

/** RFC 6266. filename은 ASCII만 읽는 곳을 위한 것이고 실제 이름은 filename*(RFC 5987)에 담는다. */
function attachment(name: string): string {
  const safe = name.toWellFormed()
  const ascii = safe.replace(/[^A-Za-z0-9._-]/g, '_')
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/** 사본을 열어 내용이 sha256과 같은지 확인한다. 같으면 연 파일을 그대로 넘긴다. 확인한 것을 보내기 위해서다. */
async function openVerified(path: string, sha256: string): Promise<{ handle: FileHandle; size: number }> {
  let handle: FileHandle
  try {
    handle = await open(path, 'r')
  } catch {
    throw new Refused('사본을 읽을 수 없습니다')
  }
  try {
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let size = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, size)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
      size += bytesRead
    }
    if (hash.digest('hex') !== sha256) throw new Refused('사본의 내용이 바뀌었습니다')
    return { handle, size }
  } catch (error) {
    await handle.close()
    throw error
  }
}

export function runRoutes(app: FastifyInstance, { ctx, engine, artifacts, works, kick }: ServerDeps): void {
  const { db } = ctx
  const visible = (kind: keyof typeof OWNERS, id: string) => {
    const [from, name] = OWNERS[kind]
    if (!db.prepare(`SELECT 1 FROM ${from} WHERE x.id = ? AND w.purged_at IS NULL`).get(id)) throw new NotFound(`${name}이(가) 없습니다`)
  }
  const changed = (reply: FastifyReply, status: number, body?: unknown) => {
    kick()
    return reply.code(status).send(body)
  }
  /** 한 시점의 것을 읽는다. 읽기만 하므로 쓰기를 막지 않는다. */
  const read = <T>(work: () => T): T => db.transaction(work).deferred()

  app.get('/api/snapshot', async (): Promise<Snapshot> =>
    read(() => {
      // 끝나지 않은 실행과 업무마다 마지막 실행
      const runs = db
        .prepare(
          `${RUN} FROM runs r JOIN works w ON w.id = r.work_id
           WHERE w.purged_at IS NULL AND (r.status NOT IN ${ENDED_SQL} OR r.rowid IN (SELECT MAX(rowid) FROM runs GROUP BY work_id))
           ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`,
        )
        .all(MAX_SNAPSHOT_ROWS + 1) as Snapshot['runs']
      const approvals = db
        .prepare(
          `SELECT ${APPROVAL} FROM approvals a JOIN works w ON w.id = a.work_id
           WHERE w.purged_at IS NULL AND a.state = 'pending' ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?`,
        )
        .all(MAX_SNAPSHOT_ROWS + 1) as Snapshot['approvals']
      return {
        projects: works.projects(),
        works: works.list(),
        runs: runs.slice(0, MAX_SNAPSHOT_ROWS),
        approvals: approvals.slice(0, MAX_SNAPSHOT_ROWS),
        more: runs.length > MAX_SNAPSHOT_ROWS || approvals.length > MAX_SNAPSHOT_ROWS,
        seq: db.prepare('SELECT COALESCE(MAX(seq), 0) FROM events').pluck().get() as number,
      }
    }))

  app.post<ById>('/api/works/:id/runs', async (request, reply) => {
    const requestId = request.headers['idempotency-key']
    if (typeof requestId !== 'string' || requestId.length < 1 || requestId.length > MAX_IDEMPOTENCY_KEY) {
      throw new BadRequest([{ path: 'Idempotency-Key', message: `Idempotency-Key 헤더(1~${MAX_IDEMPOTENCY_KEY}자)가 필요합니다` }])
    }
    const { request: text } = parseBody(startRunBodySchema, request.body ?? {})
    const runId = onStored(() => engine.startRun(request.params.id, { request: text, requestId }))
    return changed(reply, 201, { runId })
  })

  app.get<ById>('/api/runs/:id', async (request): Promise<RunDetail> => {
    const { id } = request.params
    return read(() => {
      visible('run', id)
      const run = db.prepare(`${RUN}, r.request FROM runs r WHERE r.id = ?`).get(id) as RunDetail['run']
      const definition = db
        .prepare('SELECT definition FROM work_versions WHERE work_id = ? AND version = ?')
        .pluck()
        .get(run.workId, run.version) as string
      const name = outputNames(definition)
      const steps = db
        .prepare(
          `SELECT id, step_key AS key, kind, status, attempt, result, feedback, started_at AS startedAt, ended_at AS endedAt
           FROM steps WHERE run_id = ? ORDER BY rowid`,
        )
        .all(id) as (RunDetail['steps'][number] & { result: string | null })[]
      // 명령과 로그 파일의 위치는 주지 않는다. 서버의 경로다.
      const jobs = db
        .prepare(
          `SELECT j.id, j.state, j.exit_code AS exitCode, j.started_at AS startedAt, j.ended_at AS endedAt
           FROM jobs j JOIN steps s ON s.id = j.step_id WHERE s.run_id = ? ORDER BY j.rowid`,
        )
        .all(id) as RunDetail['jobs']
      const made = db
        .prepare(
          `SELECT a.id, a.step_id AS stepId, s.step_key AS stepKey, a.sha256, a.version
           FROM artifacts a JOIN steps s ON s.id = a.step_id WHERE a.run_id = ? ORDER BY a.rowid`,
        )
        .all(id) as { id: string; stepId: string; stepKey: string; sha256: string; version: number }[]
      const approvals = db
        .prepare(
          `SELECT ${APPROVAL}, a.reason, a.decided_by AS decidedBy, a.decided_at AS decidedAt, a.payload
           FROM approvals a WHERE a.run_id = ? ORDER BY a.rowid`,
        )
        .all(id) as (Omit<RunDetail['approvals'][number], 'shown'> & { payload: string | null })[]
      const messages = db
        .prepare('SELECT id, step_id AS stepId, direction, state, sent_at AS sentAt FROM messages WHERE run_id = ? ORDER BY rowid')
        .all(id) as RunDetail['messages']
      const events = db
        .prepare('SELECT seq, type, payload, created_at AS createdAt FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT ?')
        .all(id, MAX_EVENTS + 1) as (RunDetail['events'][number] & { payload: string | null })[]
      return {
        run,
        steps: steps.map((s) => ({ ...s, result: json(s.result as string | null) })),
        jobs,
        artifacts: made.map(({ stepKey, ...a }) => ({ ...a, name: name(stepKey) })),
        approvals: approvals.map(({ payload, ...a }) => {
          const { shown = [] } = (json(payload) ?? {}) as { shown?: RunDetail['approvals'][number]['shown'] }
          return { ...a, shown: shown.map(({ name, sha256, damaged }) => ({ name, sha256, damaged })) }
        }),
        messages,
        events: events.slice(0, MAX_EVENTS).reverse().map((e) => ({ ...e, payload: json(e.payload as string | null) })),
        moreEvents: events.length > MAX_EVENTS,
      }
    })
  })

  app.post<ById>('/api/runs/:id/cancel', async (request, reply) => {
    parseBody(emptyBodySchema, request.body)
    visible('run', request.params.id)
    await engine.cancelRun(request.params.id, '사용자가 취소')
    return changed(reply, 204)
  })
  app.post<ById>('/api/runs/:id/resume', async (request, reply) => {
    parseBody(emptyBodySchema, request.body)
    visible('run', request.params.id)
    engine.resumeRun(request.params.id)
    return changed(reply, 204)
  })
  app.post<ById>('/api/steps/:id/resolve', async (request, reply) => {
    const { outcome } = parseBody(resolveBodySchema, request.body)
    visible('step', request.params.id)
    await engine.resolveStep(request.params.id, outcome)
    return changed(reply, 204)
  })
  app.post<ById>('/api/approvals/:id/decision', async (request, reply) => {
    const body = parseBody(decisionBodySchema, request.body)
    visible('approval', request.params.id)
    const result = onStored(() => engine.decide(request.params.id, { ...body, by: request.session!.name, via: 'web' }))
    // 반영하지 않았으면 이어 갈 일이 없다.
    if (result.applied) kick()
    return reply.send(result)
  })
  app.post<ById>('/api/messages/:id/resend', async (request, reply) => {
    parseBody(emptyBodySchema, request.body)
    visible('message', request.params.id)
    engine.resend(request.params.id)
    return changed(reply, 204)
  })

  app.get<ById>('/api/artifacts/:id', async (request, reply) => {
    const { id } = request.params
    visible('artifact', id)
    const found = db
      .prepare(
        `SELECT a.sha256, s.step_key AS stepKey, v.definition FROM artifacts a
         JOIN steps s ON s.id = a.step_id JOIN runs r ON r.id = a.run_id
         JOIN work_versions v ON v.work_id = r.work_id AND v.version = r.version WHERE a.id = ?`,
      )
      .get(id) as { sha256: string; stepKey: string; definition: string }
    const { handle, size } = await openVerified(artifacts.pathOf(found.sha256), found.sha256)
    // 확인하는 동안 받는 쪽이 끊었거나 업무를 영구 삭제했을 수 있다.
    try {
      visible('artifact', id)
    } catch (error) {
      await handle.close()
      throw error
    }
    if (reply.raw.destroyed) {
      await handle.close()
      return reply
    }
    reply.headers({
      'content-type': 'application/octet-stream',
      'content-length': size,
      'content-disposition': attachment(outputNames(found.definition)(found.stepKey)),
      'content-security-policy': 'sandbox',
    })
    if (size === 0) {
      await handle.close()
      return reply.send(Buffer.alloc(0))
    }
    // 스트림이 끝나거나 없어지면 파일을 닫는다. 확인한 길이까지만 보낸다.
    const stream = handle.createReadStream({ start: 0, end: size - 1 })
    reply.raw.once('close', () => stream.destroy())
    return reply.send(stream)
  })
}
