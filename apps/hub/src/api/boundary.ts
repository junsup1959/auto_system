// 요청을 받을지 정하는 표. 본문을 읽기 전에 부르며, HTTP와 WebSocket 연결(upgrade)이 함께 쓴다.
import { STATUS_CODES } from 'node:http'
import { isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import type { Auth, Session } from '../auth/auth.ts'
import type { Settings } from '../config.ts'
import type { TokenKind, WorkTokens } from '../session/tokens.ts'

/** http.IncomingMessage에서 보는 것. 같은 헤더가 여러 번 온 것은 rawHeaders에서만 알 수 있다. */
export interface RequestHead {
  method?: string | undefined
  url?: string | undefined
  rawHeaders: string[]
  socket: { localPort?: number | undefined; remoteAddress?: string | undefined }
}

/** session은 로그인한 사용자, work는 토큰으로 확인한 업무 id다. */
export type Verdict = { ok: true; session?: Session; work?: string } | { ok: false; status: 401 | 403 | 404; error: string }

/** 모든 답에 붙인다. */
export const HEADERS = { 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' }

/** lease를 잃은 Hub의 503 */
export const TAKEN_OVER = '다른 Hub가 일을 넘겨받았습니다. 잠시 뒤 다시 하세요'

/** Fastify를 거치지 못하는 요청(읽을 수 없는 요청, upgrade)에 같은 모양으로 답하고 연결을 닫는다. */
export function answerSocket(socket: Duplex, status: number, error: string, extra: Record<string, string> = {}): void {
  const body = JSON.stringify({ error })
  const headers = {
    ...HEADERS, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), connection: 'close', ...extra,
  }
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`)
  socket.end([`HTTP/1.1 ${status} ${STATUS_CODES[status]}`, ...lines, '', body].join('\r\n'), () => socket.destroy())
}

/** 앞에 __Host-가 붙은 쿠키는 브라우저가 Secure이고 Path=/이며 Domain이 없을 때만 받는다. */
const COOKIE = '__Host-hub'

export const sessionCookie = (value: string, maxAgeSec: number): string =>
  `${COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`

function headerValues(req: Pick<RequestHead, 'rawHeaders'>, name: string): string[] {
  return req.rawHeaders.filter((_, i) => i % 2 === 1 && req.rawHeaders[i - 1]!.toLowerCase() === name)
}

/** 한 번만 온 헤더의 값. 두 번 오면 앞의 프로그램과 다른 것을 볼 수 있어 믿지 않는다. */
function only(values: string[]): string | undefined {
  return values.length === 1 ? values[0] : undefined
}

export function hostAllowed(req: RequestHead, hosts: string[]): boolean {
  const host = only(headerValues(req, 'host'))
  return host !== undefined && hosts.includes(host.toLowerCase())
}

export function originAllowed(req: RequestHead, origins: string[], required: boolean): boolean {
  const values = headerValues(req, 'origin')
  if (values.length === 0) return !required
  const origin = only(values)
  return origin !== undefined && origins.includes(origin)
}

/** 앞의 프로그램(Caddy)이나 브라우저를 거쳐야 붙는 헤더 */
const RELAYED = /^(x-forwarded-.*|forwarded|sec-fetch-site)$/i

/** 쿠키로 로그인을 확인한다. */
export function sessionOf(req: RequestHead, auth: Auth): Session | undefined {
  const pairs = headerValues(req, 'cookie').flatMap((line) => line.split(';')).map((pair) => pair.trim())
  return auth.check(only(pairs.filter((pair) => pair.startsWith(`${COOKIE}=`)))?.slice(COOKIE.length + 1))
}

/** Caddy(127.0.0.1)가 새로 적은 X-Forwarded-For의 마지막 값. 다른 곳에서 왔거나 IP가 아니면 연결한 쪽의 주소다. */
export function clientIp(req: RequestHead): string {
  const peer = req.socket.remoteAddress ?? ''
  if (peer !== '127.0.0.1') return peer
  const last = headerValues(req, 'x-forwarded-for').at(-1)?.split(',').at(-1)?.trim() ?? ''
  return isIP(last) ? last : peer
}

/** 질의를 뺀 경로 */
export const pathOf = (url: string | undefined): string => (url ?? '').split('?', 1)[0]!

/** 업무 세션의 bridge나 hook이 부르는 경로면 그 토큰의 종류 */
export function tokenKindOf(url: string | undefined): TokenKind | undefined {
  const path = pathOf(url)
  return path === '/session' ? 'bridge' : path.startsWith('/hooks/') ? 'hook' : undefined
}

/** 업무 토큰을 확인한다. */
export function workOf(req: Pick<RequestHead, 'rawHeaders'>, kind: TokenKind, tokens: WorkTokens): string | undefined {
  const [, token] = /^Bearer (\S+)$/.exec(only(headerValues(req, 'authorization')) ?? '') ?? []
  return token === undefined ? undefined : tokens.check(token, kind)
}

/**
 * 경로는 적힌 글자 그대로 본다. 다르게 적은 경로(%61pi, //api, 주소 전체)는 어느 칸에도 들지 않아 닫힌다.
 * /api/와 /internal/ 뒤쪽을 다르게 적어도 그 칸의 검사를 받는다.
 */
export function checkRequest(req: RequestHead, { settings, auth, tokens }: { settings: Settings; auth: Auth; tokens: WorkTokens }): Verdict {
  const method = req.method ?? ''
  const path = pathOf(req.url)
  const tokenKind = tokenKindOf(req.url)
  const refuse = (status: 401 | 403 | 404, error: string): Verdict => ({ ok: false, status, error })
  const badHost = () => refuse(403, '받지 않는 Host입니다')
  const badOrigin = () => refuse(403, '받지 않는 Origin입니다')

  if (path.startsWith('/internal/') || tokenKind) {
    // 시험의 inject에는 연결이 없어 설정의 포트를 쓴다.
    if (!hostAllowed(req, [`127.0.0.1:${req.socket.localPort ?? settings.hub.port}`])) return badHost()
    // Caddy가 잘못 넘겨도 열리지 않는다. Host는 그대로 넘기므로 Host만으로는 알 수 없다.
    if (req.rawHeaders.some((name, i) => i % 2 === 0 && RELAYED.test(name))) return refuse(403, '이 PC에서 직접 부른 요청만 받습니다')
    // 브라우저가 부르는 주소가 아니다.
    if (!originAllowed(req, [], false)) return badOrigin()
    if (!tokenKind) return { ok: true }
    const work = workOf(req, tokenKind, tokens)
    return work === undefined ? refuse(401, '업무 토큰이 필요합니다') : { ok: true, work }
  }
  const socket = path === '/ws'
  if (!socket && path !== '/api' && !path.startsWith('/api/')) return refuse(404, '없는 주소입니다')

  // Host와 Origin은 같은 웹 주소의 것이어야 한다. 한 주소의 화면이 다른 주소로 부르는 것은 받지 않는다.
  const origins = settings.web.origins.filter((origin) => hostAllowed(req, [new URL(origin).host]))
  if (origins.length === 0) return badHost()
  const isLogin = method === 'POST' && path === '/api/auth/login'
  const reads = method === 'GET' || method === 'HEAD'
  if (!originAllowed(req, origins, socket || !reads)) return badOrigin()
  if (isLogin) return { ok: true }
  const session = sessionOf(req, auth)
  return session ? { ok: true, session } : refuse(401, '로그인이 필요합니다')
}
