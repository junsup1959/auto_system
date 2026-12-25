export interface Clock {
  now(): number
}

export interface JobSpec {
  jobId: string
  command: string[]
  cwd: string
  env: Record<string, string>
  timeoutSec: number
  maxOutputBytes: number
}

export type JobReport =
  | { state: 'unknown' }
  | { state: 'running' }
  | { state: 'exited'; exitCode: number | null; timedOut: boolean; outputTail: string; logPath: string }

export interface JobRunner {
  /** 같은 jobId로 두 번 불러도 한 번만 실행한다. */
  start(spec: JobSpec): Promise<void>
  query(jobId: string): Promise<JobReport>
  kill(jobId: string): Promise<void>
}

export interface OutboundMessage {
  messageId: string
  runId: string
  stepId: string
  body: string
}

export interface SessionTransport {
  send(workId: string, msg: OutboundMessage): Promise<void>
  status(workId: string): 'offline' | 'connected'
}
