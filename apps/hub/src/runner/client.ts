import { readFileSync } from 'node:fs'
import { type IncomingMessage, request } from 'node:http'
import {
  type JobReport, jobReportSchema, type JobRunner, type JobSpec, runnerAckSchema, runnerErrorSchema, runnerHealthSchema,
  runnerPipe, runnerTokenPath,
} from '@hub/protocol'

const MAX_RESPONSE_BYTES = 1024 * 1024
const MAX_REASON_CHARS = 1000

type Reply = { status: number; text: string }
type Schema<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } }

/** Runner 프로세스에 요청하는 JobRunner. 거부한 이유는 이벤트에 남으므로 토큰을 담지 않는다. */
export class RunnerClient implements JobRunner {
  private readonly dataDir: string
  private readonly timeoutMs: number

  constructor({ dataDir, timeoutMs = 5000 }: { dataDir: string; timeoutMs?: number }) {
    this.dataDir = dataDir
    this.timeoutMs = timeoutMs
  }

  health(): Promise<{ protocol: number; pid: number; running: number }> {
    return this.call(runnerHealthSchema, 'GET', '/v1/health')
  }

  async start(spec: JobSpec): Promise<void> {
    await this.call(runnerAckSchema, 'POST', '/v1/jobs/start', spec)
  }

  query(jobId: string): Promise<JobReport> {
    return this.call(jobReportSchema, 'POST', '/v1/jobs/query', { jobId })
  }

  async kill(jobId: string): Promise<void> {
    await this.call(runnerAckSchema, 'POST', '/v1/jobs/kill', { jobId })
  }

  private async call<T>(schema: Schema<T>, method: string, path: string, body?: object): Promise<T> {
    const token = this.readToken()
    const { status, text } = await this.send(token, method, path, body)
    const json = parseJson(text)
    if (status !== 200) {
      const reason = runnerErrorSchema.safeParse(json).data?.error.replaceAll(token, '***').slice(0, MAX_REASON_CHARS)
      throw new Error(`Runner가 요청을 거부했습니다: ${reason ?? `응답 코드 ${status}`}`)
    }
    const parsed = schema.safeParse(json)
    if (!parsed.success) throw new Error(`Runner의 응답을 읽을 수 없습니다: ${path}`)
    return parsed.data
  }

  /** Runner가 다시 뜨면 토큰이 바뀔 수 있어 요청마다 읽는다. */
  private readToken(): string {
    let token: string
    try {
      token = readFileSync(runnerTokenPath(this.dataDir), 'utf8').trim()
    } catch (error) {
      throw new Error(`Runner 토큰을 읽을 수 없습니다: ${(error as Error).message}`)
    }
    if (!token) throw new Error('Runner 토큰이 비어 있습니다')
    return token
  }

  private async send(token: string, method: string, path: string, body?: object): Promise<Reply> {
    // 연결부터 본문을 다 받을 때까지 전체에 건다.
    const signal = AbortSignal.timeout(this.timeoutMs)
    try {
      return await new Promise<Reply>((resolve, reject) => {
        const options = {
          socketPath: runnerPipe(this.dataDir), method, path, signal,
          // 기본 agent는 연결을 다시 쓴다. 서버가 닫은 연결에 보내면 멀쩡한 Runner를 EPIPE로 거부한다.
          agent: false,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        }
        const req = request(options, (res) => void readReply(res).then(resolve, reject))
        req.on('error', reject)
        req.end(body && JSON.stringify(body))
      })
    } catch (error) {
      if (signal.aborted) throw new Error(`Runner가 ${this.timeoutMs} ms 안에 답하지 않았습니다`)
      throw new Error(`Runner와 통신할 수 없습니다: ${(error as Error).message}`)
    }
  }
}

async function readReply(res: IncomingMessage): Promise<Reply> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of res) {
    size += (chunk as Buffer).length
    if (size > MAX_RESPONSE_BYTES) throw new Error('응답이 1 MiB를 넘습니다')
    chunks.push(chunk as Buffer)
  }
  return { status: res.statusCode!, text: Buffer.concat(chunks).toString('utf8') }
}

/** JSON이 아니면 undefined. 해석 오류의 메시지는 본문을 옮겨 적으므로 버린다. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
