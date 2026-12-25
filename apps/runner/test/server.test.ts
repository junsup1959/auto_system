import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { jobDir, type JobReport, runnerTokenPath } from '@hub/protocol'
import { describe, expect, test, vi } from 'vitest'
import { Jobs } from '../src/jobs.ts'
import { isAlive } from '../src/processes.ts'
import { SAME_FAILURE_MS, startServer } from '../src/server.ts'
import {
  client, dataDir, ended, FOREVER, launch, logText, MAIN, raw, ready, root, run, SECRET, servers, setupServers, spec, tokenOf, until,
} from './server-setup.ts'

setupServers()

describe('Runner 프로세스', () => {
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
      recover: async () => {}, running: () => 0, query: (): JobReport => ({ state: 'unknown' }), start: () => {}, kill: () => {},
      saveUnsaved: () => 0, ...parts,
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

  test('다른 오류와 번갈아 나도 10분에 한 번만 남긴다', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await serve({
        query: (jobId: string) => {
          throw new Error(`읽을 수 없음 <${jobId}>`)
        },
      })
      const ask = async () => {
        for (const jobId of ['a', 'b', 'a', 'b']) await raw('POST', '/v1/jobs/query', { body: JSON.stringify({ jobId }) })
        return ['<a>', '<b>'].map((each) => logText().split(each).length - 1)
      }
      expect(await ask()).toEqual([1, 1])
      vi.setSystemTime(Date.now() + SAME_FAILURE_MS - 1000)
      expect(await ask()).toEqual([1, 1])
      vi.setSystemTime(Date.now() + 1000)
      expect(await ask()).toEqual([2, 2])
    } finally {
      vi.useRealTimers()
    }
  })

  test('요청한 쪽이 도중에 끊은 것은 남기지 않는다', async () => {
    await serve({})
    let received: IncomingMessage | undefined
    const onRequest = (message: unknown) => (received = (message as { request: IncomingMessage }).request)
    subscribe('http.server.request.start', onRequest)
    try {
      let req!: ClientRequest
      const asking = raw('POST', '/v1/jobs/query', { send: (each) => (req = each).write('{"jobId"') }).catch(() => 'aborted')
      await until(() => received !== undefined)
      req.destroy()
      expect(await asking).toBe('aborted')
      await until(() => received!.closed)
    } finally {
      unsubscribe('http.server.request.start', onRequest)
    }
    expect((await raw('GET', '/v1/health')).status).toBe(200)
    expect(existsSync(join(dataDir, 'runner', 'runner.log'))).toBe(false)
  })

  test('저장하지 못한 결과가 있으면 shutdown을 거절하고, 다시 저장한 뒤에 끝난다', async () => {
    servers.push(await startServer({ dataDir, jobs: new Jobs({ dataDir }) }))
    // 폴더가 있으면 그 이름으로 결과를 저장할 수 없다.
    const blocker = join(jobDir(dataDir, 'kept'), 'result.json')
    await client().start(spec('kept', `require('node:fs').mkdirSync(${JSON.stringify(blocker)}); process.exit(3)`))
    await until(async () => (await client().query('kept')).state === 'exited')
    expect(await raw('POST', '/v1/shutdown')).toEqual({
      status: 409, body: { error: '저장하지 못한 작업 결과가 1개 있습니다. 데이터 폴더에 쓸 수 있는지 확인하세요' },
    })
    expect(await client().query('kept')).toMatchObject({ state: 'exited', exitCode: 3 })

    rmdirSync(blocker)
    expect((await raw('POST', '/v1/shutdown')).status).toBe(200)
    expect(JSON.parse(readFileSync(blocker, 'utf8'))).toMatchObject({ state: 'exited', exitCode: 3 })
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
