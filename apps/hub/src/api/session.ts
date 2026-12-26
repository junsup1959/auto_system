// 업무 세션이 부르는 경로. 연결 요청(/session)은 WebSocket으로 바꿔 ChannelTransport에, hook(/hooks)은 SessionHooks에 넘긴다. 토큰은 표에서 확인했다.
import { WINDOW_HEADER } from '@hub/protocol'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { type ServerOptions, WebSocketServer } from 'ws'
import { type Ctx, LeaseLostError } from '../db/lease.ts'
import type { ChannelTransport } from '../session/channel.ts'
import type { WorkTokens } from '../session/tokens.ts'
import { answerSocket, workOf } from './boundary.ts'
import { CLOSE_MS } from './events.ts'
import { BadRequest } from './parse.ts'
import type { ServerDeps } from './server.ts'

const MAX_MESSAGE = 1024 * 1024
/** 도구의 출력이 통째로 온다. 저장은 64KB까지다. */
const MAX_HOOK = 8 * 1024 * 1024
/** 텔레메트리 한 묶음은 보통 512개까지이고 지시문과 도구의 내용이 없어 이보다 훨씬 작다. (자체 결정) */
const MAX_USAGE = 4 * 1024 * 1024

export function sessionUpgrade(channel: ChannelTransport, tokens: WorkTokens): NonNullable<ServerDeps['session']> {
  // closeTimeout은 @types/ws에 아직 없다.
  const options: ServerOptions & { closeTimeout: number } = {
    noServer: true, clientTracking: false, perMessageDeflate: false, maxPayload: MAX_MESSAGE, closeTimeout: CLOSE_MS,
  }
  const wss = new WebSocketServer(options)
  // ws가 스스로 답하면 답의 모양이 달라진다.
  wss.on('wsClientError', (_error, socket) => answerSocket(socket, 400, 'WebSocket 연결 요청이 아닙니다', { 'sec-websocket-version': '13' }))
  return (req, socket, head, workId) => {
    if (channel.closed) return answerSocket(socket, 503, 'Hub를 닫는 중입니다', { 'retry-after': '1' })
    const { rawHeaders } = req
    const allowed = () => workOf({ rawHeaders }, 'bridge', tokens) === workId
    wss.handleUpgrade(req, socket, head, (ws) => channel.attach(workId, ws, allowed))
  }
}

const windowOf = ({ headers }: FastifyRequest): string | undefined => {
  const id = headers[WINDOW_HEADER]
  return typeof id === 'string' ? id : undefined
}

export function hookRoutes(app: FastifyInstance, { hooks, usage, tokens }: ServerDeps): void {
  if (!hooks || !usage) return
  /**
   * 보내는 쪽은 400과 413이면 그 묶음을 버리고 503이면 다시 보낸다(OTLP). 버려지는 것은 빠졌다고 남긴다.
   * 저장하다 난 오류는 잠깐일 수 있어 503으로 답한다. 다시 와도 한 번만 센다.
   */
  const usageFailed = (error: Error, request: FastifyRequest, reply: FastifyReply): FastifyReply => {
    const { statusCode = 500 } = error as { statusCode?: number }
    if (error instanceof LeaseLostError || (request.raw.destroyed && !request.raw.complete)) throw error
    if (error instanceof BadRequest || (statusCode >= 400 && statusCode < 500)) {
      usage.unreadable(request.work!)
      throw error
    }
    request.log.error({ err: error }, '토큰 사용량을 저장하지 못했습니다')
    return reply.code(503).send({ error: '토큰 사용량을 저장하지 못했습니다' })
  }
  void app.register(async (scope) => {
    // 기본 해석기는 __proto__라는 키가 있으면 거절한다. 도구의 입력에는 무엇이든 올 수 있고, 거절하면 막아야 할 도구도 통과한다.
    scope.removeContentTypeParser('application/json')
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
      try {
        done(null, JSON.parse(body as string))
      } catch {
        done(new BadRequest([{ path: '', message: 'JSON이 아닙니다' }]))
      }
    })
    // 로그 하나만 받는 OTLP/HTTP JSON이다. 받은 것을 모두 셌으면 빈 객체로 답한다.
    scope.post('/hooks/usage', { bodyLimit: MAX_USAGE, errorHandler: usageFailed }, async (request, reply) => {
      const work = request.work!
      if (workOf(request.raw, 'hook', tokens) !== work) return reply.code(401).send({ error: '업무 토큰이 필요합니다' })
      const rejected = usage.store(work, request.body, windowOf(request))
      const partialSuccess = { rejectedLogRecords: String(rejected), errorMessage: '읽을 수 없는 기록이 있습니다' }
      return reply.code(200).send(rejected === 0 ? {} : { partialSuccess })
    })
    scope.post<{ Params: { event: string } }>('/hooks/:event', { bodyLimit: MAX_HOOK }, async (request, reply) => {
      const work = request.work!
      // 본문을 받는 사이에 업무를 버렸을 수 있다.
      if (workOf(request.raw, 'hook', tokens) !== work) return reply.code(401).send({ error: '업무 토큰이 필요합니다' })
      return reply.code(200).send(hooks.handle(work, request.params.event, request.body, windowOf(request)))
    })
  })
}

/** 커밋할 때마다 토큰을 다시 보고, 서버를 닫을 때 세션의 연결도 닫는다. buildServer 뒤에 부른다. */
export function serveSessions(app: FastifyInstance, ctx: Ctx, channel: ChannelTransport): void {
  const notify = ctx.onCommit
  ctx.onCommit = () => {
    channel.recheck()
    notify?.()
  }
  app.addHook('preClose', async () => channel.close())
}
