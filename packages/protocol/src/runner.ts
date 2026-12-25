// Hub와 Runner 사이의 규격. named pipe 위의 HTTP다.
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import type { JobReport, JobSpec } from './ports.ts'

export const RUNNER_PROTOCOL = 1
/** exited의 outputTail에 담는 글자 수 */
export const OUTPUT_TAIL_CHARS = 8000

export const jobIdSchema = z.string().regex(/^[A-Za-z0-9-]{1,64}$/)

export const jobSpecSchema = z.object({
  jobId: jobIdSchema,
  command: z.array(z.string()).min(1),
  cwd: z.string(),
  env: z.record(z.string(), z.string()),
  timeoutSec: z.int().positive(),
  maxOutputBytes: z.int().positive(),
})

// 모르는 키는 버린다. 새 Runner가 항목을 더해도 직전 버전의 Hub가 읽어야 한다.
export const jobReportSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('unknown') }),
  z.object({ state: z.literal('running') }),
  z.object({
    state: z.literal('exited'),
    exitCode: z.int().nullable(),
    timedOut: z.boolean(),
    outputExceeded: z.boolean(),
    outputTail: z.string(),
    logPath: z.string(),
  }),
])

export const runnerHealthSchema = z.object({ protocol: z.int(), pid: z.int(), running: z.int() })

/** start, kill, shutdown의 성공 응답 */
export const runnerAckSchema = z.object({})
/** 200이 아닌 응답의 본문 */
export const runnerErrorSchema = z.object({ error: z.string() })

// ports.ts의 타입과 스키마가 어긋나면 타입 검사가 실패한다.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
true satisfies Same<z.infer<typeof jobSpecSchema>, JobSpec>
true satisfies Same<z.infer<typeof jobReportSchema>, JobReport>

/** 데이터 폴더마다 다른 pipe를 써서 시험 환경과 운영 환경이 섞이지 않게 한다. */
export function runnerPipe(dataDir: string): string {
  const path = resolve(dataDir).toLowerCase().replace(/\\+$/, '')
  return `\\\\.\\pipe\\hub-runner-${createHash('sha256').update(path).digest('hex').slice(0, 16)}`
}

export function runnerTokenPath(dataDir: string): string {
  return join(dataDir, 'runner', 'token')
}

/** jobId가 폴더 이름으로 쓸 수 없는 값이면 예외 */
export function jobDir(dataDir: string, jobId: string): string {
  return join(dataDir, 'runner', 'jobs', jobIdSchema.parse(jobId))
}
