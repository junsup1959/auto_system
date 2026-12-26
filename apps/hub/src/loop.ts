// Hub가 떠 있는 동안 되풀이하는 일: lease 갱신, 엔진의 tick, 정리 작업
import { LeaseLostError } from './db/lease.ts'

/** 운영 lease(15초)를 두 번 놓쳐도 잃지 않는 간격 */
const RENEW_MS = 5000
const TICK_MS = 1000
const HOUSEKEEP_MS = 3600_000
/** 풀리지 않은 같은 오류를 다시 남기는 간격 */
const REPEAT_MS = 600_000

type Log = (what: string, error: unknown) => void

/** 1초마다 되풀이되는 같은 오류가 로그를 채우지 않게, 10분에 한 번만 넘긴다. */
export function withoutRepeats(log: Log): Log {
  const logged = new Map<string, number>()
  return (what, error) => {
    const now = Date.now()
    const key = `${what}\n${String(error)}`
    if (now - (logged.get(key) ?? -Infinity) < REPEAT_MS) return
    for (const [old, at] of logged) if (now - at >= REPEAT_MS) logged.delete(old)
    logged.set(key, now)
    log(what, error)
  }
}

export interface LoopOptions {
  renew(): void
  /** 하던 것이 있으면 같은 promise를 돌려줘야 한다. 끝나기를 기다리지 않고 다시 부른다. */
  tick(): Promise<void>
  housekeep(): Promise<void>
  /** 한 번만 부른다. 이때 되풀이는 이미 멈췄다. */
  onLost(error: unknown): void
  log: Log
  renewMs?: number
}

/** 만들면 바로 시작한다. */
export class Loop {
  private readonly opts: LoopOptions
  private readonly log: Log
  private readonly timers: NodeJS.Timeout[]
  private stopped = false
  private ticking: Promise<void> | undefined
  private cleaning: Promise<void> | undefined

  constructor(opts: LoopOptions) {
    this.opts = opts
    this.log = withoutRepeats(opts.log)
    // tick과 따로 갱신한다. 입력 복사가 있으면 tick은 몇 시간 뒤에 끝날 수도 있다.
    this.timers = [
      setInterval(() => this.renew(), opts.renewMs ?? RENEW_MS),
      setInterval(() => this.kick(), TICK_MS),
      setInterval(() => this.housekeep(), HOUSEKEEP_MS),
    ]
    this.kick()
    this.housekeep()
  }

  /** 1초를 기다리지 않고 바로 tick을 부른다. */
  kick(): void {
    if (this.stopped) return
    const ticking = this.opts.tick()
    // 이미 기다리는 promise다. 부를 때마다 붙이면 긴 복사 동안 끝없이 쌓인다.
    if (ticking === this.ticking) return
    this.ticking = ticking
    const ended = () => {
      if (this.ticking === ticking) this.ticking = undefined
    }
    ticking.then(ended, (error: unknown) => {
      ended()
      this.failed('엔진이 일을 진행하지 못했습니다', error)
    })
  }

  /** 되풀이를 멈춘다. 하던 정리 작업이 끝나면 풀린다. tick은 기다리지 않는다. Engine.stop()이 끝낸다. */
  async stop(): Promise<void> {
    this.halt()
    await this.cleaning
  }

  private halt(): void {
    this.stopped = true
    for (const timer of this.timers) clearInterval(timer)
  }

  private renew(): void {
    try {
      this.opts.renew()
    } catch (error) {
      this.failed('lease를 갱신하지 못했습니다', error)
    }
  }

  private housekeep(): void {
    if (this.stopped || this.cleaning) return
    this.cleaning = this.opts.housekeep()
      .catch((error: unknown) => this.failed('정리 작업에 실패했습니다', error))
      .finally(() => { this.cleaning = undefined })
  }

  private failed(what: string, error: unknown): void {
    // 닫는 중에 끊긴 일이다.
    if (this.stopped) return
    if (!(error instanceof LeaseLostError)) return this.log(what, error)
    this.halt()
    this.opts.onLost(error)
  }
}
