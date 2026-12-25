// 작업 폴더의 기록, 출력, 결과를 읽고 쓴다.
import {
  appendFileSync, closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { jobIdSchema, type JobReport, jobReportSchema, OUTPUT_TAIL_CHARS } from '@hub/protocol'

export type ExitedReport = Extract<JobReport, { state: 'exited' }>

export interface JobRecord {
  command: string[]
  cwd: string
  /** 이름만. 값은 남기지 않는다. */
  env: string[]
  timeoutSec: number
  /** 셋 다 프로그램을 띄운 뒤에 생긴다. launchedAt은 띄우기 직전, startedAt은 직후다. */
  pid?: number
  launchedAt?: number
  startedAt?: number
  /** 결과 없이 모두 끝난 것을 확인했다. pid는 다른 프로그램이 쓸 수 있으므로 다시 찾지 않는다. */
  lost?: boolean
}

export const logPath = (dir: string) => join(dir, 'output.log')
const recordPath = (dir: string) => join(dir, 'job.json')
const resultPath = (dir: string) => join(dir, 'result.json')

/** 오류 메시지에는 환경 변수의 값이 들어갈 수 있어 코드만 쓴다. */
export const errorCode = (error: unknown): string => String((error as { code?: unknown }).code ?? 'UNKNOWN')

/** 이전 시도의 결과와 출력을 지우고 새 기록을 남긴다. 실패하면 예외이고, 그때는 아무것도 실행하면 안 된다. */
export function prepareJob(dir: string, record: JobRecord): void {
  try {
    mkdirSync(dir, { recursive: true })
    rmSync(resultPath(dir), { force: true })
    rmSync(logPath(dir), { force: true })
    writeRecord(dir, record)
  } catch (error) {
    throw new Error(`작업 폴더에 기록할 수 없습니다 [${errorCode(error)}]: ${dir}`)
  }
}

export function writeRecord(dir: string, record: JobRecord): void {
  writeJson(recordPath(dir), record)
}

export function writeResult(dir: string, report: ExitedReport): void {
  writeJson(resultPath(dir), report)
}

/**
 * 없거나 내용이 규격에 맞지 않으면 undefined.
 * 읽지 못한 것은 예외다. 없는 것으로 답하면 끝난 작업이 다시 실행된다.
 */
export function readResult(dir: string): ExitedReport | undefined {
  const text = readText(resultPath(dir), '작업 결과를')
  if (text === undefined) return undefined
  try {
    const report = jobReportSchema.parse(JSON.parse(text))
    return report.state === 'exited' ? report : undefined
  } catch {
    return undefined
  }
}

/** 없으면 undefined, 내용이 잘못됐으면 'broken', 읽지 못하면 예외 */
export function readRecord(dir: string): JobRecord | 'broken' | undefined {
  const text = readText(recordPath(dir), '작업 기록을')
  if (text === undefined) return undefined
  try {
    const record = JSON.parse(text) as JobRecord
    const { pid, launchedAt, startedAt, timeoutSec } = record
    const valid =
      Number.isFinite(timeoutSec) &&
      (pid === undefined || (Number.isInteger(pid) && Number.isFinite(startedAt))) &&
      (launchedAt === undefined || Number.isFinite(launchedAt))
    return valid ? record : 'broken'
  } catch {
    return 'broken'
  }
}

/** 작업 폴더가 있는 모든 jobId */
export function listJobs(dataDir: string): string[] {
  const path = join(dataDir, 'runner', 'jobs')
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && jobIdSchema.safeParse(entry.name).success)
      .map((entry) => entry.name)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return []
    throw new Error(`작업 폴더를 읽을 수 없습니다 [${errorCode(error)}]: ${path}`)
  }
}

/** 없으면 undefined, 읽지 못하면 예외. what은 "작업 결과를"처럼 조사까지 적는다. */
export function readText(path: string, what: string): string | undefined {
  try {
    return retryLocked(() => readFileSync(path, 'utf8'))
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined
    throw new Error(`${what} 읽을 수 없습니다 [${errorCode(error)}]: ${path}`)
  }
}

const writeJson = (path: string, value: unknown) => writeWhole(path, JSON.stringify(value))

/** 도중에 꺼져도 일부만 써진 파일이 보이지 않게, 임시 이름에 쓰고 디스크에 내린 뒤 이름을 바꾼다. */
export function writeWhole(path: string, text: string): void {
  const temp = `${path}.tmp`
  try {
    const fd = openSync(temp, 'w')
    try {
      writeFileSync(fd, text)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    retryLocked(() => renameSync(temp, path))
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {}
    throw error
  }
}

/** Windows에서는 백신이나 색인 프로그램이 파일을 잠깐 열고 있으면 읽거나 이름을 바꿀 수 없다. */
function retryLocked<T>(action: () => T): T {
  for (let left = 5; ; left--) {
    try {
      return action()
    } catch (error) {
      if (left === 0 || !['EPERM', 'EACCES', 'EBUSY'].includes(errorCode(error))) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
}

/** 출력을 모아 두지 않고 바로 쓴다. 느린 디스크에서는 프로그램이 pipe에서 기다린다. */
export function writeLog(fd: number, bytes: Uint8Array): void {
  for (let done = 0; done < bytes.length; ) done += writeSync(fd, bytes, done)
}

/** 출력의 마지막 OUTPUT_TAIL_CHARS자 */
export function readTail(dir: string): string {
  const fd = openSync(logPath(dir), 'r')
  try {
    // UTF-8은 글자 하나가 3바이트까지다(4바이트 글자는 두 자로 센다). 3은 잘린 첫 글자의 몫이다.
    const { size } = fstatSync(fd)
    const start = Math.max(0, size - (OUTPUT_TAIL_CHARS * 3 + 3))
    const bytes = Buffer.alloc(size - start)
    const read = readSync(fd, bytes, 0, bytes.length, start)
    return lastChars(decodeTail(bytes.subarray(0, read), start > 0), OUTPUT_TAIL_CHARS)
  } finally {
    closeSync(fd)
  }
}

/** 서로게이트 쌍의 뒤쪽 반만 남기지 않는다. */
export function lastChars(text: string, count: number): string {
  return text.slice(Math.max(0, text.length - count)).replace(/^[\uDC00-\uDFFF]/, '')
}

// stream: true면 끝에서 잘린 글자를 오류로 보지 않고 뺀다.
const decode = (encoding: string, bytes: Uint8Array, fatal = false) =>
  new TextDecoder(encoding, { fatal }).decode(bytes, { stream: true })

/** UTF-8이 아니면 PowerShell 5.1 등이 쓰는 CP949로도 읽어 보고, 덜 깨지는 쪽을 쓴다. */
function decodeTail(bytes: Uint8Array, cutStart: boolean): string {
  let skip = 0
  if (cutStart) while (skip < 3 && (bytes[skip]! & 0xc0) === 0x80) skip++
  try {
    return decode('utf-8', bytes.subarray(skip), true)
  } catch {
    const utf8 = decode('utf-8', bytes.subarray(skip))
    const korean = decodeKorean(bytes, cutStart)
    return count(korean, UNREADABLE) < count(utf8, UNREADABLE) ? korean : utf8
  }
}

function decodeKorean(bytes: Uint8Array, cutStart: boolean): string {
  const text = decode('euc-kr', bytes)
  if (!cutStart) return text
  // CP949는 앞뒤 바이트의 범위가 겹쳐 글자의 시작을 알 수 없다. 한글이 많이 나오는 쪽을 고른다.
  const shifted = decode('euc-kr', bytes.subarray(1))
  return count(shifted, HANGUL) > count(text, HANGUL) ? shifted : text
}

const HANGUL = /[가-힣]/g
// Node의 euc-kr는 읽지 못한 바이트 일부를 U+FFFD가 아니라 제어 문자(U+0080~U+009F)로 바꾼다.
const UNREADABLE = /[\uFFFD\u0080-\u009F]/g
const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0

/** 사람이 볼 기록. 쓰지 못해도 작업에는 영향을 주지 않는다. */
export function appendRunnerLog(dataDir: string, message: string): void {
  try {
    appendFileSync(join(dataDir, 'runner', 'runner.log'), `${new Date().toISOString()} ${message}\n`)
  } catch {}
}
