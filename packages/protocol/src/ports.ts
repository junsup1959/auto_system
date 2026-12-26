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

/** 세션과 주고받는 메시지의 종류. probe는 채널이 등록됐는지 확인하는 것이고, reply만 세션이 보낸다. */
export type MessageKind = 'instruction' | 'continue' | 'cancel' | 'note' | 'answer' | 'nudge' | 'probe' | 'reply'

export interface OutboundMessage {
  messageId: string
  kind: MessageKind
  /** 실행에 딸리지 않은 메시지(probe 등)에는 없다. */
  runId?: string
  stepId?: string
  body: string
}

export interface SessionTransport {
  /** 전송까지만 보장한다. 상대가 읽지 않아도 구현이 5초 안에 반드시 끝낸다. 엔진은 그동안 다른 일을 하지 못한다. */
  send(workId: string, msg: OutboundMessage): Promise<void>
  /** 세션이 물은 도구 승인에 답한다. */
  answerPermission(workId: string, requestId: string, behavior: 'allow' | 'deny'): Promise<void>
  /** 확인 메시지에 ack가 온 세션만 connected다. */
  status(workId: string): 'offline' | 'connected'
  /** 지금 열린 세션의 `${instanceId}:${sessionId}`. 바뀌면 새로 연 세션이다. */
  sessionKey(workId: string): string | undefined
}
