// 떠 있는 Hub에 요청하는 쪽. 운영 폴더와 사용자를 만들고 HTTP와 WebSocket으로 부른다.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type StreamMessage, streamMessageSchema } from '@hub/protocol'
import { WebSocket } from 'ws'
import { acquireLease, Auth, base32Decode, hubPaths, migrate, newEnrolment, openDb, releaseLease, stepAt, totpCode } from '../src/index.ts'

/** 실제로 여는 포트와 관계없는 주소. Caddy 뒤에서도 Host와 Origin은 이런 모양이다. */
export const HOST = 'hub.test:8443'
export const ORIGIN = `https://${HOST}`
export const web = { host: HOST, origin: ORIGIN }
export const NAME = '나'
export const PASSWORD = 'correct horse battery'

/** 한글과 공백이 든 운영 폴더 하나와 작업 공간 */
export function makeRoot(settings = ''): { tmp: string; root: string; workspaces: string } {
  const tmp = mkdtempSync(join(tmpdir(), 'hub 서버 '))
  const root = join(tmp, '운영 폴더')
  const workspaces = join(tmp, '작업 공간')
  mkdirSync(join(root, 'config'), { recursive: true })
  writeFileSync(join(root, 'config', 'settings.yaml'),
    settings || `hub: { port: 0 }\nweb: { origins: ['${ORIGIN}'] }\nworkspaceRoot: ${JSON.stringify(workspaces)}\n`)
  return { tmp, root, workspaces }
}

/** create-user 명령처럼 Hub가 뜨기 전에 만든다. 로그인에 쓸 코드를 돌려주는 함수를 준다. */
export async function makeUser(root: string): Promise<() => string> {
  const paths = hubPaths(root)
  mkdirSync(paths.dataDir, { recursive: true })
  const db = openDb(paths.db)
  try {
    migrate(db)
    const clock = { now: () => Date.now() }
    const lease = acquireLease(db, 'setup', 10_000, clock.now())!
    const { secret } = newEnrolment(NAME)
    const step = stepAt(clock.now())
    const code = (at: number) => totpCode(base32Decode(secret), at)
    await new Auth({ db, clock, lease }).createUser(NAME, PASSWORD, secret, code(step))
    releaseLease(db, lease, clock.now())
    // 만들 때 쓴 칸은 다시 받지 않는다. 다음 칸의 코드는 지금도 받는다.
    return () => code(step + 1)
  } finally {
    db.close()
  }
}

export interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: any
}

export function call(port: number, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const type = body === undefined ? {} : { 'content-type': 'application/json' }
    const req = request({ host: '127.0.0.1', port, method, path, headers: { ...headers, ...type }, agent: false }, (res) => {
      let text = ''
      res.setEncoding('utf8').on('data', (chunk) => (text += chunk)).on('error', reject)
        .on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: text === '' ? undefined : JSON.parse(text) }))
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

export const internal = (port: number, path: string) => call(port, 'GET', `/internal/${path}`, { host: `127.0.0.1:${port}` })

/** 로그인하고 쿠키를 돌려준다. */
export async function signIn(port: number, code: string): Promise<string> {
  const res = await call(port, 'POST', '/api/auth/login', web, { name: NAME, password: PASSWORD, code })
  if (res.status !== 204) throw new Error(`로그인하지 못했다: ${res.status} ${JSON.stringify(res.body)}`)
  return String(res.headers['set-cookie']).split(';')[0]!
}

/** 적은 글자를 그대로 보내고 연결이 끝날 때까지 받은 것을 돌려준다. */
export function raw(port: number, lines: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = ''
    const socket = connect(port, '127.0.0.1', () => socket.write([...lines, '', ''].join('\r\n')))
    socket.setEncoding('utf8').on('data', (chunk) => (text += chunk)).on('error', reject).on('close', () => resolve(text))
  })
}

type Event = Extract<StreamMessage, { type: 'event' }>

export interface Stream {
  ws: WebSocket
  events: Event[]
  resets: number
  /** 닫힌 뒤의 닫기 코드 */
  code: number | undefined
}

export async function openStream(port: number, cookie: string, after?: number): Promise<Stream> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${after === undefined ? '' : `?after=${after}`}`, { headers: { ...web, cookie } })
  const stream: Stream = { ws, events: [], resets: 0, code: undefined }
  ws.on('message', (data) => {
    const message = streamMessageSchema.parse(JSON.parse(String(data)))
    if (message.type === 'event') stream.events.push(message)
    else stream.resets++
  })
  ws.on('close', (code) => (stream.code = code))
  await new Promise<void>((resolve, reject) => {
    ws.on('open', resolve)
    ws.on('error', reject)
  })
  return stream
}
