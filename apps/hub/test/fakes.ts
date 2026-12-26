import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
import { WorkTokens } from '../src/session/tokens.ts'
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
  private readonly forgotten = new Map<string, { spec: JobSpec; report: JobReport }>()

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
    how: { jobId?: string; tail?: string; timedOut?: boolean; outputExceeded?: boolean } = {},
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
    const job = this.jobs.get(jobId)
    if (job) this.forgotten.set(jobId, job)
    this.jobs.delete(jobId)
  }

  /** 모른다고 했던 작업을 다시 안다. 스크립트는 그동안에도 돌고 있었다. */
  recall(jobId: string): void {
    this.jobs.set(jobId, this.forgotten.get(jobId)!)
  }

  /** 지금 실행 중인 작업 */
  running(): JobSpec[] {
    return [...this.jobs.values()].filter((job) => job.report.state === 'running').map((job) => job.spec)
  }

  startsOf(jobId: string): number {
    return this.started.filter((spec) => spec.jobId === jobId).length
  }

  private end(jobId: string, r: { exitCode: number | null; tail?: string; timedOut?: boolean; outputExceeded?: boolean }): void {
    this.jobs.get(jobId)!.report = {
      state: 'exited', exitCode: r.exitCode, timedOut: r.timedOut ?? false,
      outputExceeded: r.outputExceeded ?? false, outputTail: r.tail ?? '', logPath: `C:/logs/${jobId}.log`,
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
  /** 나간 승인 답만 순서대로 */
  readonly verdicts: { workId: string; requestId: string; behavior: 'allow' | 'deny' }[] = []
  /** 업무마다 지금 열린 세션. 적지 않으면 i1:s1이다. 바꾸면 세션을 새로 연 것이다. */
  readonly keys = new Map<string, string>()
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

  async answerPermission(workId: string, requestId: string, behavior: 'allow' | 'deny'): Promise<void> {
    if (this.failing) throw new Error('세션에 보낼 수 없습니다')
    this.verdicts.push({ workId, requestId, behavior })
  }

  status(workId: string): 'offline' | 'connected' {
    this.beforeStatus?.()
    return this.closed.has(workId) ? 'offline' : 'connected'
  }

  sessionKey(workId: string): string | undefined {
    return this.closed.has(workId) ? undefined : (this.keys.get(workId) ?? 'i1:s1')
  }
}

export interface HubOptions {
  limits?: EngineDeps['limits']
  interpreters?: EngineDeps['interpreters']
  onRunError?: EngineDeps['onRunError']
  stopMs?: EngineDeps['stopMs']
}

let blank: Buffer | undefined
/** 마이그레이션까지 마친 빈 DB 파일. 새 파일을 WAL로 바꾸는 디스크 동기화(약 40 ms)를 시험 파일마다 한 번만 기다린다. */
function blankDb(): Buffer {
  if (blank) return blank
  const dir = mkdtempSync(join(tmpdir(), 'hub-blank-'))
  try {
    const db = openDb(join(dir, 'hub.db'))
    migrate(db)
    // 업무는 등록한 프로젝트의 것이어야 한다.
    db.prepare("INSERT INTO projects (id, name) VALUES ('p', '프로젝트')").run()
    db.close()
    return (blank = readFileSync(join(dir, 'hub.db')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const LEASE_MS = 60_000

/** crashAfterWrite가 던진다. 커밋한 자리에서 그 Hub의 코드를 멈추는 표시다. */
export class HubCrashed extends Error {}

/** 가장 바깥 트랜잭션이 커밋될 때마다 부른다. lease를 얻은 뒤에 걸면 writeTx의 커밋만 남는다. */
function onCommit(db: Db, after: () => void): void {
  const transaction = db.transaction.bind(db) as Db['transaction']
  db.transaction = ((fn: () => unknown) => {
    const tx = transaction(fn)
    // transition의 안쪽 트랜잭션(savepoint)은 아직 커밋이 아니다.
    if (db.inTransaction) return tx
    const immediate = () => {
      const result = tx.immediate()
      after()
      return result
    }
    return { immediate, deferred: tx.deferred }
  }) as unknown as Db['transaction']
}

/** 임시 폴더의 DB와 가짜 Runner, 세션으로 엔진을 띄운다. */
export function setupHub(options: HubOptions = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'hub 실행 '))
  const dbFile = join(tmp, 'hub.db')
  const dirs = { works: join(tmp, 'works'), versions: join(tmp, 'versions'), workspaces: join(tmp, 'workspaces'), jobs: join(tmp, 'runner', 'jobs') }
  const clock = new FakeClock(1000)
  const runner = new FakeRunner()
  const transport = new FakeTransport()

  /** 지금까지의 writeTx 커밋 수 */
  let writes = 0
  /** 이 번호의 커밋 직후에 꺼진다. */
  let crashAt = Infinity
  let lastWrite = ''
  let filesAtCrash: string[] = []
  let signal = Promise.withResolvers<void>()

  function boot(holder = 'hub') {
    const db = openDb(dbFile)
    // 디스크 동기화를 기다리지 않아 빠르다. 정전이 아니라 프로세스가 꺼진 것을 흉내 내므로 커밋은 그대로 남는다.
    db.pragma('synchronous = OFF')
    migrate(db)
    const lease = acquireLease(db, holder, LEASE_MS, clock.now())
    if (!lease) throw new Error('다른 Hub의 lease가 아직 유효합니다')
    const ctx: Ctx = { db, clock, lease }
    onCommit(db, () => {
      writes++
      if (writes !== crashAt) return
      const last = db.prepare('SELECT type, payload FROM events ORDER BY seq DESC LIMIT 1').get() as { type: string; payload: string }
      const { to } = JSON.parse(last.payload) as { to?: string }
      lastWrite = to === undefined ? last.type : `${last.type} ${to}`
      h.crash()
      throw new HubCrashed(`${writes}번째 쓰기 직후에 꺼졌습니다`)
    })
    const artifacts = new ArtifactStore(join(tmp, 'artifacts'))
    const tokens = new WorkTokens(ctx, join(tmp, '.run'))
    const works = new Works(ctx, dirs, artifacts, tokens, async () => {})
    const process = { alive: true }
    const engine = new Engine({
      ctx, works, artifacts, workspaceRoot: dirs.workspaces, ...options,
      runner: whileAlive(runner, process), transport: whileAlive(transport, process),
    })
    return { db, ctx, artifacts, tokens, works, process, engine }
  }

  writeFileSync(dbFile, blankDb())
  let hub = boot()
  let boots = 1
  let lastRun = ''

  /** 임시 폴더의 모든 파일. DB를 닫은 뒤에 부른다. */
  const files = () =>
    (readdirSync(tmp, { recursive: true }) as string[]).sort().map((name) => {
      const { size, mtimeMs } = statSync(join(tmp, name))
      return `${name} ${size} ${mtimeMs}`
    })
  const stop = () => {
    hub.process.alive = false
    hub.db.close()
  }

  const h = {
    tmp, dirs, clock, runner, transport,
    get db(): Db { return hub.db },
    get ctx() { return hub.ctx },
    get tokens() { return hub.tokens },
    get works() { return hub.works },
    get artifacts() { return hub.artifacts },
    get engine() { return hub.engine },

    /** 업무를 만들어 켜고 실행한다. 빠진 스크립트 파일은 채워 넣는다. */
    start: (yaml: string, files: WorkFiles = {}): string => h.startRun(h.register(yaml, files)),
    /** 업무를 만들어 켜기만 한다. */
    register(yaml: string, files: WorkFiles = {}): string {
      const parsed = parseDefinition(yaml)
      if (!parsed.ok) throw new Error(JSON.stringify(parsed.problems))
      const scripts: WorkFiles = {}
      for (const step of parsed.value.steps) if ('run' in step && step.run) scripts[`scripts/${step.run}`] = '1'
      const { workId } = hub.works.create(yaml, { ...scripts, ...files })
      const problems = hub.works.activate(workId)
      if (problems.length > 0) throw new Error(JSON.stringify(problems))
      return workId
    },
    /** 이미 있는 업무를 한 번 더 실행한다. */
    startRun(workId: string): string {
      lastRun = hub.engine.startRun(workId, { requestId: randomUUID() })
      return lastRun
    },
    /** 아래 함수들이 기본으로 보는 실행을 바꾼다. */
    follow(runId: string): void {
      lastRun = runId
    },
    tick: () => hub.engine.tick(),

    /** Hub 프로세스가 갑자기 꺼진 것. Runner와 세션은 그대로다. */
    crash(): void {
      stop()
      filesAtCrash = files()
      signal.resolve()
    },
    /**
     * 지금부터 n번째 writeTx가 커밋된 직후에 crash한다. 그 뒤 이 Hub의 코드는 표시가 던져져 되감길 뿐이다.
     * DB는 닫혔고 Runner와 세션에도 닿지 못하며, 파일을 건드렸는지는 lateFiles로 확인한다.
     */
    crashAfterWrite(n: number): void {
      crashAt = writes + n
    },
    get writes() { return writes },
    get dead() { return !hub.process.alive },
    /** 꺼질 때 풀린다. */
    get died() { return signal.promise },
    /** 꺼지기 직전 쓰기가 남긴 마지막 이벤트 */
    get lastWrite() { return lastWrite },
    /** 꺼진 뒤에 달라진 파일. +는 생기거나 바뀐 뒤, -는 지워지거나 바뀌기 전의 모습이다. */
    lateFiles(): string[] {
      const now = files()
      const added = now.filter((f) => !filesAtCrash.includes(f)).map((f) => `+ ${f}`)
      return [...added, ...filesAtCrash.filter((f) => !now.includes(f)).map((f) => `- ${f}`)]
    },
    /** 다른 holder의 새 Hub가 이어받는다. 꺼진 Hub의 lease가 만료돼야 하므로 그만큼 시각을 옮긴다. */
    takeOver() {
      if (hub.process.alive) throw new Error('Hub가 아직 떠 있습니다')
      clock.advance(LEASE_MS)
      signal = Promise.withResolvers()
      hub = boot(`hub-${++boots}`)
      return h
    },
    /** 새 lease 번호로 다시 띄운다. */
    restart() {
      if (hub.process.alive) stop()
      signal = Promise.withResolvers()
      hub = boot()
      return h
    },
    close(): void {
      if (hub.process.alive) stop()
      rmSync(tmp, { recursive: true, force: true })
    },

    run: (runId = lastRun) =>
      hub.db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(runId) as string,
    /** 단계의 가장 최근 시도 */
    stepRow: (key: string, runId = lastRun) =>
      hub.db.prepare('SELECT * FROM steps WHERE run_id = ? AND step_key = ? ORDER BY attempt DESC LIMIT 1').get(runId, key) as {
        id: string; run_id: string; status: string; attempt: number; result: string | null; feedback: string | null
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
