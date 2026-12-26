// 프로젝트와 업무 경로. 검증하고, Works를 부르고, 답한다. 업무 규칙은 Works에 둔다.
import {
  createWorkBodySchema, type DeleteImpact, duplicateBodySchema, emptyBodySchema, priorityBodySchema, projectBodySchema,
  revertBodySchema, type Saved, updateWorkBodySchema, validateBodySchema, type Validation, type Work, type WorkDetail,
} from '@hub/protocol'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { ENDED_SQL } from '../engine/transition.ts'
import { NotFound } from '../errors.ts'
import type { Summary } from '../works/works.ts'
import { onStored, parseBody } from './parse.ts'
import type { ServerDeps } from './server.ts'

/** 지우는 것은 되돌리기 어려워 정확한 값만 받는다. */
const deleteQuerySchema = z.strictObject({ permanent: z.enum(['true', 'false']).optional() })

type ById = { Params: { id: string } }
type ByVersion = { Params: { id: string; v: string } }

function versionOf(text: string): number {
  if (!/^[1-9][0-9]{0,8}$/.test(text)) throw new NotFound('없는 버전입니다')
  return Number(text)
}

/** 업무의 요약에 세션의 상태를 붙인다. 살아 있는 bridge 토큰이 없으면 세션을 열 수 없는 업무다. */
export function withSession({ ctx, sessionState }: ServerDeps): (work: Summary) => Work {
  const usable = ctx.db.prepare("SELECT 1 FROM work_tokens WHERE work_id = ? AND kind = 'bridge' AND revoked_at IS NULL")
  return (work) => ({ ...work, session: usable.get(work.id) ? { state: sessionState?.(work.id) ?? 'offline' } : null })
}

export function workRoutes(app: FastifyInstance, deps: ServerDeps): void {
  const { ctx, works, kick } = deps
  const present = withSession(deps)
  /** 상태를 바꾼 요청의 답. 거절한 요청은 여기까지 오지 않는다. */
  const changed = (reply: FastifyReply, status: number, body?: unknown) => {
    kick()
    return reply.code(status).send(body)
  }
  const create = (reply: FastifyReply, yaml: string, files: Record<string, string>) =>
    changed(reply, 201, works.create(yaml, files) satisfies Saved)

  app.get('/api/projects', async () => ({ projects: works.projects() }))
  app.post('/api/projects', async (request, reply) => {
    works.createProject(parseBody(projectBodySchema, request.body))
    return changed(reply, 201)
  })

  app.get('/api/works', async () => ({ works: works.list().map(present) }))
  app.post('/api/works', async (request, reply) => {
    const { yaml, files } = parseBody(createWorkBodySchema, request.body)
    return create(reply, yaml, files)
  })
  app.get<ById>('/api/works/:id', async (request): Promise<WorkDetail> => {
    const work = works.summary(request.params.id)
    return { work: present(work), ...works.read(work.id, work.version) }
  })
  app.put<ById>('/api/works/:id/definition', async (request, reply) => {
    const { baseVersion, yaml, files } = parseBody(updateWorkBodySchema, request.body)
    const { id } = request.params
    const version = works.update(id, baseVersion, yaml, files)
    return changed(reply, 200, { workId: id, version } satisfies Saved)
  })
  // 아직 만들지 않은 업무도 검사한다. 저장하지 않으므로 kick하지 않는다.
  app.post<ById>('/api/works/:id/validate', async (request): Promise<Validation> => {
    const { yaml, files } = parseBody(validateBodySchema, request.body)
    works.assertNotPurged(request.params.id)
    const found = works.validate(yaml, files)
    const problems = [...works.definitionIdProblem(yaml, request.params.id), ...found.problems]
    return { problems, activation: found.activation }
  })
  app.patch<ById>('/api/works/:id', async (request, reply) => {
    const { priority } = parseBody(priorityBodySchema, request.body)
    works.setPriority(request.params.id, priority)
    return changed(reply, 204)
  })
  app.post<ById>('/api/works/:id/duplicate', async (request, reply) => {
    const { id, name } = parseBody(duplicateBodySchema, request.body)
    const { yaml, files } = onStored(() => works.copyOf(request.params.id, id, name))
    return create(reply, yaml, files)
  })

  const actions: Record<string, (workId: string) => void> = {
    activate: (id) => works.setStatus(id, 'active'),
    pause: (id) => works.setStatus(id, 'paused'),
    resume: (id) => onStored(() => works.resume(id)),
    archive: (id) => works.setStatus(id, 'archived'),
    restore: (id) => onStored(() => works.restore(id)),
  }
  for (const [name, act] of Object.entries(actions)) {
    app.post<ById>(`/api/works/:id/${name}`, async (request, reply) => {
      parseBody(emptyBodySchema, request.body)
      act(request.params.id)
      return changed(reply, 204)
    })
  }

  app.get<ById>('/api/works/:id/delete-impact', async (request): Promise<DeleteImpact> => {
    const { id } = works.summary(request.params.id)
    const count = (sql: string) => ctx.db.prepare(sql).pluck().get(id) as number
    return {
      openRuns: count(`SELECT COUNT(*) FROM runs WHERE work_id = ? AND status NOT IN ${ENDED_SQL}`),
      records: count('SELECT COUNT(*) FROM effects e JOIN runs r ON r.id = e.run_id WHERE r.work_id = ?'),
      waiting: works.waitingFor(id),
    }
  })
  app.delete<ById>('/api/works/:id', async (request, reply) => {
    const { permanent } = parseBody(deleteQuerySchema, request.query)
    const { id } = request.params
    if (permanent !== 'true') {
      works.summary(id)
      works.setStatus(id, 'trashed')
      return changed(reply, 204)
    }
    works.assertPurgeable(id)
    return changed(reply, 200, await works.purge(id))
  })

  app.get<ById>('/api/works/:id/versions', async (request) => ({ versions: works.versions(request.params.id) }))
  app.get<ByVersion>('/api/works/:id/versions/:v', async (request) => {
    const version = versionOf(request.params.v)
    return { version, ...works.read(request.params.id, version) }
  })
  app.post<ByVersion>('/api/works/:id/versions/:v/revert', async (request, reply) => {
    const { baseVersion } = parseBody(revertBodySchema, request.body)
    const { id, v } = request.params
    const from = versionOf(v)
    const version = onStored(() => works.revert(id, from, baseVersion))
    return changed(reply, 200, { workId: id, version } satisfies Saved)
  })
}
