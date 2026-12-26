import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { type Db, hubPaths, openDb, RunnerClient, type WorkFiles } from '../src/index.ts'
import type { Requests } from './hub-process.ts'
import { alive, Gate, Proc, RUNNER, until } from './processes.ts'
import { makeRoot } from './server-client.ts'

// 실제 Runner, Hub, 스크립트 프로세스를 띄운다. Runner의 데이터 폴더는 운영 폴더에서 정해지므로 시험마다 Runner가 따로다.
vi.setConfig({ testTimeout: 40_000, hookTimeout: 60_000 })

/** 다시 뜬 Runner는 준비되기 전에 남은 프로그램을 최대 30초 동안 조회한다. */
const RUNNER_READY_MS = 35_000
/** 이 시험 안에서 차례로 기다리는 시간을 모두 더한 것보다 길다. 먼저 끝나면 정리가 시험 밖에서 돈다. */
const RUNNER_CRASH_MS = 300_000

const HUB = join(import.meta.dirname, 'hub-process.ts')

/** 시험용 Hub. 요청을 IPC로 보낸다. */
class HubProc extends Proc {
  private readonly messages: { ready?: true; id?: number; value?: string; error?: string }[] = []
  private asked = 0

  constructor(args: string[]) {
    super(args)
    this.child.on('message', (message) => this.messages.push(message as object))
  }

  hubReady = () => this.wait('Hub 준비', () => this.messages.some((m) => m.ready))

  async ask<K extends keyof Requests>(name: K, ...args: Parameters<Requests[K]>): Promise<string> {
    const id = ++this.asked
    this.child.send({ id, name, args })
    const { value, error } = await this.wait(name, () => this.messages.find((m) => m.id === id))
    if (error !== undefined) throw new Error(error)
    return value!
  }
}

/** 운영 폴더 하나와 그 폴더의 Runner, Hub */
function setupEnv() {
  const { tmp, root, workspaces } = makeRoot()
  const paths = hubPaths(root)
  const procs: Proc[] = []
  const gates: Gate[] = []
  const launch = <P extends Proc>(proc: P): P => {
    procs.push(proc)
    return proc
  }
  let reader: Db | undefined
  const db = (): Db => (reader ??= openDb(paths.db))
  const all = <T>(sql: string, ...args: string[]) => db().prepare(sql).all(...args) as T[]

  return {
    tmp, workspaces, all, client: new RunnerClient({ dataDir: paths.dataDir }),
    async startRunner(): Promise<Proc> {
      const runner = launch(new Proc([RUNNER, paths.dataDir]))
      await runner.wait('Runner 준비', () => runner.stdout.includes('\n'), RUNNER_READY_MS)
      return runner
    },
    /** 다시 부르면 새 프로세스가 같은 저장소를 이어받는다. */
    async boot(): Promise<HubProc> {
      const hub = launch(new HubProc([HUB, root]))
      await hub.hubReady()
      return hub
    },
    status: (runId: string) => db().prepare('SELECT status FROM runs WHERE id = ?').pluck().get(runId) as string,
    /** 단계마다 'id 상태'. 되풀이한 시도도 모두 나온다. */
    steps: (runId: string) => all<{ s: string }>(`SELECT step_key || ' ' || status AS s FROM steps WHERE run_id = ? ORDER BY rowid`, runId).map((r) => r.s),
    stepId: (runId: string, key: string) => db().prepare('SELECT id FROM steps WHERE run_id = ? AND step_key = ?').pluck().get(runId, key) as string,
    events: (runId: string, type: string) =>
      all<{ payload: string }>('SELECT payload FROM events WHERE run_id = ? AND type = ? ORDER BY seq', runId, type).map((r) => JSON.parse(r.payload)),
    gate(name: string): Gate {
      const gate = new Gate(join(tmp, name))
      gates.push(gate)
      return gate
    },
    async close(): Promise<void> {
      // Runner를 끝내면 직접 띄운 스크립트도 함께 끝난다.
      await Promise.all(procs.map((proc) => proc.crash()))
      reader?.close()
      await until('스크립트 종료', () => gates.every((gate) => gate.starts().every((pid) => !alive(pid))))
      rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
      expect(procs.map((proc) => proc.stderr).join('')).toBe('')
    },
  }
}

type Env = ReturnType<typeof setupEnv>

/** 시험이 실패해도 띄운 프로세스를 모두 끝낸다. */
const using = (work: (env: Env) => Promise<void>) => async () => {
  const env = setupEnv()
  try {
    await work(env)
  } finally {
    await env.close()
  }
}

const head = (id: string) => `id: ${id}
name: 주간 보고서
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
triggers: []
`

/** 앞 단계의 산출물을 읽는 다음 단계 */
const RENDER = `import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const [from, to] = ['report.md', 'total.txt'].map((name) => join(process.env.HUB_OUT, name))
let text
try { text = readFileSync(from, 'utf8') } catch { text = readFileSync(to, 'utf8') }
writeFileSync(join(process.env.HUB_OUT, 'report.txt'), '문서: ' + text)
`

/** 멈춰 있는 스크립트와 그 결과를 쓰는 다음 단계 */
function shortWork(id: string, gate: Gate, idempotent = false): [string, WorkFiles] {
  return [
    `${head(id)}steps:
  - { id: collect, kind: script, run: collect.mjs, output: total.txt, timeoutSec: 60${idempotent ? ', idempotent: true' : ''} }
  - { id: render, kind: script, needs: [collect], run: render.mjs, output: report.txt }
`,
    { 'scripts/collect.mjs': gate.script(), 'scripts/render.mjs': RENDER },
  ]
}

/** 이어받은 실행이 끝까지 갔고 스크립트는 한 번만 시작했다. */
async function expectFinished(proc: Proc, hub: Env, runId: string, gate: Gate): Promise<void> {
  await proc.wait('실행의 끝', () => ['succeeded', 'failed', 'needs_check'].includes(hub.status(runId)))
  expect(hub.steps(runId)).toEqual(['collect succeeded', 'render succeeded'])
  expect(hub.status(runId)).toBe('succeeded')
  expect(gate.starts()).toHaveLength(1)
  const result = hub.all<{ result: string }>(`SELECT result FROM steps WHERE run_id = ? AND step_key = 'collect'`, runId)[0]!
  expect(JSON.parse(result.result)).toMatchObject({ exitCode: 0, outputTail: '다 모았습니다\n' })
  expect(readFileSync(join(hub.workspaces, hub.all<{ id: string }>('SELECT id FROM works')[0]!.id, 'runs', runId, 'out', 'report.txt'), 'utf8')).toBe('문서: 42')
}

describe('실제 프로세스로', () => {
  test.concurrent('문서 업무가 실제 .mjs와 .ps1 스크립트로 끝까지 간다', using(async (env) => {
    await env.startRunner()
    const reports = join(env.tmp, '보고서 폴더')
    mkdirSync(reports)
    const gate = env.gate('문서')
    gate.open()
    const yaml = `${head('weekly')}steps:
  - { id: collect, kind: script, run: 수집 1.mjs, output: total.txt }
  - { id: draft, kind: agent, needs: [collect], goal: "보고서 초안 작성", output: report.md }
  - { id: verify, kind: check, needs: [draft], run: 검사 1.ps1 }
  - { id: render, kind: script, needs: [verify], run: render.mjs, output: report.txt }
  - { id: confirm, kind: approval, needs: [render], show: [report.txt, verify] }
  - { id: publish, kind: action, needs: [confirm], action: file.publish, artifact: report.txt, target: reports }
targets:
  reports: { kind: folder, path: ${JSON.stringify(reports)} }
`
    // Windows PowerShell 5.1은 BOM이 없는 파일을 ANSI로 읽어 한글이 깨진다.
    const verify = `\uFEFF$text = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $env:HUB_OUT 'report.md')
if ($text -cne '이번 주 합계: 42') { Write-Output "숫자가 맞지 않습니다: $text"; exit 1 }
Write-Output '숫자가 맞습니다'
`
    const proc = await env.boot()
    const runId = await proc.ask('start', yaml, { 'scripts/수집 1.mjs': gate.script(), 'scripts/검사 1.ps1': verify, 'scripts/render.mjs': RENDER })

    const approval = await proc.wait('승인 요청이나 실행의 끝', () =>
      env.all<{ id: string; artifact_hash: string }>('SELECT id, artifact_hash FROM approvals')[0] ?? (['failed', 'needs_check'].includes(env.status(runId)) && 'stopped'))
    if (approval === 'stopped') throw new Error(JSON.stringify([env.steps(runId), env.events(runId, 'step.status')]))
    expect(env.status(runId)).toBe('waiting_approval')
    expect(readdirSync(reports)).toEqual([])
    expect(await proc.ask('approve', approval.id, approval.artifact_hash)).toBe('approved')
    await proc.wait('실행의 끝', () => env.status(runId) === 'succeeded')

    expect(env.steps(runId)).toEqual(['collect', 'draft', 'verify', 'render', 'confirm', 'publish'].map((key) => `${key} succeeded`))
    expect(readdirSync(reports)).toEqual(['report.txt'])
    expect(readFileSync(join(reports, 'report.txt'), 'utf8')).toBe('문서: 이번 주 합계: 42')
    // PowerShell은 CP949로 출력한다. 한글이 그대로 남아야 한다.
    expect(await env.client.query(env.stepId(runId, 'verify'))).toMatchObject({ exitCode: 0, outputTail: expect.stringContaining('숫자가 맞습니다') })
    expect(gate.starts()).toHaveLength(1)
  }))

  test.concurrent('도는 중이던 스크립트를 새 Hub가 이어받는다', using(async (env) => {
    await env.startRunner()
    const gate = env.gate('이어받기 문')
    const first = await env.boot()
    const runId = await first.ask('start', ...shortWork('takeover', gate))
    const pid = await gate.started()
    await first.crash()
    expect(alive(pid)).toBe(true)

    const second = await env.boot()
    expect(env.all('SELECT holder, epoch FROM leases')).toEqual([{ holder: expect.stringMatching(`^hub-${second.child.pid}-`), epoch: 2 }])
    // 새 Hub가 한 번 살펴본 뒤에도 같은 프로세스가 돌고 있다.
    expect(env.steps(runId)).toEqual(['collect running', 'render pending'])
    expect(await env.client.query(env.stepId(runId, 'collect'))).toEqual({ state: 'running' })
    expect(alive(pid)).toBe(true)

    gate.open()
    await expectFinished(second, env, runId, gate)
  }))

  test.concurrent('꺼져 있는 동안 끝난 스크립트의 결과를 새 Hub가 받는다', using(async (env) => {
    await env.startRunner()
    const gate = env.gate('꺼진 동안 문')
    const first = await env.boot()
    const runId = await first.ask('start', ...shortWork('offline', gate))
    await gate.started()
    await first.crash()

    gate.open()
    const jobId = env.stepId(runId, 'collect')
    await until('스크립트의 끝', async () => (await env.client.query(jobId)).state === 'exited')
    expect(env.steps(runId)).toEqual(['collect running', 'render pending'])

    await expectFinished(await env.boot(), env, runId, gate)
  }))

  test.concurrent('Runner를 강제 종료하면 되풀이할 수 있는 스크립트만 한 번 더 실행한다', { timeout: RUNNER_CRASH_MS }, using(async (env) => {
    const once = env.gate('한 번만')
    const again = env.gate('되풀이')
    const [runner, proc] = await Promise.all([env.startRunner(), env.boot()])
    const onceRun = await proc.ask('start', ...shortWork('once', once))
    const againRun = await proc.ask('start', ...shortWork('again', again, true))
    const pids = await Promise.all([once.started(), again.started()])

    await runner.crash()
    // 직접 띄운 스크립트는 Runner와 함께 죽는다.
    await until('스크립트 종료', () => !pids.some(alive))
    await proc.wait('연결 실패 기록', () => [onceRun, againRun].every((id) => env.events(id, 'runner.unreachable').length > 0))
    // 닿지 못하는 동안에는 결과를 정하지 않는다.
    expect([onceRun, againRun].map(env.status)).toEqual(['running', 'running'])

    await env.startRunner()
    await again.started(2)
    again.open()
    await proc.wait('두 실행의 끝', () => env.status(againRun) === 'succeeded' && env.status(onceRun) !== 'running')

    expect(env.steps(againRun)).toEqual(['collect succeeded', 'render succeeded'])
    expect(again.starts()).toHaveLength(2)
    expect(env.steps(onceRun)).toEqual(['collect needs_check', 'render pending'])
    expect(env.status(onceRun)).toBe('needs_check')
    expect(once.starts()).toHaveLength(1)
    expect(await env.client.query(env.stepId(onceRun, 'collect'))).toEqual({ state: 'unknown' })
  }))
})
