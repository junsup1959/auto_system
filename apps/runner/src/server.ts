// named pipe 위의 HTTP로 Hub의 요청을 받는다. 규격은 @hub/protocol의 runner.ts에 있다.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import { finished } from 'node:stream'
import { jobIdSchema, jobSpecSchema, RUNNER_PROTOCOL, runnerPipe, runnerTokenPath } from '@hub/protocol'
import type { Jobs } from './jobs.ts'
import { appendRunnerLog, errorCode, readText, writeWhole } from './store.ts'

const MAX_BODY_BYTES = 1024 * 1024
const STOPPING = 'Runner가 끝나는 중입니다'
/** 규격과 다른 항목을 이유에 적는 수 */
const MAX_ISSUES = 5
/** 같은 오류를 다시 기록에 남기기까지의 시간 */
export const SAME_FAILURE_MS = 10 * 60 * 1000
/** 언제 남겼는지 기억하는 오류의 수 */
const MAX_FAILURES = 100

type Handler = (body: unknown) => object
type Schema<T> = {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; code?: string }[] } }
}

/** 200이 아닌 답 */
class Refusal extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/**
 * pipe를 먼저 연다. 같은 폴더의 다른 Runner가 있으면 여기서 거부하며, 토큰과 작업은 건드리지 않는다.
 * 돌아왔으면 요청에 답하고 있는 것이다. shutdown을 받아들이면 스스로 닫는다.
 */
export async function startServer({ dataDir, jobs }: { dataDir: string; jobs: Jobs }): Promise<{ close(): Promise<void> }> {
  let token: Buffer | undefined
  /** 있으면 모든 요청을 거절하는 이유 */
  let closed: string | undefined = 'Runner가 아직 준비되지 않았습니다'
  /** 오류와 마지막으로 남긴 시각. 오래전에 남긴 것이 앞에 있다. */
  const logged = new Map<string, number>()

  const routes = new Map<string, Handler>([
    ['GET /v1/health', () => ({ protocol: RUNNER_PROTOCOL, pid: process.pid, running: jobs.running() })],
    ['POST /v1/jobs/start', (body) => {
      jobs.start(parse(jobSpecSchema, body))
      return {}
    }],
    ['POST /v1/jobs/query', (body) => jobs.query(parseJobId(body))],
    ['POST /v1/jobs/kill', (body) => {
      jobs.kill(parseJobId(body))
      return {}
    }],
    ['POST /v1/shutdown', () => {
      const running = jobs.running()
      if (running > 0) throw new Refusal(409, `도는 작업이 ${running}개 있습니다`)
      const unsaved = jobs.saveUnsaved()
      if (unsaved > 0) throw new Refusal(409, `저장하지 못한 작업 결과가 ${unsaved}개 있습니다. 데이터 폴더에 쓸 수 있는지 확인하세요`)
      closed = STOPPING
      return {}
    }],
  ])

  async function answer(req: IncomingMessage): Promise<object> {
    if (!token || !sameToken(token, req.headers.authorization)) throw new Refusal(401, '토큰이 맞지 않습니다')
    const checkOpen = () => {
      if (closed !== undefined) throw new Refusal(503, closed)
    }
    checkOpen()
    const handler = routes.get(`${req.method} ${req.url}`)
    if (!handler) throw new Refusal(404, '모르는 요청입니다')
    const body = await readBody(req)
    // 본문을 받는 동안 shutdown을 받아들였을 수 있다. 여기부터는 기다리는 곳이 없다.
    checkOpen()
    return handler(body)
  }

  /** Hub가 되풀이해 물을 때 기록이 커지지 않게, 같은 오류는 SAME_FAILURE_MS에 한 번만 남긴다. */
  function logFailure(message: string): void {
    const now = Date.now()
    const last = logged.get(message)
    if (last !== undefined && Math.abs(now - last) < SAME_FAILURE_MS) return
    logged.delete(message)
    logged.set(message, now)
    if (logged.size > MAX_FAILURES) logged.delete(logged.keys().next().value!)
    appendRunnerLog(dataDir, message)
  }

  const server = createServer(async (req, res) => {
    try {
      const reply = await answer(req)
      send(req, res, 200, reply)
      // 이 상태에서 200인 것은 shutdown뿐이다. 답을 받기 전에 끊은 요청이면 close가 이미 지나갔다.
      if (closed === STOPPING) res.closed ? void close() : res.once('close', () => void close())
    } catch (error) {
      if (error instanceof Refusal) return send(req, res, error.status, { error: error.message })
      // 본문을 다 받기 전에 요청한 쪽이 끊었다. Runner의 문제가 아니고 답을 받을 곳도 없다.
      if (!req.complete) return
      logFailure(`요청 ${req.method} ${req.url}을(를) 처리하지 못했습니다: ${reasonOf(error)}`)
      send(req, res, 500, { error: reasonOf(error) })
    }
  })

  async function close(): Promise<void> {
    closed = STOPPING
    if (!server.listening) return
    const done = once(server, 'close')
    server.close()
    // 본문을 다 보내지 않은 연결이 끝나는 것을 붙잡지 않게 한다.
    server.closeAllConnections()
    await done
  }

  try {
    server.listen(runnerPipe(dataDir))
    await once(server, 'listening')
  } catch (error) {
    throw new Error(
      errorCode(error) === 'EADDRINUSE'
        ? `이 데이터 폴더의 Runner가 이미 떠 있습니다: ${dataDir}`
        : `pipe를 열 수 없습니다 [${errorCode(error)}]: ${runnerPipe(dataDir)}`,
    )
  }
  try {
    token = sha256(ensureToken(dataDir))
    await jobs.recover()
  } catch (error) {
    appendRunnerLog(dataDir, `Runner를 시작하지 못했습니다: ${reasonOf(error)}`)
    await close()
    throw new Error(reasonOf(error))
  }
  closed = undefined
  return { close }
}

/** 오류를 알리는 글. Runner가 직접 만든 이유(code 없는 Error)는 그대로 쓴다. */
export function reasonOf(error: unknown): string {
  const own = error instanceof Error && error.constructor === Error && !('code' in error)
  return own ? error.message : kindOf(error)
}

/** 메시지에는 환경 변수의 값이 들어갈 수 있어 종류만 쓴다. */
export function kindOf(error: unknown): string {
  if (!(error instanceof Error)) return '예상하지 못한 오류'
  const { code } = error as NodeJS.ErrnoException
  return `예상하지 못한 오류 [${[error.name, code].filter((each) => each !== undefined).join(' ')}]`
}

/** 있는 토큰을 쓰고, 없거나 형식이 틀렸으면 새로 만든다. 읽지 못한 것은 예외다. */
function ensureToken(dataDir: string): string {
  const path = runnerTokenPath(dataDir)
  const saved = readText(path, 'Runner 토큰을')?.trim()
  if (saved !== undefined && /^[0-9a-f]{64}$/.test(saved)) return saved
  const token = randomBytes(32).toString('hex')
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeWhole(path, token)
  } catch (error) {
    throw new Error(`Runner 토큰을 저장할 수 없습니다 [${errorCode(error)}]: ${path}`)
  }
  return token
}

const sha256 = (text: string) => createHash('sha256').update(text).digest()

/** timingSafeEqual은 길이가 다르면 예외를 던지므로 해시끼리 비교한다. */
function sameToken(expected: Buffer, header: string | undefined): boolean {
  const [, given] = /^Bearer (\S+)$/.exec(header ?? '') ?? []
  return given !== undefined && timingSafeEqual(expected, sha256(given))
}

/** 본문을 JSON으로 읽는다. 비어 있으면 undefined */
async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  // 도중에 그만 읽어도 연결을 끊지 않아야 이유를 답할 수 있다.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) throw new Refusal(413, '본문이 1 MiB를 넘습니다')
    chunks.push(chunk as Buffer)
  }
  if (size === 0) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    // 해석 오류의 메시지는 본문을 옮겨 적으므로 버린다.
    throw new Refusal(400, '본문이 JSON이 아닙니다')
  }
}

/** 틀린 항목의 이름만 알린다. 값에는 비밀이 있을 수 있다. */
function parse<T>(schema: Schema<T>, body: unknown): T {
  const parsed = schema.safeParse(body)
  if (parsed.success) return parsed.data
  const names = parsed.error.issues.slice(0, MAX_ISSUES).map(({ path }) => path.map(String).join('.') || '전체')
  throw new Refusal(400, `본문이 규격과 다릅니다: ${names.join(', ')}`)
}

const parseJobId = (body: unknown): string => {
  const parsed = jobIdSchema.safeParse((body as { jobId?: unknown } | null | undefined)?.jobId)
  if (!parsed.success) throw new Refusal(400, '본문이 규격과 다릅니다: jobId')
  return parsed.data
}

/**
 * 답을 먼저 다 보내고, 남은 본문을 버린 뒤에 끝낸다.
 * 바로 끝내면 연결이 닫혀, 아직 보내던 쪽은 답 대신 연결 오류를 받는다.
 */
function send(req: IncomingMessage, res: ServerResponse, status: number, body: object): void {
  const text = Buffer.from(JSON.stringify(body))
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': text.length })
  res.write(text)
  finished(req.resume(), () => res.end())
}
