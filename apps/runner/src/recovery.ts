// 이전 Runner가 결과 없이 남긴 작업을 찾고, 남은 프로그램이 끝날 때까지 지켜본다.
// 종료 코드를 알 수 없으므로 어떻게 끝나도 unknown이 된다.
import { jobDir } from '@hub/protocol'
import { findDescendants, isAlive, KILL_RETRY_MS, type Root, type RunningProcess, shouldLog } from './processes.ts'
import { appendRunnerLog, errorCode, type JobRecord, listJobs, readRecord, readResult, writeRecord } from './store.ts'

const POLL_MS = 1000
/** pid만 보면 다른 프로그램이 재사용한 것을 알 수 없어, 이 간격으로 다시 조회한다. 그동안 늘어난 후손도 찾는다. */
const RECHECK_MS = 60_000
/** 기록한 시작 시각과 Windows가 아는 시작 시각의 차이로 받아들이는 범위 */
const START_SLACK_MS = 2000
/** 본체는 제한 시간에 끝난다. 끝내기를 되풀이하는 시간까지 넉넉히 더한 뒤에 생긴 자식은 본체의 것일 수 없다. */
const END_SLACK_MS = 60_000

type StartedRecord = JobRecord & { pid: number; startedAt: number }

interface Leftover {
  jobId: string
  record: StartedRecord
  processes: RunningProcess[]
  /** 마지막으로 조회에 성공한 시각 */
  checkedAt: number
  stopping: boolean
  killFailures: number
}

export class Recovery {
  readonly #dataDir: string
  readonly #left = new Map<string, Leftover>()
  #lookupFailures = 0

  constructor(dataDir: string) {
    this.#dataDir = dataDir
  }

  get size(): number {
    return this.#left.size
  }

  has(jobId: string): boolean {
    return this.#left.has(jobId)
  }

  async load(): Promise<void> {
    const roots = new Map<Root, { jobId: string; record: StartedRecord }>()
    for (const jobId of listJobs(this.#dataDir)) {
      const record = this.#unfinished(jobId)
      if (record) roots.set(firstRoot(record), { jobId, record })
    }
    if (roots.size === 0) return
    const found = await findDescendants([...roots.keys()])
    const checkedAt = Date.now()
    for (const [root, { jobId, record }] of roots) {
      const job: Leftover = { jobId, record, processes: found.get(root)!, checkedAt, stopping: false, killFailures: 0 }
      if (job.processes.length === 0) this.#forget(job)
      else this.#left.set(jobId, job)
    }
    if (this.#left.size > 0) void this.#poll()
  }

  /** 끝내기 직전에 다시 조회해야 하므로 다음 확인 때 끝낸다. */
  stop(jobId: string): void {
    const job = this.#left.get(jobId)
    if (!job || job.stopping) return
    job.stopping = true
    job.checkedAt = 0
  }

  /** 결과가 없고 프로그램을 띄운 적이 있는 작업의 기록 */
  #unfinished(jobId: string): StartedRecord | undefined {
    const dir = jobDir(this.#dataDir, jobId)
    if (readResult(dir)) return undefined
    const record = readRecord(dir)
    if (record === 'broken') {
      appendRunnerLog(this.#dataDir, `작업 ${jobId}의 기록(job.json)이 잘못돼 남은 프로그램을 찾지 못합니다`)
      return undefined
    }
    // pid가 없으면 띄우기 전이나 pid를 적기 전에 꺼진 것이다. 직접 띄운 프로그램은 Runner와 함께 죽는다.
    if (!record || record.lost || record.pid === undefined) return undefined
    return record as StartedRecord
  }

  async #poll(): Promise<void> {
    const now = Date.now()
    for (const { jobId, record } of this.#left.values()) {
      if (now >= record.startedAt + record.timeoutSec * 1000) this.stop(jobId)
    }
    const due = [...this.#left.values()].filter(
      ({ processes, checkedAt, stopping }) =>
        Math.abs(now - checkedAt) >= (stopping ? KILL_RETRY_MS : RECHECK_MS) || !processes.some(({ pid }) => isAlive(pid)),
    )
    let wait = POLL_MS
    if (due.length > 0) {
      try {
        await this.#check(due)
        this.#lookupFailures = 0
      } catch (error) {
        // 조회하지 못한 것은 끝난 것이 아니다. running으로 두고 다시 한다.
        const log = shouldLog(++this.#lookupFailures)
        wait = Math.min(POLL_MS * this.#lookupFailures, KILL_RETRY_MS)
        if (log) {
          appendRunnerLog(this.#dataDir, `남은 프로그램을 ${this.#lookupFailures}번째 확인하지 못했습니다: ${(error as Error).message}`)
        }
      }
    }
    if (this.#left.size > 0) setTimeout(() => void this.#poll(), wait)
  }

  async #check(jobs: Leftover[]): Promise<void> {
    const roots = new Map(jobs.map((job) => [job, job.processes.map(exactRoot)]))
    const found = await findDescendants([...roots.values()].flat())
    for (const [job, own] of roots) {
      const processes = new Map(own.flatMap((root) => found.get(root)!).map((process) => [process.pid, process]))
      if (processes.size === 0) {
        this.#left.delete(job.jobId)
        this.#forget(job)
        continue
      }
      job.processes = [...processes.values()]
      job.checkedAt = Date.now()
      if (job.stopping) this.#kill(job)
    }
  }

  /** 방금 조회한 프로세스만 하나씩 끝낸다. taskkill /T가 pid를 재사용한 다른 프로그램을 끝내지 않는다는 보장은 공식 문서에 없다. */
  #kill(job: Leftover): void {
    let failure: unknown
    for (const { pid } of job.processes) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch (error) {
        if (errorCode(error) !== 'ESRCH') failure = error
      }
    }
    if (failure !== undefined && shouldLog(++job.killFailures)) {
      appendRunnerLog(this.#dataDir, `작업 ${job.jobId}이(가) 남긴 프로그램을 ${job.killFailures}번째 시도에도 끝내지 못했습니다 [${errorCode(failure)}]`)
    }
  }

  /** 오래된 pid를 다시 찾지 않게 적어 둔다. */
  #forget({ jobId, record }: Leftover): void {
    try {
      writeRecord(jobDir(this.#dataDir, jobId), { ...record, lost: true })
    } catch (error) {
      appendRunnerLog(this.#dataDir, `작업 ${jobId}이(가) 결과 없이 끝난 것을 기록하지 못했습니다 [${errorCode(error)}]`)
    }
  }
}

const firstRoot = ({ pid, launchedAt, startedAt, timeoutSec }: StartedRecord): Root => ({
  pid,
  from: (launchedAt ?? startedAt) - START_SLACK_MS,
  to: startedAt + START_SLACK_MS,
  childrenUntil: startedAt + timeoutSec * 1000 + END_SLACK_MS,
})

const exactRoot = ({ pid, startedAt }: RunningProcess): Root => ({ pid, from: startedAt, to: startedAt })
