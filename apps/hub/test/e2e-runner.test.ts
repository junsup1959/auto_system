import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { type Db, openDb, RunnerClient, type WorkFiles } from '../src/index.ts'
import type { Requests } from './hub-process.ts'

// 실제 Runner, Hub, 스크립트 프로세스를 띄운다. Hub는 Runner 패키지에 의존하지 않으므로 경로로 띄운다.
vi.setConfig({ testTimeout: 40_000, hookTimeout: 60_000 })

/** 다시 뜬 Runner는 준비되기 전에 남은 프로그램을 최대 30초 동안 조회한다. */
const RUNNER_READY_MS = 35_000
/** 이 시험 안에서 차례로 기다리는 시간을 모두 더한 것보다 길다. 먼저 끝나면 정리가 시험 밖에서 돈다. */
const RUNNER_CRASH_MS = 300_000

const RUNNER = join(import.meta.dirname, '../../runner/src/main.ts')
const HUB = join(import.meta.dirname, 'hub-process.ts')

type Seen<T> = Exclude<T, false | null | undefined>

/** 참인 값을 돌려줄 때까지 되풀이해 본다. */
async function until<T>(what: string, look: () => T | Promise<T>, ms = 20_000): Promise<Seen<T>> {
  const end = Date.now() + ms
  for (;;) {
    const seen = await look()
    if (seen) return seen as Seen<T>
    if (Date.now() > end) throw new Error(`제한 시간 안에 이루어지지 않았다: ${what}`)
    await setTimeout(20)
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 띄운 프로세스 하나 */
class Proc {
  readonly child: ChildProcess
  stdout = ''
  stderr = ''
  ended = false
  private readonly messages: { ready?: true; id?: number; value?: string; error?: string }[] = []
  private asked = 0

  constructor(args: string[]) {
    this.child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true })
    this.child.stdout!.setEncoding('utf8').on('data', (text) => (this.stdout += text))
    this.child.stderr!.setEncoding('utf8').on('data', (text) => (this.stderr += text))
    this.child.on('message', (message) => this.messages.push(message as object))
    this.child.on('close', () => (this.ended = true))
  }

  async wait<T>(what: string, look: () => T, ms?: number): Promise<Seen<T>> {
    return until(what, () => {
      if (this.ended) throw new Error(`프로세스가 끝났다 (${what}): ${this.stderr}`)
      return look()
    }, ms)
  }

  hubReady = () => this.wait('Hub 준비', () => this.messages.some((m) => m.ready))

  async ask<K extends keyof Requests>(name: K, ...args: Parameters<Requests[K]>): Promise<string> {
    const id = ++this.asked
    this.child.send({ id, name, args })
    const { value, error } = await this.wait(name, () => this.messages.find((m) => m.id === id))
    if (error !== undefined) throw new Error(error)
    return value!
  }

  /** 강제 종료(TerminateProcess). 정리할 틈이 없다. */
  async crash(): Promise<void> {
    if (!this.ended) this.child.kill('SIGKILL')
    await until('프로세스 종료', () => this.ended)
  }
}

/** Runner 하나와, 그것을 쓰는 Hub들이 함께 쓰는 폴더 */
function setupRunner() {
  const root = mkdtempSync(join(tmpdir(), 'hub 끝까지 '))
  const dataDir = join(root, '데이터 폴더')
  const procs: Proc[] = []
  const readers: Db[] = []
  const launch = (args: string[]): Proc => {
    const proc = new Proc(args)
    procs.push(proc)
    return proc
  }
  const gates: Gate[] = []

  return {
    root, dataDir, client: new RunnerClient({ dataDir }),
    async startRunner(): Promise<Proc> {
      const runner = launch([RUNNER, dataDir])
      await runner.wait('Runner 준비', () => runner.stdout.includes('\n'), RUNNER_READY_MS)
      return runner
    },
    /** 저장소가 따로인 Hub. boot를 다시 부르면 새 프로세스가 같은 저장소를 이어받는다. */
    hub(name: string) {
      const dir = join(root, name)
      mkdirSync(dir)
      let reader: Db | undefined
      const db = (): Db => {
        if (!reader) readers.push((reader = openDb(join(dir, 'hub.db'))))
        return reader
      }
      const all = <T>(sql: string, ...args: string[]) => db().prepare(sql).all(...args) as T[]
      return {
        dir, all,
        async boot(): Promise<Proc> {
          const hub = launch([HUB, dir, dataDir])
          await hub.hubReady()
          return hub
        },
        status: (runId: string) => db().prepare('SELECT status FROM runs WHERE id = ?').pluck().get(runId) as string,
        /** 단계마다 'id 상태'. 되풀이한 시도도 모두 나온다. */
        steps: (runId: string) => all<{ s: string }>(`SELECT step_key || ' ' || status AS s FROM steps WHERE run_id = ? ORDER BY rowid`, runId).map((r) => r.s),
        stepId: (runId: string, key: string) => db().prepare('SELECT id FROM steps WHERE run_id = ? AND step_key = ?').pluck().get(runId, key) as string,
        events: (runId: string, type: string) =>
          all<{ payload: string }>('SELECT payload FROM events WHERE run_id = ? AND type = ? ORDER BY seq', runId, type).map((r) => JSON.parse(r.payload)),
      }
    },
    gate(name: string): Gate {
      const gate = new Gate(join(root, name))
      gates.push(gate)
      return gate
    },
    async close(): Promise<void> {
      // Runner를 끝내면 직접 띄운 스크립트도 함께 끝난다.
      await Promise.all(procs.map((proc) => proc.crash()))
      for (const reader of readers) reader.close()
      await until('스크립트 종료', () => gates.every((gate) => gate.starts().every((pid) => !alive(pid))))
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
      expect(procs.map((proc) => proc.stderr).join('')).toBe('')
    },
  }
}

/** 시작할 때마다 pid를 한 줄 남기고, 시험이 열어 줄 때까지 끝나지 않는 스크립트 */
class Gate {
  readonly path: string

  constructor(path: string) {
    this.path = path
  }

  script(): string {
    return `import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
const gate = ${JSON.stringify(this.path)}
appendFileSync(gate + '.시작', process.pid + '\\n')
while (!existsSync(gate + '.열림')) await setTimeout(20)
writeFileSync(join(process.env.HUB_OUT, 'total.txt'), '42')
console.log('다 모았습니다')
`
  }

  /** 시작한 순서대로의 pid */
  starts(): number[] {
    if (!existsSync(`${this.path}.시작`)) return []
    return readFileSync(`${this.path}.시작`, 'utf8').split('\n').slice(0, -1).map(Number)
  }

  started = (times = 1) => until(`스크립트 시작 ${times}번`, () => this.starts().length >= times && this.starts().at(-1)!)
  open = () => writeFileSync(`${this.path}.열림`, '')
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

type Env = ReturnType<typeof setupRunner>

/** 이어받은 실행이 끝까지 갔고 스크립트는 한 번만 시작했다. */
async function expectFinished(proc: Proc, hub: ReturnType<Env['hub']>, runId: string, gate: Gate): Promise<void> {
  await proc.wait('실행의 끝', () => ['succeeded', 'failed', 'needs_check'].includes(hub.status(runId)))
  expect(hub.steps(runId)).toEqual(['collect succeeded', 'render succeeded'])
  expect(hub.status(runId)).toBe('succeeded')
  expect(gate.starts()).toHaveLength(1)
  const result = hub.all<{ result: string }>(`SELECT result FROM steps WHERE run_id = ? AND step_key = 'collect'`, runId)[0]!
  expect(JSON.parse(result.result)).toMatchObject({ exitCode: 0, outputTail: '다 모았습니다\n' })
  expect(readFileSync(join(hub.dir, 'workspaces', hub.all<{ id: string }>('SELECT id FROM works')[0]!.id, 'runs', runId, 'out', 'report.txt'), 'utf8')).toBe('문서: 42')
}

describe('실제 프로세스로', () => {
  /** 앞의 세 시험이 함께 쓴다. Hub의 저장소는 시험마다 따로다. */
  let env: Env
  beforeAll(async () => {
    env = setupRunner()
    await env.startRunner()
  })
  afterAll(() => env.close())

  test.concurrent('문서 업무가 실제 .mjs와 .ps1 스크립트로 끝까지 간다', async () => {
    const hub = env.hub('문서 업무')
    const reports = join(env.root, '보고서 폴더')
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
    const proc = await hub.boot()
    const runId = await proc.ask('start', yaml, { 'scripts/수집 1.mjs': gate.script(), 'scripts/검사 1.ps1': verify, 'scripts/render.mjs': RENDER })

    const approval = await proc.wait('승인 요청이나 실행의 끝', () =>
      hub.all<{ id: string; artifact_hash: string }>('SELECT id, artifact_hash FROM approvals')[0] ?? (['failed', 'needs_check'].includes(hub.status(runId)) && 'stopped'))
    if (approval === 'stopped') throw new Error(JSON.stringify([hub.steps(runId), hub.events(runId, 'step.status')]))
    expect(hub.status(runId)).toBe('waiting_approval')
    expect(readdirSync(reports)).toEqual([])
    expect(await proc.ask('approve', approval.id, approval.artifact_hash)).toBe('approved')
    await proc.wait('실행의 끝', () => hub.status(runId) === 'succeeded')

    expect(hub.steps(runId)).toEqual(['collect', 'draft', 'verify', 'render', 'confirm', 'publish'].map((key) => `${key} succeeded`))
    expect(readdirSync(reports)).toEqual(['report.txt'])
    expect(readFileSync(join(reports, 'report.txt'), 'utf8')).toBe('문서: 이번 주 합계: 42')
    // PowerShell은 CP949로 출력한다. 한글이 그대로 남아야 한다.
    expect(await env.client.query(hub.stepId(runId, 'verify'))).toMatchObject({ exitCode: 0, outputTail: expect.stringContaining('숫자가 맞습니다') })
    expect(gate.starts()).toHaveLength(1)
  })

  test.concurrent('도는 중이던 스크립트를 새 Hub가 이어받는다', async () => {
    const hub = env.hub('이어받기')
    const gate = env.gate('이어받기 문')
    const first = await hub.boot()
    const runId = await first.ask('start', ...shortWork('takeover', gate))
    const pid = await gate.started()
    await first.crash()
    expect(alive(pid)).toBe(true)

    const second = await hub.boot()
    expect(hub.all('SELECT holder, epoch FROM leases')).toEqual([{ holder: `hub-${second.child.pid}`, epoch: 2 }])
    // 새 Hub가 한 번 살펴본 뒤에도 같은 프로세스가 돌고 있다.
    expect(hub.steps(runId)).toEqual(['collect running', 'render pending'])
    expect(await env.client.query(hub.stepId(runId, 'collect'))).toEqual({ state: 'running' })
    expect(alive(pid)).toBe(true)

    gate.open()
    await expectFinished(second, hub, runId, gate)
  })

  test.concurrent('꺼져 있는 동안 끝난 스크립트의 결과를 새 Hub가 받는다', async () => {
    const hub = env.hub('꺼진 동안')
    const gate = env.gate('꺼진 동안 문')
    const first = await hub.boot()
    const runId = await first.ask('start', ...shortWork('offline', gate))
    await gate.started()
    await first.crash()

    gate.open()
    const jobId = hub.stepId(runId, 'collect')
    await until('스크립트의 끝', async () => (await env.client.query(jobId)).state === 'exited')
    expect(hub.steps(runId)).toEqual(['collect running', 'render pending'])

    await expectFinished(await hub.boot(), hub, runId, gate)
  })

  test.concurrent('Runner를 강제 종료하면 되풀이할 수 있는 스크립트만 한 번 더 실행한다', { timeout: RUNNER_CRASH_MS }, async () => {
    const env = setupRunner()
    try {
      const hub = env.hub('Runner 종료')
      const once = env.gate('한 번만')
      const again = env.gate('되풀이')
      const [runner, proc] = await Promise.all([env.startRunner(), hub.boot()])
      const onceRun = await proc.ask('start', ...shortWork('once', once))
      const againRun = await proc.ask('start', ...shortWork('again', again, true))
      const pids = await Promise.all([once.started(), again.started()])

      await runner.crash()
      // 직접 띄운 스크립트는 Runner와 함께 죽는다.
      await until('스크립트 종료', () => !pids.some(alive))
      await proc.wait('연결 실패 기록', () => [onceRun, againRun].every((id) => hub.events(id, 'runner.unreachable').length > 0))
      // 닿지 못하는 동안에는 결과를 정하지 않는다.
      expect([onceRun, againRun].map(hub.status)).toEqual(['running', 'running'])

      await env.startRunner()
      await again.started(2)
      again.open()
      await proc.wait('두 실행의 끝', () => hub.status(againRun) === 'succeeded' && hub.status(onceRun) !== 'running')

      expect(hub.steps(againRun)).toEqual(['collect succeeded', 'render succeeded'])
      expect(again.starts()).toHaveLength(2)
      expect(hub.steps(onceRun)).toEqual(['collect needs_check', 'render pending'])
      expect(hub.status(onceRun)).toBe('needs_check')
      expect(once.starts()).toHaveLength(1)
      expect(await env.client.query(hub.stepId(onceRun, 'collect'))).toEqual({ state: 'unknown' })
    } finally {
      await env.close()
    }
  })
})
