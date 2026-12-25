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
  | {
      state: 'exited'
      exitCode: number | null
      timedOut: boolean
      /** 출력이 maxOutputBytes를 넘었다. 종료 코드와 관계없이 실패다. */
      outputExceeded: boolean
      outputTail: string
      logPath: string
    }

/**
 * 세 요청은 Runner에 닿지 못했거나, Runner가 거절했거나(예: 작업 폴더를 만들 수 없다), 답을 읽을 수 없을 때 거부(reject)한다.
 * 응답이 없어도 구현이 제한 시간을 두고 반드시 끝낸다. 엔진은 거부를 모두 같게 다룬다.
 * 프로그램을 시작하지 못한 것은 거부하지 않고, query가 exitCode null인 exited와 outputTail의 이유로 알린다.
 */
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
  /** 전송까지만 보장한다. 응답이 없어도 구현이 제한 시간을 두고 반드시 끝낸다. */
  send(workId: string, msg: OutboundMessage): Promise<void>
  status(workId: string): 'offline' | 'connected'
}
