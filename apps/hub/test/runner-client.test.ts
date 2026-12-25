import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type JobSpec, runnerPipe, runnerTokenPath } from '@hub/protocol'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { RunnerClient } from '../src/runner/client.ts'

const TOKEN = 'test-token-0123456789'
const spec: JobSpec = {
  jobId: 'job-1', command: ['node', 'x.mjs'], cwd: 'C:/w', env: {}, timeoutSec: 600, maxOutputBytes: 1024,
}
const exited = {
  state: 'exited', exitCode: 0, timedOut: false, outputExceeded: false, outputTail: '끝', logPath: 'C:/w/output.log',
} as const

type Seen = { method: string; url: string; auth: string | undefined; body: string }
type Reply = (res: ServerResponse, request: Seen) => void

let dataDir: string
let server: Server | undefined
let seen: Seen[]

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'hub-runner-client-'))
  seen = []
})

afterEach(async () => {
  const open = server
  server = undefined
  if (open) {
    open.closeAllConnections()
    await new Promise((resolve) => open.close(resolve))
  }
  rmSync(dataDir, { recursive: true, force: true })
})

const writeToken = (token: string) => {
  mkdirSync(dirname(runnerTokenPath(dataDir)), { recursive: true })
  writeFileSync(runnerTokenPath(dataDir), token)
}

async function serve(reply: Reply): Promise<void> {
  writeToken(TOKEN)
  server = createServer(async (req: IncomingMessage, res) => {
    let body = ''
    for await (const chunk of req.setEncoding('utf8')) body += chunk
    const request = { method: req.method!, url: req.url!, auth: req.headers.authorization, body }
    seen.push(request)
    reply(res, request)
  })
  await new Promise<void>((resolve) => server!.listen(runnerPipe(dataDir), resolve))
}

const send = (status: number, body: unknown) => (res: ServerResponse) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
}

const client = (timeoutMs?: number) => new RunnerClient({ dataDir, timeoutMs })

/** 거부한 오류의 메시지. 성공하면 시험을 실패시킨다. */
const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => expect.unreachable('거부해야 합니다'),
    (error: Error) => error.message,
  )

describe('정상 응답', () => {
  test('요청마다 토큰을 붙여 보낸다', async () => {
    await serve((res, { url }) => {
      if (url === '/v1/health') return send(200, { protocol: 1, pid: 7, running: 0 })(res)
      if (url === '/v1/jobs/query') return send(200, exited)(res)
      send(200, {})(res)
    })
    const runner = client()

    await expect(runner.health()).resolves.toEqual({ protocol: 1, pid: 7, running: 0 })
    await expect(runner.start(spec)).resolves.toBeUndefined()
    await expect(runner.query('job-1')).resolves.toEqual(exited)
    await expect(runner.kill('job-1')).resolves.toBeUndefined()

    expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'GET /v1/health', 'POST /v1/jobs/start', 'POST /v1/jobs/query', 'POST /v1/jobs/kill',
    ])
    expect(seen.every(({ auth }) => auth === `Bearer ${TOKEN}`)).toBe(true)
    expect(seen.slice(1).map(({ body }) => JSON.parse(body))).toEqual([spec, { jobId: 'job-1' }, { jobId: 'job-1' }])
  })

  // 연결을 다시 쓰면 서버가 놀던 연결을 닫은 직후의 요청이 EPIPE로 거부된다.
  test('요청마다 새 연결을 연다', async () => {
    await serve(send(200, {}))
    let connections = 0
    server!.on('connection', () => connections++)
    const runner = client()
    await runner.kill('job-1')
    await runner.kill('job-1')
    expect(connections).toBe(2)
  })

  test('토큰이 바뀌면 다음 요청은 새 토큰을 쓴다', async () => {
    await serve(send(200, {}))
    const runner = client()
    await runner.kill('job-1')
    writeToken('renewed-token\n')
    await runner.kill('job-1')
    expect(seen.map(({ auth }) => auth)).toEqual([`Bearer ${TOKEN}`, 'Bearer renewed-token'])
  })
})

describe('거부', () => {
  test('연결할 서버가 없다', async () => {
    writeToken(TOKEN)
    expect(await rejection(client().query('job-1'))).toMatch(/통신할 수 없습니다.*ENOENT/)
  })

  test('토큰 파일이 없다', async () => {
    expect(await rejection(client().query('job-1'))).toMatch(/토큰을 읽을 수 없습니다/)
  })

  test('토큰에 헤더로 쓸 수 없는 글자가 있어도 토큰은 오류에 남지 않는다', async () => {
    writeToken('secret\u0001value')
    const message = await rejection(client().query('job-1'))
    expect(message).not.toContain('secret')
  })

  test('500이면 상태 코드를 알린다', async () => {
    await serve(send(500, 'Internal Server Error'))
    expect(await rejection(client().query('job-1'))).toMatch(/500/)
  })

  test('실패 응답의 이유를 메시지에 넣는다', async () => {
    await serve(send(400, { error: '작업 폴더를 만들 수 없습니다' }))
    expect(await rejection(client().start(spec))).toContain('작업 폴더를 만들 수 없습니다')
  })

  test('서버가 토큰을 되돌려 보내도 오류에 남기지 않는다', async () => {
    await serve(send(401, { error: `bad token ${TOKEN}` }))
    const message = await rejection(client().query('job-1'))
    expect(message).toContain('bad token')
    expect(message).not.toContain(TOKEN)
  })

  test.each([
    ['JSON이 아니다', `not json ${TOKEN}`, /응답을 읽을 수 없습니다: \/v1\/jobs\/query/],
    ['outputExceeded가 빠졌다', { ...exited, outputExceeded: undefined }, /응답을 읽을 수 없습니다: \/v1\/jobs\/query/],
    ['1 MiB를 넘는다', { ...exited, outputTail: 'a'.repeat(1024 * 1024) }, /응답이 1 MiB를 넘습니다/],
  ])('응답이 %s', async (_, body, expected) => {
    await serve(send(200, body))
    const message = await rejection(client().query('job-1'))
    expect(message).toMatch(expected)
    expect(message).not.toContain(TOKEN)
  })

  test('start의 응답이 객체가 아니다', async () => {
    await serve(send(200, 'null'))
    await expect(client().start(spec)).rejects.toThrow()
  })

  test('응답하지 않으면 timeoutMs 뒤에 거부한다', async () => {
    await serve(() => {})
    expect(await rejection(client(100).query('job-1'))).toMatch(/100 ms/)
  })

  test('본문을 끝까지 보내지 않아도 timeoutMs 뒤에 거부한다', async () => {
    await serve((res) => {
      res.writeHead(200)
      res.write('{"state":')
    })
    expect(await rejection(client(200).query('job-1'))).toMatch(/200 ms/)
  })

  test('본문을 보내다 끊기면 거부한다', async () => {
    await serve((res) => {
      res.writeHead(200, { 'content-length': '100' })
      res.write('{"state":', () => res.destroy())
    })
    await expect(client().query('job-1')).rejects.toThrow()
  })
})
