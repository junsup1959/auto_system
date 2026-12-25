import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { type ClientRequest, type IncomingMessage, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { RunnerClient } from '@hub/hub'
import { type JobReport, type JobSpec, RUNNER_PROTOCOL, runnerPipe, runnerTokenPath } from '@hub/protocol'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { Jobs } from '../src/jobs.ts'
import { isAlive, killTree } from '../src/processes.ts'
import { startServer } from '../src/server.ts'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const MAIN = join(import.meta.dirname, '../src/main.ts')
const SECRET = 'env-secret-1f0c'
const FOREVER = 'setInterval(() => {}, 1000)'

interface Runner {
  child: ChildProcess
  stdout: string
  stderr: string
  /** 끝났으면 종료 코드 */
  code?: number | null
}

let root: string
let dataDir: string
let runners: Runner[]
let servers: { close(): Promise<void> }[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hub 서버 '))
  dataDir = join(root, 'data 폴더')
  runners = []
  servers = []
})

afterEach(async () => {
  for (const { child, code } of runners) if (code === undefined) await killTree(child.pid!).catch(() => {})
  await until(() => runners.every(({ code }) => code !== undefined))
  for (const server of servers) await server.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

async function until(done: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms
  while (!(await done())) {
    if (Date.now() > end) throw new Error('조건이 제한 시간 안에 이루어지지 않았다')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const run = (...args: string[]) => launch([MAIN, ...args])

function launch(args: string[]): Runner {
  const child = spawn(process.execPath, args, {
    cwd: root, env: { ...process.env, RUNNER_SECRET: SECRET }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  const runner: Runner = { child, stdout: '', stderr: '' }
  child.stdout.setEncoding('utf8').on('data', (text) => (runner.stdout += text))
  child.stderr.setEncoding('utf8').on('data', (text) => (runner.stderr += text))
  child.on('close', (code) => (runner.code = code))
  runners.push(runner)
  return runner
}

async function ready(dir = dataDir, runner = run(dir)): Promise<Runner> {
  await until(() => runner.stdout.includes('\n') || runner.code !== undefined)
  expect(runner.stderr).toBe('')
  return runner
}

async function ended(runner: Runner): Promise<Runner> {
  await until(() => runner.code !== undefined)
  return runner
}

const client = (dir = dataDir) => new RunnerClient({ dataDir: dir })
const tokenOf = (dir = dataDir) => readFileSync(runnerTokenPath(dir), 'utf8')
const logText = () => readFileSync(join(dataDir, 'runner', 'runner.log'), 'utf8')

const spec = (jobId: string, code: string, more: Partial<JobSpec> = {}): JobSpec => ({
  jobId, command: [process.execPath, '-e', code], cwd: root, env: {}, timeoutSec: 60, maxOutputBytes: 1_000_000, ...more,
})

type Answer = { status: number; body: { error?: string } & Record<string, unknown> }
type Raw = { token?: string | null; body?: string; send?: (req: ClientRequest) => void }

/** RunnerClient가 보내지 않는 요청을 보낸다. token이 null이면 인증 헤더를 뺀다. */
async function raw(method: string, path: string, { token = tokenOf(), body, send }: Raw = {}): Promise<Answer> {
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const headers = token === null ? {} : { authorization: `Bearer ${token}` }
    const req = request({ socketPath: runnerPipe(dataDir), method, path, headers, agent: false, timeout: 10_000 }, resolve)
    req.on('error', reject).on('timeout', () => req.destroy(new Error('답이 없다')))
    if (send) send(req)
    else req.end(body)
  })
  let text = ''
  for await (const chunk of res.setEncoding('utf8')) text += chunk
  return { status: res.statusCode!, body: JSON.parse(text) }
}

describe('Runner 프로세스', () => {
  test('준비되면 한 줄을 출력하고 작업을 시작, 조회, 종료한다', async () => {
    const runner = await ready()
    expect(runner.stdout).toMatch(/^Runner가 준비됐습니다: .*data 폴더\n$/)
    expect(await client().health()).toEqual({ protocol: RUNNER_PROTOCOL, pid: runner.child.pid, running: 0 })
    expect(await client().query('none')).toEqual({ state: 'unknown' })

    await client().start(spec('quick', 'console.log("끝")'))
    await until(async () => (await client().query('quick')).state === 'exited')
    expect(await client().query('quick')).toMatchObject({ exitCode: 0, outputTail: '끝\n' })

    await client().start(spec('long', FOREVER))
    expect(await client().query('long')).toEqual({ state: 'running' })
    expect((await client().health()).running).toBe(1)
    await client().kill('long')
    await until(async () => (await client().query('long')).state === 'exited')
    expect(await client().query('long')).toMatchObject({ exitCode: null })
  })

  test('토큰을 32바이트로 한 번만 만든다', async () => {
    const first = await ready()
    const token = tokenOf()
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    first.child.kill()
    await ended(first)
    await ready()
    expect(tokenOf()).toBe(token)
    expect(readdirSync(join(dataDir, 'runner'))).toEqual(['token'])
  })

  test.each(['', 'short', 'x'.repeat(64)])('쓸 수 없는 토큰 파일은 새로 만든다: %j', async (bad) => {
    mkdirSync(join(dataDir, 'runner'), { recursive: true })
    writeFileSync(runnerTokenPath(dataDir), bad)
    await ready()
    expect(tokenOf()).toMatch(/^[0-9a-f]{64}$/)
    await client().health()
  })

  test('같은 폴더의 두 번째는 아무것도 바꾸지 않고 끝나고 첫 번째는 계속 동작한다', async () => {
    const first = await ready()
    // 두 번째가 토큰을 다시 만들거나 작업을 되찾으면 드러난다.
    const token = tokenOf()
    await client().start(spec('long', FOREVER))
    const files = () => readdirSync(join(dataDir, 'runner'), { recursive: true }).sort()
    const before = files()
    rmSync(runnerTokenPath(dataDir))

    const second = await ended(run(dataDir.toUpperCase()))
    expect(second.code).toBe(1)
    expect(second.stderr).toContain('이미 떠 있습니다')
    expect(second.stdout).toBe('')
    expect(existsSync(runnerTokenPath(dataDir))).toBe(false)

    writeFileSync(runnerTokenPath(dataDir), token)
    expect(files()).toEqual(before)
    expect(await client().health()).toMatchObject({ pid: first.child.pid, running: 1 })
  })

  test('다른 폴더면 함께 뜬다', async () => {
    const other = join(root, 'other')
    const [first, second] = [await ready(), await ready(other)]
    expect((await client().health()).pid).toBe(first.child.pid)
    expect((await client(other).health()).pid).toBe(second.child.pid)
    expect(tokenOf(other)).not.toBe(tokenOf())
  })

  test('도는 작업이 있으면 shutdown을 거절하고 없으면 0으로 끝난다', async () => {
    const runner = await ready()
    await client().start(spec('long', FOREVER))
    expect(await raw('POST', '/v1/shutdown')).toEqual({ status: 409, body: { error: '도는 작업이 1개 있습니다' } })
    expect(await client().query('long')).toEqual({ state: 'running' })
    await client().kill('long')
    await until(async () => (await client().health()).running === 0)

    expect(await raw('POST', '/v1/shutdown')).toEqual({ status: 200, body: {} })
    expect((await ended(runner)).code).toBe(0)
    expect(runner.stdout.split('\n')).toHaveLength(2)
    expect(runner.stderr).toBe('')
  })

  test('다시 떠서 되찾은 작업이 있어도 shutdown을 거절한다', async () => {
    const pidFile = join(root, 'pid')
    const first = await ready()
    const code = `const c = require('node:child_process').spawn(process.execPath, ['-e', '${FOREVER}'], { stdio: 'ignore', detached: true, windowsHide: true })
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); ${FOREVER}`
    await client().start(spec('left', code))
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '')
    const left = Number(readFileSync(pidFile, 'utf8'))
    try {
      first.child.kill()
      await ended(first)
      await ready()
      expect(await client().query('left')).toEqual({ state: 'running' })
      expect((await raw('POST', '/v1/shutdown')).status).toBe(409)
      await client().kill('left')
      await until(async () => (await client().query('left')).state === 'unknown')
    } finally {
      if (isAlive(left)) process.kill(left)
    }
  })

  test.each([[[]], [['']], [['a', 'b']]])('데이터 폴더를 하나 주지 않으면 사용법을 알리고 끝난다: %j', async (args) => {
    const runner = await ended(run(...args))
    expect(runner.code).toBe(1)
    expect(runner.stderr).toContain('사용법: node')
    expect(runner.stdout).toBe('')
    expect(readdirSync(root)).toEqual([])
  })

  test('작업 폴더를 읽을 수 없으면 이유를 남기고 끝난다', async () => {
    mkdirSync(join(dataDir, 'runner'), { recursive: true })
    writeFileSync(join(dataDir, 'runner', 'jobs'), '폴더가 아님')
    const runner = await ended(run(dataDir))
    expect(runner.code).toBe(1)
    expect(runner.stderr).toContain('작업 폴더를 읽을 수 없습니다')
    expect(logText()).toContain('작업 폴더를 읽을 수 없습니다')
    expect(runner.stdout).toBe('')
  })

  test('처리하지 못한 오류가 나도 위치를 남기고 계속 동작한다', async () => {
    const preload = join(root, 'preload.mjs')
    writeFileSync(
      preload,
      `import { existsSync } from 'node:fs'
const when = (file, act) => { const timer = setInterval(() => { if (existsSync(file)) { clearInterval(timer); act() } }, 20); timer.unref() }
when('throw', () => { throw new Error('${SECRET}\\n    at ${SECRET}') })
when('reject', () => { Promise.reject(new TypeError('${SECRET}')) })`,
    )
    const runner = await ready(dataDir, launch(['--import', pathToFileURL(preload).href, MAIN, dataDir]))
    const log = () => (existsSync(join(dataDir, 'runner', 'runner.log')) ? logText() : '')
    writeFileSync(join(root, 'throw'), '')
    await until(() => log().includes('preload.mjs:3'))
    writeFileSync(join(root, 'reject'), '')
    await until(() => log().includes('preload.mjs:4'))
    expect(log().match(/처리하지 못한 오류/g)).toHaveLength(2)
    expect(log()).toContain('예상하지 못한 오류 [TypeError]')
    expect(log()).not.toContain(SECRET)
    expect(await client().health()).toMatchObject({ pid: runner.child.pid })
    expect(runner.stderr).toBe('')
  })

  test('환경 변수의 값과 토큰을 기록과 응답에 남기지 않는다', async () => {
    await ready()
    const bad = { ...spec('bad', ''), env: { API_KEY: 12345678 } }
    const { status, body } = await raw('POST', '/v1/jobs/start', { body: JSON.stringify(bad) })
    expect(status).toBe(400)
    expect(body.error).toContain('env.API_KEY')
    expect(body.error).not.toContain('12345678')

    await client().start(spec('env', 'console.log(process.env.RUNNER_SECRET, process.env.API_KEY?.length)', { env: { API_KEY: 'api-secret-77' } }))
    await until(async () => (await client().query('env')).state === 'exited')
    expect(await client().query('env')).toMatchObject({ outputTail: 'undefined 13\n' })
    const token = tokenOf()
    for (const name of readdirSync(join(dataDir, 'runner'), { recursive: true, withFileTypes: true })) {
      if (!name.isFile() || name.name === 'token') continue
      const text = readFileSync(join(name.parentPath, name.name), 'utf8')
      for (const secret of [SECRET, 'api-secret-77', '12345678', token]) expect(text).not.toContain(secret)
    }
  })
})

describe('요청 검사', () => {
  const open = async () => servers.push(await startServer({ dataDir, jobs: new Jobs({ dataDir }) }))

  test('토큰이 없거나 틀리면 401이고 아무것도 실행하지 않는다', async () => {
    await open()
    const token = tokenOf()
    const body = JSON.stringify(spec('no', 'process.exit(0)'))
    for (const wrong of [null, '', 'x', `${token}0`, token.slice(1), token.toUpperCase().replace(/^./, 'x')]) {
      expect(await raw('POST', '/v1/jobs/start', { token: wrong, body })).toEqual({ status: 401, body: { error: '토큰이 맞지 않습니다' } })
      expect((await raw('POST', '/v1/shutdown', { token: wrong })).status).toBe(401)
    }
    // 다른 검사보다 먼저 본다.
    expect((await raw('GET', '/none', { token: null })).status).toBe(401)
    expect((await raw('POST', '/v1/jobs/start', { token: null, body: 'x'.repeat(3 * 1024 * 1024) })).status).toBe(401)
    expect(await client().query('no')).toEqual({ state: 'unknown' })
    expect(existsSync(join(dataDir, 'runner', 'jobs'))).toBe(false)
  })

  test.each(['', '{', '[]', 'null', '{"jobId":"../x"}', '{"jobId":"a"}'])('틀린 본문은 400이다: %s', async (body) => {
    await open()
    const { status, body: answer } = await raw('POST', '/v1/jobs/start', { body })
    expect(status).toBe(400)
    expect(answer.error).toMatch(/본문/)
    expect(existsSync(join(dataDir, 'runner', 'jobs'))).toBe(false)
  })

  test('1 MiB까지만 받고, 길이를 알리지 않아도 받은 만큼 센다', async () => {
    await open()
    const pad = (size: number) => '{"jobId":"a"}'.padEnd(size)
    expect((await raw('POST', '/v1/jobs/query', { body: pad(1024 * 1024) })).status).toBe(200)
    const tooBig = { status: 413, body: { error: '본문이 1 MiB를 넘습니다' } }
    expect(await raw('POST', '/v1/jobs/query', { body: pad(1024 * 1024 + 1) })).toEqual(tooBig)
    expect(await raw('POST', '/v1/jobs/query', { body: pad(8 * 1024 * 1024) })).toEqual(tooBig)
    // 끝을 알리지 않아도 넘은 즉시 답한다.
    expect(await raw('POST', '/v1/jobs/query', { send: (req) => void req.write('x'.repeat(1024 * 1024 + 1)) })).toEqual(tooBig)
  })

  test.each([
    ['GET', '/'], ['GET', '/v1/jobs/start'], ['POST', '/v1/health'], ['GET', '/v1/shutdown'], ['POST', '/v1/jobs/start/'],
    ['POST', '/v1/shutdown?now'],
  ])('모르는 주소는 404다: %s %s', async (method, path) => {
    await open()
    expect(await raw(method, path)).toEqual({ status: 404, body: { error: '모르는 요청입니다' } })
  })
})

describe('startServer', () => {
  /** 필요한 함수만 바꾼 Jobs */
  const fake = (parts: Partial<Record<keyof Jobs, unknown>>) =>
    ({
      recover: async () => {}, running: () => 0, query: (): JobReport => ({ state: 'unknown' }), start: () => {}, kill: () => {}, ...parts,
    }) as unknown as Jobs

  async function serve(parts: Partial<Record<keyof Jobs, unknown>>): Promise<void> {
    servers.push(await startServer({ dataDir, jobs: fake(parts) }))
  }

  test('recover가 끝나기 전의 요청은 503이다', async () => {
    let finish!: () => void
    const query = vi.fn(() => ({ state: 'unknown' }))
    const opening = serve({ recover: () => new Promise<void>((resolve) => (finish = resolve)), query })
    await until(() => existsSync(runnerTokenPath(dataDir)) && finish !== undefined)
    const body = '{"jobId":"a"}'
    expect(await raw('POST', '/v1/jobs/query', { body })).toEqual({ status: 503, body: { error: 'Runner가 아직 준비되지 않았습니다' } })
    expect((await raw('GET', '/none')).status).toBe(503)
    expect((await raw('GET', '/v1/health', { token: null })).status).toBe(401)
    expect(query).not.toHaveBeenCalled()
    finish()
    await opening
    expect(await raw('POST', '/v1/jobs/query', { body })).toEqual({ status: 200, body: { state: 'unknown' } })
  })

  test('recover가 실패하면 이유를 남기고 pipe를 닫는다', async () => {
    await expect(serve({ recover: () => Promise.reject(new Error('조회 실패')) })).rejects.toThrow('조회 실패')
    expect(logText()).toContain('조회 실패')
    await serve({})
    expect((await raw('GET', '/v1/health')).status).toBe(200)
  })

  test('pipe가 있으면 recover를 부르지 않고 아무것도 쓰지 않는다', async () => {
    await serve({})
    const token = tokenOf()
    const recover = vi.fn()
    await expect(serve({ recover })).rejects.toThrow('이미 떠 있습니다')
    expect(recover).not.toHaveBeenCalled()
    expect(tokenOf()).toBe(token)
    expect(existsSync(join(dataDir, 'runner', 'runner.log'))).toBe(false)
  })

  test('시작하거나 조회하지 못하면 이유와 함께 500으로 답하고 계속 동작한다', async () => {
    const fail = () => {
      throw new Error('작업 결과를 읽을 수 없습니다 [EBUSY]: C:/w/result.json')
    }
    await serve({ query: fail, start: fail })
    const answer = { status: 500, body: { error: '작업 결과를 읽을 수 없습니다 [EBUSY]: C:/w/result.json' } }
    expect(await raw('POST', '/v1/jobs/query', { body: '{"jobId":"a"}' })).toEqual(answer)
    expect(await raw('POST', '/v1/jobs/query', { body: '{"jobId":"a"}' })).toEqual(answer)
    expect(await raw('POST', '/v1/jobs/start', { body: JSON.stringify(spec('a', '')) })).toEqual(answer)
    expect((await raw('GET', '/v1/health')).status).toBe(200)
    // 엔진이 되풀이해 물어도 기록이 커지지 않는다. 조회와 시작이 한 번씩이다.
    expect(logText().match(/EBUSY/g)).toHaveLength(2)
  })

  test('예상하지 못한 오류의 메시지는 값이 들어갈 수 있어 옮기지 않는다', async () => {
    await serve({
      start: () => {
        throw Object.assign(new TypeError(`Received '${SECRET}'`), { code: 'ERR_INVALID_ARG_VALUE' })
      },
    })
    const { status, body } = await raw('POST', '/v1/jobs/start', { body: JSON.stringify(spec('a', '')) })
    expect(status).toBe(500)
    expect(body.error).toBe('예상하지 못한 오류 [TypeError ERR_INVALID_ARG_VALUE]')
    expect(logText()).toContain('ERR_INVALID_ARG_VALUE')
    expect(logText()).not.toContain(SECRET)
  })

  test('shutdown을 받아들인 뒤에는 이미 연결한 요청의 작업도 시작하지 않는다', async () => {
    const start = vi.fn()
    await serve({ start })
    let late!: ClientRequest
    const body = JSON.stringify(spec('late', ''))
    const starting = raw('POST', '/v1/jobs/start', { send: (req) => (late = req).write(body.slice(0, 10)) }).catch(() => undefined)
    await until(() => late.socket?.connecting === false)
    expect((await raw('GET', '/v1/health')).status).toBe(200) // 앞의 연결이 서버에 닿았다
    const down = raw('POST', '/v1/shutdown')
    down.then(() => late.end(body.slice(10))).catch(() => {})
    expect((await down).status).toBe(200)
    expect([undefined, 503]).toContain((await starting)?.status)
    expect(start).not.toHaveBeenCalled()
    await until(() => raw('GET', '/v1/health').then(() => false, () => true))
  })
})
