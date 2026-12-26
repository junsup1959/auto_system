// 업무 세션이 부르는 경로. 연결 요청(/session)은 WebSocket으로 바꿔 ChannelTransport에, hook(/hooks)은 SessionHooks에 넘긴다. 토큰은 표에서 확인했다.
import { WINDOW_HEADER } from '@hub/protocol'
import type { FastifyInstance } from 'fastify'
import { type ServerOptions, WebSocketServer } from 'ws'
import type { Ctx } from '../db/lease.ts'
import type { ChannelTransport } from '../session/channel.ts'
import type { WorkTokens } from '../session/tokens.ts'
import { answerSocket, workOf } from './boundary.ts'
import { CLOSE_MS } from './events.ts'
import { BadRequest } from './parse.ts'
import type { ServerDeps } from './server.ts'

const MAX_MESSAGE = 1024 * 1024
/** 도구의 출력이 통째로 온다. 저장은 64KB까지다. */
const MAX_HOOK = 8 * 1024 * 1024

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

export function hookRoutes(app: FastifyInstance, { hooks, tokens }: ServerDeps): void {
  if (!hooks) return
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
    scope.post<{ Params: { event: string } }>('/hooks/:event', { bodyLimit: MAX_HOOK }, async (request, reply) => {
      const work = request.work!
      // 본문을 받는 사이에 업무를 버렸을 수 있다.
      if (workOf(request.raw, 'hook', tokens) !== work) return reply.code(401).send({ error: '업무 토큰이 필요합니다' })
      const windowId = request.headers[WINDOW_HEADER]
      return reply.code(200).send(hooks.handle(work, request.params.event, request.body, typeof windowId === 'string' ? windowId : undefined))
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
