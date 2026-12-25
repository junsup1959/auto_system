// 작업을 띄우고, 제한 시간과 출력 한도를 지키고, 결과를 남긴다.
import { type ChildProcess, spawn } from 'node:child_process'
import { closeSync, openSync, statSync } from 'node:fs'
import { jobDir, type JobReport, type JobSpec, OUTPUT_TAIL_CHARS } from '@hub/protocol'
import { buildLaunch, childEnv } from './command.ts'
import { isAlive, KILL_RETRY_MS, killTree, shouldLog } from './processes.ts'
import { Recovery } from './recovery.ts'
import {
  appendRunnerLog, errorCode, type ExitedReport, type JobRecord, lastChars, logPath, prepareJob, readResult, readTail,
  writeLog, writeRecord, writeResult,
} from './store.ts'

/** setTimeout은 이보다 크면 1 ms로 바꾼다. */
const MAX_TIMER_MS = 2_147_483_647
/** 본체가 끝난 뒤, 출력을 붙잡고 있는 후손을 기다리는 시간 */
const CLOSE_WAIT_MS = 2000
const MAX_REASON_CHARS = 1000

/** cmd.exe와 Microsoft Store 연결용 python.exe가 프로그램이 없을 때 내는 종료 코드. 뒤의 것은 이유를 "Python "까지만 출력한다. */
const NO_PROGRAM = 9009
const NO_PROGRAM_HINT = '종료 코드 9009는 보통 실행할 프로그램이 설치돼 있지 않다는 뜻입니다. Python이면 설치했는지 확인하세요.'

interface Active {
  jobId: string
  dir: string
  child: ChildProcess
  log: number
  room: number
  outputExceeded: boolean
  timedOut: boolean
  /** 결과를 믿을 수 없게 된 이유 */
  problem?: string
  exited: boolean
  exitCode: number | null
  /** 부른 taskkill. 비어 있으면 스스로 끝난 것이다. */
  kills: Promise<void>[]
  /** 끝나기 전에는 제한 시간이나 종료 재시도, 끝난 뒤에는 close를 기다리는 타이머 */
  timer?: NodeJS.Timeout
  ending: boolean
}

export class Jobs {
  readonly #dataDir: string
  readonly #baseEnv: NodeJS.ProcessEnv
  readonly #active = new Map<string, Active>()
  /** 파일로 남기지 못한 결과 */
  readonly #unsaved = new Map<string, ExitedReport>()
  readonly #recovery: Recovery

  constructor(opts: { dataDir: string; baseEnv?: NodeJS.ProcessEnv }) {
    this.#dataDir = opts.dataDir
    this.#baseEnv = opts.baseEnv ?? process.env
    this.#recovery = new Recovery(opts.dataDir)
  }

  /**
   * 이전 Runner가 결과 없이 남긴 작업을 찾는다. 요청에 답하기 전에 한 번 부른다.
   * 실패하면 요청에 답하면 안 된다. 모르는 채로 unknown이라고 하면 스크립트가 두 번 돌 수 있다.
   */
  async recover(): Promise<void> {
    await this.#recovery.load()
  }

  /** 폴더나 기록을 만들 수 없으면 예외이고, 그때는 아무것도 실행하지 않았다. */
  start(spec: JobSpec): void {
    if (this.query(spec.jobId).state !== 'unknown') return
    const dir = jobDir(this.#dataDir, spec.jobId)
    const record: JobRecord = {
      command: spec.command,
      cwd: spec.cwd,
      env: Object.keys(spec.env),
      timeoutSec: spec.timeoutSec,
    }
    prepareJob(dir, record)

    let log: number
    try {
      log = openSync(logPath(dir), 'w')
    } catch (error) {
      return this.#save(spec.jobId, dir, failed(dir, `출력 파일을 만들 수 없습니다 [${errorCode(error)}]`))
    }
    const launchedAt = Date.now()
    const child = launch(spec, childEnv(this.#baseEnv, spec.env))
    if (typeof child === 'string') {
      closeSync(log)
      return this.#save(spec.jobId, dir, failed(dir, child))
    }
    const job: Active = {
      jobId: spec.jobId, dir, child, log, room: spec.maxOutputBytes, outputExceeded: false, timedOut: false,
      exited: false, exitCode: null, kills: [], ending: false,
    }
    this.#active.set(spec.jobId, job)
    this.#watch(job)
    if (child.pid === undefined) return // 곧 error가 온다

    try {
      writeRecord(dir, { ...record, pid: child.pid, launchedAt, startedAt: Date.now() })
    } catch (error) {
      // pid를 모르면 Runner가 죽은 뒤 남은 프로그램을 찾지 못해 같은 스크립트가 두 번 돌 수 있다.
      job.problem = `작업 기록을 저장할 수 없습니다 [${errorCode(error)}]`
      return this.#stop(job)
    }
    this.#limitTime(job, spec.timeoutSec * 1000)
  }

  query(jobId: string): JobReport {
    if (this.#active.has(jobId) || this.#recovery.has(jobId)) return { state: 'running' }
    return this.#unsaved.get(jobId) ?? readResult(jobDir(this.#dataDir, jobId)) ?? { state: 'unknown' }
  }

  /** 모르는 작업과 끝난 작업은 아무 일도 하지 않는다. */
  kill(jobId: string): void {
    const job = this.#active.get(jobId)
    if (job) this.#stop(job)
    else this.#recovery.stop(jobId)
  }

  running(): number {
    return this.#active.size + this.#recovery.size
  }

  /** 저장하지 못한 결과를 다시 저장하고, 그래도 남은 수를 돌려준다. 남은 채로 Runner가 끝나면 결과를 잃는다. */
  saveUnsaved(): number {
    for (const [jobId, report] of this.#unsaved) {
      try {
        writeResult(jobDir(this.#dataDir, jobId), report)
        this.#unsaved.delete(jobId)
      } catch {
        // 이유는 처음 실패했을 때 남겼다.
      }
    }
    return this.#unsaved.size
  }

  #watch(job: Active): void {
    const { child } = job
    child.on('error', (error) => {
      if (child.pid !== undefined) return
      job.problem = cannotStart(child.spawnfile, error)
      void this.#end(job)
    })
    if (child.pid === undefined) return
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on('data', (chunk: Buffer) => this.#output(job, chunk))
      stream?.on('error', (error) => {
        job.problem ??= `출력을 읽을 수 없습니다 [${errorCode(error)}]`
        this.#stop(job)
      })
    }
    child.on('exit', (code) => {
      clearTimeout(job.timer)
      job.exited = true
      job.exitCode = code
      // 본체가 띄운 프로그램이 출력을 붙잡고 있으면 close가 오지 않는다.
      // setImmediate는 이벤트 루프가 막혀 있던 동안 쌓인 출력을 먼저 읽게 한다.
      job.timer = setTimeout(() => setImmediate(() => void this.#end(job)), CLOSE_WAIT_MS)
    })
    child.on('close', () => void this.#end(job))
  }

  #output(job: Active, chunk: Buffer): void {
    if (job.ending || job.problem !== undefined) return
    if (chunk.length > job.room) job.outputExceeded = true
    const kept = chunk.subarray(0, job.room)
    job.room -= kept.length
    try {
      writeLog(job.log, kept)
    } catch (error) {
      job.problem = `출력을 기록할 수 없습니다 [${errorCode(error)}]`
    }
    if (job.outputExceeded || job.problem !== undefined) this.#stop(job)
  }

  #limitTime(job: Active, ms: number): void {
    const wait = Math.min(ms, MAX_TIMER_MS)
    job.timer = setTimeout(() => {
      if (ms > wait) return this.#limitTime(job, ms - wait)
      job.timedOut = true
      this.#stop(job)
    }, wait)
  }

  /** 끝날 때까지 되풀이해 끝낸다. 이미 끝난 본체의 pid는 다른 프로그램이 쓸 수 있어 건드리지 않는다. */
  #stop(job: Active): void {
    const { pid } = job.child
    if (job.exited || job.kills.length > 0 || pid === undefined) return
    clearTimeout(job.timer)
    // 강제로 끝낸 종료 코드도 1이고 taskkill의 답으로도 구별할 수 없어, 끝내기 전에 확인한다.
    // 이미 끝났으면 곧 exit가 온다.
    if (!isAlive(pid)) return
    const attempt = () => {
      const count = job.kills.length + 1
      job.kills.push(
        killTree(pid).catch((error) => {
          // 본체를 끝냈어도 실패로 답할 때가 있다.
          if (job.exited || !isAlive(pid) || !shouldLog(count)) return
          appendRunnerLog(this.#dataDir, `작업 ${job.jobId}을(를) ${count}번째 시도에도 끝내지 못했습니다 [${errorCode(error)}]`)
        }),
      )
      job.timer = setTimeout(attempt, KILL_RETRY_MS)
    }
    attempt()
  }

  async #end(job: Active): Promise<void> {
    if (job.ending) return
    job.ending = true
    clearTimeout(job.timer)
    job.child.stdout?.destroy()
    job.child.stderr?.destroy()
    const own = job.kills.length === 0
    await Promise.all(job.kills)
    try {
      closeSync(job.log)
    } catch (error) {
      job.problem ??= `출력을 기록할 수 없습니다 [${errorCode(error)}]`
    }
    this.#save(job.jobId, job.dir, {
      state: 'exited',
      exitCode: own && job.problem === undefined ? job.exitCode : null,
      timedOut: job.timedOut,
      outputExceeded: job.outputExceeded,
      outputTail: tail(job.dir, job.problem ?? (own && job.exitCode === NO_PROGRAM ? NO_PROGRAM_HINT : undefined)),
      logPath: logPath(job.dir),
    })
    this.#active.delete(job.jobId)
  }

  #save(jobId: string, dir: string, report: ExitedReport): void {
    try {
      writeResult(dir, report)
    } catch (error) {
      this.#unsaved.set(jobId, report)
      appendRunnerLog(this.#dataDir, `작업 ${jobId}의 결과를 저장하지 못했습니다 [${errorCode(error)}]`)
    }
  }
}

/** 띄우지 못하면 이유 */
function launch(spec: JobSpec, env: Record<string, string>): ChildProcess | string {
  const plan = buildLaunch(spec.command, env)
  if ('problem' in plan) return plan.problem
  // 확인하지 않으면 spawn이 프로그램이 없다는 오류(ENOENT)로 알린다.
  if (!isFolder(spec.cwd)) return `작업 폴더가 없습니다: ${spec.cwd}`
  try {
    return spawn(plan.file, plan.args, {
      cwd: spec.cwd,
      env,
      windowsHide: true,
      windowsVerbatimArguments: plan.verbatim,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    return cannotStart(plan.file, error)
  }
}

const cannotStart = (file: string, error: unknown) => `프로그램을 시작할 수 없습니다 [${errorCode(error)}]: ${file}`

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function failed(dir: string, reason: string): ExitedReport {
  return {
    state: 'exited', exitCode: null, timedOut: false, outputExceeded: false,
    outputTail: shorten(reason), logPath: logPath(dir),
  }
}

const shorten = (reason: string) => reason.slice(0, MAX_REASON_CHARS).toWellFormed()

/** 출력의 끝부분. 이유가 있으면 마지막 줄에 붙인다. */
function tail(dir: string, reason?: string): string {
  let text: string
  try {
    text = readTail(dir)
  } catch (error) {
    text = `출력 파일을 읽을 수 없습니다 [${errorCode(error)}]`
  }
  if (reason === undefined) return text
  const last = shorten(reason)
  return text === '' ? last : `${lastChars(text, OUTPUT_TAIL_CHARS - last.length - 1)}\n${last}`
}
