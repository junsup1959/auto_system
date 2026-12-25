import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  type Clock, type JobReport, type JobRunner, type JobSpec, type OutboundMessage, parseDefinition,
  type SessionTransport,
} from '@hub/protocol'
import { ArtifactStore } from '../src/artifacts/store.ts'
import { acquireLease, type Ctx } from '../src/db/lease.ts'
import { migrate } from '../src/db/migrate.ts'
import { type Db, openDb } from '../src/db/open.ts'
import { Engine, type EngineDeps } from '../src/engine/engine.ts'
import { type WorkFiles, Works } from '../src/works/works.ts'

export class FakeClock implements Clock {
  private time: number

  constructor(start = 0) {
    this.time = start
  }

  now(): number {
    return this.time
  }

  advance(ms: number): void {
    this.time += ms
  }
}

/** Hub와 다른 프로세스를 대신한다. Hub를 버려도 작업과 결과가 남는다. */
export class FakeRunner implements JobRunner {
  /** 실제로 실행한 것만 순서대로 */
  readonly started: JobSpec[] = []
  readonly killed: string[] = []
  /** true면 모든 요청이, 이름을 적으면 그 요청만 실패한다. */
  down: boolean | 'start' | 'query' | 'kill' = false
  /** 답하기 전에 부른다. 기다리는 사이에 일어난 일을 흉내 낸다. */
  beforeReply: (() => void) | undefined
  private readonly jobs = new Map<string, { spec: JobSpec; report: JobReport }>()

  async start(spec: JobSpec): Promise<void> {
    this.reach('start')
    if (this.jobs.has(spec.jobId)) return
    this.started.push(spec)
    this.jobs.set(spec.jobId, { spec, report: { state: 'running' } })
  }

  async query(jobId: string): Promise<JobReport> {
    this.reach('query')
    return this.jobs.get(jobId)?.report ?? { state: 'unknown' }
  }

  async kill(jobId: string): Promise<void> {
    this.reach('kill')
    this.killed.push(jobId)
    if (this.jobs.get(jobId)?.report.state === 'running') this.end(jobId, { exitCode: null })
  }

  /** 실행 중인 작업을 끝낸다. outputs는 out 폴더에 쓴다. */
  finish(
    exitCode: number | null,
    outputs: Record<string, string> = {},
    how: { jobId?: string; tail?: string; timedOut?: boolean } = {},
  ): void {
    const running = [...this.jobs].filter(([, job]) => job.report.state === 'running').map(([id]) => id)
    const jobId = how.jobId ?? running[0]
    if (jobId === undefined || !running.includes(jobId) || (how.jobId === undefined && running.length > 1)) {
      throw new Error(`끝낼 작업을 정할 수 없습니다: 실행 중 ${running.length}개`)
    }
    for (const [name, content] of Object.entries(outputs)) {
      const file = join(this.jobs.get(jobId)!.spec.env.HUB_OUT!, name)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, content)
    }
    this.end(jobId, { exitCode, ...how })
  }

  /** Runner도 작업을 모르게 한다. */
  forget(jobId: string): void {
    this.jobs.delete(jobId)
  }

  startsOf(jobId: string): number {
    return this.started.filter((spec) => spec.jobId === jobId).length
  }

  private end(jobId: string, r: { exitCode: number | null; tail?: string; timedOut?: boolean }): void {
    this.jobs.get(jobId)!.report = {
      state: 'exited', exitCode: r.exitCode, timedOut: r.timedOut ?? false, outputTail: r.tail ?? '',
      logPath: `C:/logs/${jobId}.log`,
    }
  }

  private reach(request: 'start' | 'query' | 'kill'): void {
    this.beforeReply?.()
    if (this.down === true || this.down === request) throw new Error('Runner에 연결할 수 없습니다')
  }
}

/** 세션 쪽을 대신한다. 보고는 테스트가 엔진 함수를 직접 불러서 한다. */
export class FakeTransport implements SessionTransport {
  /** 실제로 나간 것만 순서대로 */
  readonly sent: { workId: string; msg: OutboundMessage }[] = []
  /** true면 전송이 실패한다. */
  failing = false
  /** 내보내기 직전과 상태를 답하기 직전에 부른다. 그 순간에 일어난 일을 흉내 낸다. */
  beforeSend: (() => void) | undefined
  beforeStatus: (() => void) | undefined
  private readonly closed = new Set<string>()

  offline(workId: string): void {
    this.closed.add(workId)
  }

  online(workId: string): void {
    this.closed.delete(workId)
  }

  async send(workId: string, msg: OutboundMessage): Promise<void> {
    this.beforeSend?.()
    if (this.failing) throw new Error('세션에 보낼 수 없습니다')
    this.sent.push({ workId, msg })
  }

  status(workId: string): 'offline' | 'connected' {
    this.beforeStatus?.()
    return this.closed.has(workId) ? 'offline' : 'connected'
  }
}

export interface HubOptions {
  limits?: EngineDeps['limits']
  interpreters?: EngineDeps['interpreters']
}

/** 임시 폴더의 DB와 가짜 Runner, 세션으로 엔진을 띄운다. */
export function setupHub(options: HubOptions = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'hub 실행 '))
  const dbFile = join(tmp, 'hub.db')
  const dirs = { works: join(tmp, 'works'), versions: join(tmp, 'versions'), workspaces: join(tmp, 'workspaces') }
  const clock = new FakeClock(1000)
  const runner = new FakeRunner()
  const transport = new FakeTransport()

  function boot() {
    const db = openDb(dbFile)
    migrate(db)
    const ctx: Ctx = { db, clock, lease: acquireLease(db, 'hub', 60_000, clock.now())! }
    const artifacts = new ArtifactStore(join(tmp, 'artifacts'))
    const works = new Works(ctx, dirs, artifacts, () => {})
    const process = { alive: true }
    const engine = new Engine({
      ctx, works, artifacts, workspaceRoot: dirs.workspaces, ...options,
      runner: whileAlive(runner, process), transport: whileAlive(transport, process),
    })
    return { db, ctx, artifacts, works, process, engine }
  }

  let hub = boot()
  let lastRun = ''

  const h = {
    tmp, dirs, clock, runner, transport,
    get db(): Db { return hub.db },
    get ctx() { return hub.ctx },
    get works() { return hub.works },
    get artifacts() { return hub.artifacts },
    get engine() { return hub.engine },

    /** 업무를 만들어 켜고 실행한다. 빠진 스크립트 파일은 채워 넣는다. */
    start(yaml: string, files: WorkFiles = {}): string {
      const parsed = parseDefinition(yaml)
      if (!parsed.ok) throw new Error(JSON.stringify(parsed.problems))
      const scripts: WorkFiles = {}
      for (const step of parsed.value.steps) if ('run' in step && step.run) scripts[`scripts/${step.run}`] = '1'
      const { workId } = hub.works.create(yaml, { ...scripts, ...files })
      const problems = hub.works.activate(workId)
      if (problems.length > 0) throw new Error(JSON.stringify(problems))
      return h.startRun(workId)
    },
    /** 이미 있는 업무를 한 번 더 실행한다. */
    startRun(workId: string): string {
      lastRun = hub.engine.startRun(workId)
      return lastRun
    },
    tick: () => hub.engine.tick(),

    /** Hub 프로세스가 갑자기 꺼진 것. Runner와 세션은 그대로다. */
    crash(): void {
      hub.process.alive = false
      hub.db.close()
    },
    /** 새 lease 번호로 다시 띄운다. */
    restart() {
      if (hub.process.alive) h.crash()
      hub = boot()
      return h
    },
    close(): void {
      if (hub.process.alive) h.crash()
      rmSync(tmp, { recursive: true, force: true })
    },

    run: (runId = lastRun) =>
      hub.db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(runId) as string,
    /** 단계의 가장 최근 시도 */
    stepRow: (key: string, runId = lastRun) =>
      hub.db.prepare('SELECT * FROM steps WHERE run_id = ? AND step_key = ? ORDER BY attempt DESC LIMIT 1').get(runId, key) as {
        id: string; status: string; attempt: number; result: string | null; feedback: string | null
      },
    step: (key: string, runId = lastRun): string => h.stepRow(key, runId).status,
    attempts: (key: string, runId = lastRun) =>
      hub.db.prepare('SELECT COUNT(*) FROM steps WHERE run_id = ? AND step_key = ?').pluck().get(runId, key) as number,
    runDir: (workId: string, runId = lastRun) => join(dirs.workspaces, workId, 'runs', runId),
    events: (type: string) =>
      (hub.db.prepare('SELECT payload FROM events WHERE type = ? ORDER BY seq').pluck().all(type) as string[]).map(
        (payload) => JSON.parse(payload),
      ),
  }
  return h
}

export type Hub = ReturnType<typeof setupHub>

/** 꺼진 Hub가 보낸 요청은 나가지 않고, 기다리던 응답도 오지 않는다. */
function whileAlive<T extends object>(target: T, process: { alive: boolean }): T {
  const never = new Promise<never>(() => {})
  return new Proxy(target, {
    get(_, key) {
      const value = Reflect.get(target, key) as unknown
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        if (!process.alive) return never
        const result = value.apply(target, args) as unknown
        if (!(result instanceof Promise)) return result
        return result.then(
          (x) => (process.alive ? x : never),
          (error) => (process.alive ? Promise.reject(error) : never),
        )
      }
    },
  })
}
