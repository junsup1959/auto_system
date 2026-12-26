// 프로젝트와 업무 경로. 검증하고, Works를 부르고, 답한다. 업무 규칙은 Works에 둔다.
import {
  createWorkBodySchema, type DeleteImpact, duplicateBodySchema, emptyBodySchema, priorityBodySchema, projectBodySchema,
  revertBodySchema, type Saved, updateWorkBodySchema, validateBodySchema, type Validation, type WorkDetail,
} from '@hub/protocol'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { ENDED_SQL } from '../engine/transition.ts'
import { NotFound } from '../errors.ts'
import { InvalidDefinition } from '../works/works.ts'
import { parseBody } from './parse.ts'
import type { ServerDeps } from './server.ts'

/** 지우는 것은 되돌리기 어려워 정확한 값만 받는다. */
const deleteQuerySchema = z.strictObject({ permanent: z.enum(['true', 'false']).optional() })

type ById = { Params: { id: string } }
type ByVersion = { Params: { id: string; v: string } }

function versionOf(text: string): number {
  if (!/^[1-9][0-9]{0,8}$/.test(text)) throw new NotFound('없는 버전입니다')
  return Number(text)
}

export function workRoutes(app: FastifyInstance, { ctx, works, kick }: ServerDeps): void {
  /** 상태를 바꾼 요청의 답. 거절한 요청은 여기까지 오지 않는다. */
  const changed = (reply: FastifyReply, status: number, body?: unknown) => {
    kick()
    return reply.code(status).send(body)
  }
  const assertRegistered = (yaml: string) => {
    const problems = works.unregisteredProject(yaml)
    if (problems.length > 0) throw new InvalidDefinition(problems)
  }
  const create = (reply: FastifyReply, yaml: string, files: Record<string, string>) => {
    assertRegistered(yaml)
    return changed(reply, 201, works.create(yaml, files) satisfies Saved)
  }

  app.get('/api/projects', async () => ({ projects: works.projects() }))
  app.post('/api/projects', async (request, reply) => {
    works.createProject(parseBody(projectBodySchema, request.body))
    return changed(reply, 201)
  })

  app.get('/api/works', async () => ({ works: works.list() }))
  app.post('/api/works', async (request, reply) => {
    const { yaml, files } = parseBody(createWorkBodySchema, request.body)
    return create(reply, yaml, files)
  })
  app.get<ById>('/api/works/:id', async (request): Promise<WorkDetail> => {
    const work = works.summary(request.params.id)
    return { work, ...works.read(work.id, work.version) }
  })
  app.put<ById>('/api/works/:id/definition', async (request, reply) => {
    const { baseVersion, yaml, files } = parseBody(updateWorkBodySchema, request.body)
    const { id } = works.summary(request.params.id)
    assertRegistered(yaml)
    const version = works.update(id, baseVersion, yaml, files)
    return changed(reply, 200, { workId: id, version } satisfies Saved)
  })
  // 아직 만들지 않은 업무도 검사한다. 저장하지 않으므로 kick하지 않는다.
  app.post<ById>('/api/works/:id/validate', async (request): Promise<Validation> => {
    const { yaml, files } = parseBody(validateBodySchema, request.body)
    works.assertNotPurged(request.params.id)
    const found = works.validate(yaml, files)
    const problems = [...found.problems, ...works.definitionIdProblem(yaml, request.params.id), ...works.unregisteredProject(yaml)]
    return { problems, activation: found.activation }
  })
  app.patch<ById>('/api/works/:id', async (request, reply) => {
    const { priority } = parseBody(priorityBodySchema, request.body)
    works.setPriority(request.params.id, priority)
    return changed(reply, 204)
  })
  app.post<ById>('/api/works/:id/duplicate', async (request, reply) => {
    const { id, name } = parseBody(duplicateBodySchema, request.body)
    const { yaml, files } = works.copyOf(request.params.id, id, name)
    return create(reply, yaml, files)
  })

  const actions: Record<string, (workId: string) => void> = {
    activate: (id) => works.setStatus(id, 'active'),
    pause: (id) => works.setStatus(id, 'paused'),
    resume: (id) => works.resume(id),
    archive: (id) => works.setStatus(id, 'archived'),
    restore: (id) => works.restore(id),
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
    // 영구 삭제한 업무는 없는 업무다. 남은 파일은 Hub가 이어서 지운다.
    const { id } = works.summary(request.params.id)
    if (permanent !== 'true') {
      works.setStatus(id, 'trashed')
      return changed(reply, 204)
    }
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
    const version = works.revert(id, versionOf(v), baseVersion)
    return changed(reply, 200, { workId: id, version } satisfies Saved)
  })
}
