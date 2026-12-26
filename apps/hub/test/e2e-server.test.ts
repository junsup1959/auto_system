import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { eventsAfter, hubPaths, openDb } from '../src/index.ts'
import { alive, Gate, MAIN, Proc, RUNNER, until } from './processes.ts'
import { call, makeRoot, makeUser, openStream, PASSWORD, type Reply, signIn, type Stream, web } from './server-client.ts'

// 실제 main.ts와 Runner를 띄워 사용자가 하는 일을 HTTP와 WebSocket으로만 한다. lease도 운영 값(15초)이다.
vi.setConfig({ testTimeout: 90_000 })

/** 강제 종료한 Hub의 lease가 끝나기를 기다린다. */
const TAKEOVER_MS = 30_000

async function setup() {
  const { tmp, root } = makeRoot()
  const paths = hubPaths(root)
  const code = await makeUser(root)
  const gate = new Gate(join(tmp, '문'))
  const reports = join(tmp, '보고서 폴더')
  mkdirSync(reports)
  const procs: Proc[] = []
  const streams: Stream[] = []
  let port = 0
  let cookie = ''
  const launch = (args: string[]) => {
    const proc = new Proc(args)
    procs.push(proc)
    return proc
  }

  const env = {
    gate, reports, paths,
    async startRunner(): Promise<void> {
      const runner = launch([RUNNER, paths.dataDir])
      await runner.wait('Runner 준비', () => runner.stdout.includes('\n'))
    },
    async startHub(): Promise<Proc> {
      const hub = launch([MAIN, root])
      port = Number((await hub.wait('Hub 준비', () => /^Hub가 준비됐습니다: http:\/\/127\.0\.0\.1:(\d+)$/m.exec(hub.stdout), TAKEOVER_MS))[1])
      return hub
    },
    async signIn(): Promise<void> {
      const used = code()
      cookie = await signIn(port, used)
      env.secrets.push(used, cookie.split('=')[1]!)
    },
    secrets: [PASSWORD] as string[],
    /** 로그인한 요청. 기대한 상태가 아니면 본문을 보여 준다. */
    async api(method: string, path: string, status: number, body?: unknown, headers: Record<string, string> = {}): Promise<Reply['body']> {
      const res = await call(port, method, `/api${path}`, { ...web, cookie, ...headers }, body)
      expect([res.status, res.status === status ? '' : res.body]).toEqual([status, ''])
      return res.body
    },
    anonymous: (method: string, path: string, body?: unknown) => call(port, method, path, web, body),
    async stream(after?: number, as = cookie): Promise<Stream> {
      const stream = await openStream(port, as, after)
      streams.push(stream)
      return stream
    },
    /** 업무를 만들어 켜고 실행한다. 스크립트는 문을 열 때까지 끝나지 않는다. */
    async startWork(): Promise<string> {
      await env.api('POST', '/projects', 201, { id: 'p', name: '프로젝트' })
      const yaml = `id: weekly
name: 주간 보고서
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
triggers: []
steps:
  - { id: collect, kind: script, run: 수집 1.mjs, output: total.txt, timeoutSec: 60 }
  - { id: verify, kind: check, needs: [collect], run: 검사.mjs }
  - { id: confirm, kind: approval, needs: [verify], show: [total.txt, verify] }
  - { id: publish, kind: action, needs: [confirm], action: file.publish, artifact: total.txt, target: reports }
targets:
  reports: { kind: folder, path: ${JSON.stringify(reports)} }
`
      const verify = `import { readFileSync } from 'node:fs'
import { join } from 'node:path'
if (readFileSync(join(process.env.HUB_OUT, 'total.txt'), 'utf8') !== '42') process.exit(1)
`
      const files = { 'scripts/수집 1.mjs': gate.script(), 'scripts/검사.mjs': verify }
      await env.api('POST', '/works', 201, { yaml, files })
      await env.api('POST', '/works/weekly/activate', 204)
      return (await env.api('POST', '/works/weekly/runs', 201, {}, { 'idempotency-key': 'k1' })).runId
    },
    /** 승인을 기다릴 때까지 보고 승인한 뒤 끝날 때까지 본다. */
    async finish(runId: string, stream: Stream): Promise<void> {
      const status = (to: string) => until(`실행 ${to}`, () => {
        if (stream.code !== undefined) throw new Error(`연결이 끊겼다: ${stream.code}`)
        return stream.events.some((e) => e.event === 'run.status' && e.runId === runId && (e.payload as { to: string }).to === to)
      })
      await status('waiting_approval')
      expect(readdirSync(reports)).toEqual([])
      const { approvals } = await env.api('GET', '/snapshot', 200)
      expect(approvals).toHaveLength(1)
      const decided = await env.api('POST', `/approvals/${approvals[0].id}/decision`, 200, { verdict: 'approve', artifactHash: approvals[0].artifactHash })
      expect(decided).toEqual({ applied: true, state: 'approved' })
      await status('succeeded')

      const { run, steps } = await env.api('GET', `/runs/${runId}`, 200)
      expect(run.status).toBe('succeeded')
      expect(steps.map((s: { key: string; status: string; attempt: number }) => [s.key, s.status, s.attempt]))
        .toEqual(['collect', 'verify', 'confirm', 'publish'].map((key) => [key, 'succeeded', 1]))
      expect(readdirSync(reports)).toEqual(['total.txt'])
      expect(readFileSync(join(reports, 'total.txt'), 'utf8')).toBe('42')
      expect(gate.starts()).toHaveLength(1)
    },
    /** DB에 남은 이벤트의 번호 */
    seqs(): number[] {
      const db = openDb(paths.db)
      try {
        return eventsAfter(db, 0).map((e) => e.seq)
      } finally {
        db.close()
      }
    },
    async close(): Promise<void> {
      for (const { ws } of streams) ws.terminate()
      await Promise.all(procs.map((proc) => proc.crash()))
      await until('스크립트 종료', () => gate.starts().every((pid) => !alive(pid)))
      rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
      expect(procs.map((proc) => proc.stderr).join('')).toBe('')
      const printed = procs.map((proc) => proc.stdout).join('')
      for (const secret of env.secrets) expect(printed).not.toContain(secret)
    },
  }
  return env
}

type Env = Awaited<ReturnType<typeof setup>>

/** 시험이 실패해도 띄운 프로세스를 모두 끝낸다. */
const using = (work: (env: Env) => Promise<void>) => async () => {
  const env = await setup()
  try {
    await work(env)
  } finally {
    await env.close()
  }
}

test.concurrent('로그인해서 업무를 만들고 실행하고 승인하면 파일이 저장된다', using(async (env) => {
  await Promise.all([env.startRunner(), env.startHub()])

  // 로그인하지 않으면 아무것도 읽거나 바꿀 수 없다.
  for (const [method, path, body] of [['GET', '/api/snapshot'], ['GET', '/api/works'], ['POST', '/api/projects', { id: 'x', name: 'x' }]] as const) {
    expect(await env.anonymous(method, path, body)).toMatchObject({ status: 401, body: { error: '로그인이 필요합니다' } })
  }
  await expect(env.stream(0, '')).rejects.toThrow('401')
  await env.signIn()
  expect(await env.api('GET', '/projects', 200)).toEqual({ projects: [] })

  const { seq } = await env.api('GET', '/snapshot', 200)
  const stream = await env.stream(seq)
  const runId = await env.startWork()
  await env.gate.started()
  env.gate.open()
  await env.finish(runId, stream)
  expect(stream.events.map((e) => e.seq)).toEqual(env.seqs().filter((n) => n > seq))
}))

test.concurrent('실행 도중 강제 종료하고 다시 띄우면 로그인과 이벤트가 이어지고 스크립트는 한 번만 돈다', using(async (env) => {
  const [, first] = await Promise.all([env.startRunner(), env.startHub()])
  await env.signIn()
  const before = await env.stream(0)
  const runId = await env.startWork()
  const pid = await env.gate.started()
  await until('시작한 이벤트', () => before.events.some((e) => e.event === 'step.status' && (e.payload as { to: string }).to === 'running'))
  await first.crash()
  await until('연결이 끊김', () => before.code === 1006)
  expect(alive(pid)).toBe(true)

  await env.startHub()
  const after = await env.stream(before.events.at(-1)!.seq)
  expect(alive(pid)).toBe(true)
  env.gate.open()
  // 같은 쿠키로 승인까지 한다.
  await env.finish(runId, after)
  expect([...before.events, ...after.events].map((e) => e.seq)).toEqual(env.seqs())
  expect([before.resets, after.resets]).toEqual([0, 0])
}))
