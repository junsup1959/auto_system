// 업무 세션의 연결 요청(/session)을 WebSocket으로 바꿔 ChannelTransport에 넘긴다. 토큰은 upgrade를 받는 곳에서 확인했다.
import type { FastifyInstance } from 'fastify'
import { type ServerOptions, WebSocketServer } from 'ws'
import type { Ctx } from '../db/lease.ts'
import type { ChannelTransport } from '../session/channel.ts'
import type { WorkTokens } from '../session/tokens.ts'
import { answerSocket, workOf } from './boundary.ts'
import { CLOSE_MS } from './events.ts'
import type { ServerDeps } from './server.ts'

const MAX_MESSAGE = 1024 * 1024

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

/** 커밋할 때마다 토큰을 다시 보고, 서버를 닫을 때 세션의 연결도 닫는다. buildServer 뒤에 부른다. */
export function serveSessions(app: FastifyInstance, ctx: Ctx, channel: ChannelTransport): void {
  const notify = ctx.onCommit
  ctx.onCommit = () => {
    channel.recheck()
    notify?.()
  }
  app.addHook('preClose', async () => channel.close())
}
