// Hub의 HTTP 서버. 경로를 부르기 전의 검사와 오류의 답을 한곳에서 한다.
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { emptyBodySchema, loginBodySchema, type Me, type Problem, type SessionState } from '@hub/protocol'
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest, LogController } from 'fastify'
import type { ArtifactStore } from '../artifacts/store.ts'
import type { Auth, Session } from '../auth/auth.ts'
import type { Settings } from '../config.ts'
import { type Ctx, LeaseLostError } from '../db/lease.ts'
import type { Engine } from '../engine/engine.ts'
import { UnsupportedStep } from '../engine/steps/handler.ts'
import { NotFound, Refused } from '../errors.ts'
import { withoutRepeats } from '../loop.ts'
import type { SessionHooks } from '../session/hooks.ts'
import type { Permissions } from '../session/permissions.ts'
import type { Usage } from '../session/usage.ts'
import type { WorkTokens } from '../session/tokens.ts'
import { InvalidDefinition, VersionConflict, type Works } from '../works/works.ts'
import { answerSocket, checkRequest, clientIp, HEADERS, pathOf, sessionCookie, TAKEN_OVER, tokenKindOf, type Verdict } from './boundary.ts'
import { attachEvents, CLOSE_MS } from './events.ts'
import { BadRequest, parseBody, StoredDefinition } from './parse.ts'
import { runRoutes } from './runs.ts'
import { hookRoutes } from './session.ts'
import { workRoutes } from './works.ts'

declare module 'fastify' {
  interface FastifyRequest {
    /** 로그인이 필요한 경로에는 항상 있다. */
    session?: Session
    /** 토큰으로 확인한 업무 id. /hooks 아래의 경로에는 항상 있다. */
    work?: string
  }
}

/** 일을 시작할 수 없는 이유. 비어 있으면 준비된 것이다. path는 문제가 있는 곳(예: runner)이다. */
export interface Ready {
  problems: Problem[]
}

export interface ServerDeps {
  ctx: Ctx
  auth: Auth
  tokens: WorkTokens
  works: Works
  engine: Engine
  artifacts: ArtifactStore
  settings: Settings
  /** bridge의 연결 요청(/session)을 받는다. workId는 토큰으로 확인한 업무다. 없으면 404로 답한다. */
  session?(req: IncomingMessage, socket: Duplex, head: Buffer, workId: string): void
  /** 업무 세션의 hook(/hooks)을 받는다. 없으면 404로 답한다. */
  hooks?: SessionHooks | undefined
  /** 세션의 토큰 사용량(/hooks/usage)을 받는다. hooks와 함께 있다. */
  usage?: Usage | undefined
  /** 업무 세션의 지금 상태. 없으면 모두 offline이다. */
  sessionState?: ((workId: string) => SessionState) | undefined
  /** 새 창을 열 수 없는 업무들. hooks와 함께 있다. */
  seats?: (() => ReadonlySet<string>) | undefined
  permissions: Permissions
  /** 상태를 바꾼 뒤 부른다. 엔진이 바로 다음 일을 한다. */
  kick(): void
  ready(): Promise<Ready>
  /** lease를 잃어 끝나는 중이면 true. 받을 수 있는 요청에도 503을 준다. */
  lost?(): boolean
  /** 기록을 JSON 한 줄씩 받는다. 없으면 남기지 않는다. */
  log?: { write(line: string): void }
}

interface ErrorBody {
  error: string
  problems?: Problem[]
}

const BODY_LIMIT = 1024 * 1024
/** 요청 하나를 다 받는 시간. Fastify의 기본값은 제한이 없는 것이다. */
const REQUEST_TIMEOUT_MS = 60_000
/** Node가 checkContinue를 부를 때 쓰는 식과 같다. */
const CONTINUE = /(?:^|\W)100-continue(?:$|\W)/i

/** 사용자가 고치거나 기다릴 수 있는 오류의 답. 나머지는 undefined이고 내부 오류다. */
function explain(error: unknown): { status: number; body: ErrorBody } | undefined {
  if (error instanceof NotFound) return { status: 404, body: { error: error.message } }
  if (error instanceof StoredDefinition) return { status: 409, body: { error: error.message, problems: error.problems } }
  // UnsupportedStep은 새 버전이 남긴 단계를 이 버전이 다룰 수 없는 것이라 지금 상태의 거절과 같다.
  if (error instanceof Refused || error instanceof VersionConflict || error instanceof UnsupportedStep) {
    return { status: 409, body: { error: error.message } }
  }
  if (error instanceof InvalidDefinition || error instanceof BadRequest) {
    return { status: 400, body: { error: error.message, problems: error.problems } }
  }
  // Fastify가 본문을 읽다가 낸 오류. statusCode만 보면 다른 라이브러리의 오류도 요청의 잘못이 된다.
  const { code, statusCode = 500 } = (error ?? {}) as { code?: unknown; statusCode?: number }
  if (typeof code !== 'string' || !code.startsWith('FST_') || statusCode < 400 || statusCode >= 500) return undefined
  if (statusCode === 413) return { status: 413, body: { error: '본문이 너무 큽니다' } }
  if (statusCode === 415) return { status: 415, body: { error: '본문은 application/json이어야 합니다' } }
  return { status: statusCode, body: { error: '요청을 읽을 수 없습니다' } }
}

function answerError(error: unknown, request: FastifyRequest, reply: FastifyReply): FastifyReply {
  const known = explain(error)
  if (known) return reply.code(known.status).send(known.body)
  // 본문을 보내던 쪽이 끊었다. 받을 사람이 없고 Hub의 문제도 아니다.
  if (request.raw.destroyed && request.raw.complete === false) return reply.code(400).send({ error: '요청이 끊겼습니다' })
  request.log.error({ err: error }, '요청을 처리하지 못했습니다')
  if (error instanceof LeaseLostError) return reply.code(503).send({ error: TAKEN_OVER })
  return reply.code(500).send({ error: `내부 오류입니다 (요청 번호 ${request.id})` })
}

/** stack만 남긴다. 오류에 붙은 값에는 요청의 내용이 있을 수 있다. */
function errorText(error: unknown): string {
  if (!(error instanceof Error)) return typeof error
  const cause = error.cause === undefined ? '' : `\n원인: ${errorText(error.cause)}`
  return `${error.stack ?? error.message}${cause}`
}

/** 요청을 표에 넣어 본다. HTTP와 upgrade가 함께 쓴다. */
type Check = (req: IncomingMessage) => Verdict

/** 표를 통과했으면 true. 아니면 거절을 보낸다. */
function admit(request: FastifyRequest, reply: FastifyReply, deps: ServerDeps, check: Check): boolean {
  reply.headers(HEADERS)
  const verdict = check(request.raw)
  if (verdict.ok && deps.lost?.()) {
    reply.header('connection', 'close').code(503).send({ error: TAKEN_OVER })
    return false
  }
  if (verdict.ok) {
    request.session = verdict.session
    request.work = verdict.work
    return true
  }
  // 보내지 않은 본문이 다음 요청으로 읽히지 않게 닫는다.
  if (request.raw.headers.expect !== undefined) reply.header('connection', 'close')
  reply.code(verdict.status).send({ error: verdict.error })
  return false
}

/** WebSocket 연결 요청을 받는 한 곳. 검사한 뒤 경로에 따라 넘긴다. */
function attachUpgrades(app: FastifyInstance, deps: ServerDeps, check: Check, events: ReturnType<typeof attachEvents>): void {
  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const verdict = check(req)
    if (!verdict.ok) return answerSocket(socket, verdict.status, verdict.error)
    if (deps.lost?.()) return answerSocket(socket, 503, TAKEN_OVER, { 'retry-after': '30' })
    // 표를 통과했어도 여기서 열 수 있는 것은 이 둘뿐이다.
    const { session, work } = verdict
    const path = pathOf(req.url)
    const open = path === '/ws' && session ? () => events.upgrade(req, socket, head, session)
      : path === '/session' && work !== undefined && deps.session ? () => deps.session!(req, socket, head, work)
      : undefined
    if (!open) return answerSocket(socket, 404, '없는 주소입니다')
    if (req.method !== 'GET') return answerSocket(socket, 405, 'GET만 받습니다', { allow: 'GET' })
    open()
  }
  app.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Node는 여기서 넘긴 소켓의 오류를 더는 받지 않는다. 받는 곳이 없으면 Hub가 꺼진다.
    socket.on('error', () => {})
    try {
      upgrade(req, socket, head)
    } catch (error) {
      const reqId = randomUUID()
      app.log.error({ err: error, reqId }, '연결 요청을 처리하지 못했습니다')
      answerSocket(socket, 500, `내부 오류입니다 (요청 번호 ${reqId})`)
    }
  })
}

/** 열지는 않는다. */
export function buildServer(deps: ServerDeps): FastifyInstance {
  const { auth, ctx } = deps
  const app = Fastify({
    bodyLimit: BODY_LIMIT,
    requestTimeout: REQUEST_TIMEOUT_MS,
    // Host가 없는 요청도 Node 대신 표가 거절해 답의 모양이 같다.
    http: { requireHostHeader: false },
    genReqId: () => randomUUID(),
    // hook은 도구를 쓸 때마다 온다. 요청마다 남기지 않고 거절과 오류만 남긴다.
    logController: new LogController({ disableRequestLogging: (request) => tokenKindOf(request.url) !== undefined }),
    logger: deps.log
      ? {
          stream: deps.log,
          serializers: {
            // 헤더, 쿠키, 질의는 남기지 않는다.
            req: (request) => ({ method: request.method, path: (request.url ?? '').split('?', 1)[0] }),
            res: (reply) => ({ statusCode: reply.statusCode }),
            err: (error) => errorText(error) as never,
          },
        }
      : false,
    // 읽을 수 없는 주소는 hook과 setErrorHandler를 거치지 않으므로 여기서 같은 표를 본다.
    frameworkErrors: (error, request, reply) => {
      try {
        if (admit(request, reply, deps, check)) answerError(error, request, reply)
      } catch (failure) {
        answerError(failure, request, reply)
      }
    },
    // HTTP로 읽을 수 없는 요청. 오류에 받은 내용(rawPacket)이 붙어 있어 기록하지 않는다.
    clientErrorHandler: (error, socket) => {
      if (error.code === 'ECONNRESET' || !socket.writable) return void socket.destroy()
      const status = error.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : error.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400
      answerSocket(socket, status, '요청을 읽을 수 없습니다')
    },
  })
  const logRefusal = withoutRepeats((what, reason) => app.log.warn(`${what}: ${reason as string}`))
  // 업무 세션이 붙지 못하는 이유는 여기에만 남는다. 받은 글자는 남기지 않고, 같은 이유는 되풀이하지 않는다.
  function check(req: IncomingMessage): Verdict {
    const verdict = checkRequest(req, deps)
    const kind = tokenKindOf(req.url)
    if (!verdict.ok && kind) logRefusal(`${kind === 'bridge' ? '/session' : '/hooks'} 요청을 거절했습니다`, verdict.error)
    return verdict
  }
  // 다른 사이트의 양식은 text/plain으로 JSON 모양의 본문을 보낼 수 있다.
  app.removeContentTypeParser('text/plain')
  app.decorateRequest('session', undefined)
  app.decorateRequest('work', undefined)

  // Node는 Expect가 있는 요청에 표를 거치지 않고 스스로 답한다(100 Continue, 417). 보통 요청처럼 받는다.
  const asRequest = (req: IncomingMessage, res: ServerResponse) => void app.server.emit('request', req, res)
  app.server.on('checkContinue', asRequest)
  app.server.on('checkExpectation', asRequest)

  app.addHook('onRequest', async (request, reply) => {
    if (!admit(request, reply, deps, check)) return reply
    const { expect } = request.headers
    if (expect === undefined || request.raw.httpVersion !== '1.1') return
    if (CONTINUE.test(expect)) reply.raw.writeContinue()
    else return reply.header('connection', 'close').code(417).send({ error: '받지 않는 Expect입니다' } satisfies ErrorBody)
  })
  app.setErrorHandler(answerError)
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: '없는 주소입니다' }))

  const events = attachEvents(app, deps)
  ctx.onCommit = events.notify
  attachUpgrades(app, deps, check, events)
  // 서버는 모든 연결이 끝나야 닫힌다. 요청을 다 보내지 않는 연결은 스스로 끝나지 않으므로 기한 뒤에 끊는다.
  // closeAllConnections는 WebSocket으로 바꾼 연결을 빼놓아 직접 센다.
  const sockets = new Set<Socket>()
  app.server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  let grace: NodeJS.Timeout | undefined
  // onClose는 모든 연결이 끝난 뒤에 부르므로 그 전에 끊기 시작한다.
  app.addHook('preClose', async () => {
    events.close()
    grace = setTimeout(() => {
      for (const socket of sockets) socket.destroy()
    }, CLOSE_MS)
  })
  app.addHook('onClose', async () => clearTimeout(grace))

  app.get('/internal/health', async () => ({ ok: true }))
  app.get('/internal/ready', async (_request, reply) => {
    const { problems } = await deps.ready()
    if (problems.length === 0) return { ok: true }
    return reply.code(503).send({ error: 'Hub가 준비되지 않았습니다', problems })
  })

  app.post('/api/auth/login', async (request, reply) => {
    const credentials = parseBody(loginBodySchema, request.body)
    const result = await auth.login({ ...credentials, ip: clientIp(request.raw) })
    if (result.ok) {
      const maxAgeSec = Math.floor((result.expiresAt - ctx.clock.now()) / 1000)
      return reply.header('set-cookie', sessionCookie(result.cookie, maxAgeSec)).code(204).send()
    }
    if (result.reason === 'invalid') return reply.code(401).send({ error: '이름, 비밀번호, 코드 중에 맞지 않는 것이 있습니다' })
    return reply.header('retry-after', result.retryAfterSec ?? 1).code(429).send({ error: '로그인 시도가 많습니다. 잠시 뒤 다시 하세요' })
  })
  app.get('/api/me', async (request): Promise<Me> => ({ name: request.session!.name, expiresAt: request.session!.expiresAt }))
  app.post('/api/auth/logout', async (request, reply) => {
    parseBody(emptyBodySchema, request.body)
    auth.logout(request.session!.sessionId)
    events.dropSession(request.session!.sessionId)
    return reply.header('set-cookie', sessionCookie('', 0)).code(204).send()
  })
  workRoutes(app, deps)
  runRoutes(app, deps)
  hookRoutes(app, deps)
  return app
}
