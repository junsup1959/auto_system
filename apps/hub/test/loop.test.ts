import { afterEach, beforeEach, expect, type Mock, test, vi } from 'vitest'
import { type Lease, LeaseLostError } from '../src/db/lease.ts'
import { Loop } from '../src/loop.ts'

const HOUR = 3_600_000
const lost = () => new LeaseLostError({ holder: 'hub', epoch: 1 } satisfies Lease)

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

interface Mocks {
  renew: Mock<() => void>
  tick: Mock<() => Promise<void>>
  housekeep: Mock<() => Promise<void>>
  onLost: Mock<(error: unknown) => void>
  log: Mock<(what: string, error: unknown) => void>
}

function setup(over: Partial<Mocks> = {}) {
  const work: Mocks = {
    renew: vi.fn(), tick: vi.fn(async () => {}), housekeep: vi.fn(async () => {}), onLost: vi.fn(), log: vi.fn(), ...over,
  }
  return { ...work, loop: new Loop(work) }
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

test('tick이 끝나지 않아도 lease는 5초마다 갱신하고 tick은 1초마다 다시 부른다', async () => {
  const never = new Promise<void>(() => {})
  const then = vi.spyOn(never, 'then')
  const renew = vi.fn()
  let ticks = 0
  // vi.fn은 돌려준 promise의 then을 스스로 부르므로 쓰지 않는다.
  const tick = () => (ticks++, never)
  const loop = new Loop({ renew, tick, housekeep: async () => {}, onLost: () => {}, log: () => {} })
  await pass(15_000)
  expect([renew.mock.calls.length, ticks]).toEqual([3, 16])
  // 같은 promise에 기다리는 것을 쌓지 않는다. 복사 하나가 몇 시간 걸릴 수 있다.
  expect(then).toHaveBeenCalledTimes(1)
  await loop.stop()
})

test('kick은 바로 tick을 부른다', async () => {
  const { loop, tick } = setup()
  await pass(0)
  tick.mockClear()
  loop.kick()
  expect(tick).toHaveBeenCalledTimes(1)
  await loop.stop()
})

test('tick의 오류는 남기고 다음에 다시 부른다. 같은 오류를 1초마다 되풀이해 남기지는 않는다', async () => {
  let message = '하나'
  const { loop, tick, log, onLost } = setup({ tick: vi.fn(async () => { throw new Error(message) }) })
  await pass(3000)
  expect([tick.mock.calls.length, log.mock.calls.length]).toEqual([4, 1])
  message = '둘'
  await pass(1000)
  expect(log.mock.calls.map(([, error]) => (error as Error).message)).toEqual(['하나', '둘'])
  await pass(600_000)
  // 풀리지 않은 것은 10분마다 다시 알린다.
  expect(log).toHaveBeenCalledTimes(3)
  expect(onLost).not.toHaveBeenCalled()
  await loop.stop()
})

test('정리 작업은 시작할 때와 1시간마다 하고, 끝나지 않았으면 겹쳐 하지 않으며, 오류가 나도 다시 한다', async () => {
  const first = Promise.withResolvers<void>()
  const housekeep = vi.fn<() => Promise<void>>().mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error('EBUSY')).mockResolvedValue()
  const { loop, log } = setup({ housekeep })
  await pass(HOUR)
  expect(housekeep).toHaveBeenCalledTimes(1)
  first.resolve()
  await pass(HOUR)
  expect([housekeep.mock.calls.length, log.mock.calls.length]).toEqual([2, 1])
  await pass(HOUR)
  expect(housekeep).toHaveBeenCalledTimes(3)
  await loop.stop()
})

test.each(['renew', 'tick', 'housekeep'] as const)('%s가 lease를 잃었다고 하면 한 번만 알리고 모두 멈춘다', async (where) => {
  const fail = where === 'renew' ? vi.fn(() => { throw lost() }) : vi.fn(async () => { throw lost() })
  const { loop, onLost, log, tick, renew, housekeep } = setup({ [where]: fail })
  await pass(5000)
  expect(onLost).toHaveBeenCalledTimes(1)
  expect(onLost.mock.calls[0]![0]).toBeInstanceOf(LeaseLostError)
  const calls = () => [tick, renew, housekeep].map((f) => f.mock.calls.length)
  const before = calls()
  loop.kick()
  await pass(2 * HOUR)
  expect(calls()).toEqual(before)
  expect([onLost.mock.calls.length, log.mock.calls.length]).toEqual([1, 0])
})

test('갱신이 다른 이유로 실패하면 남기고 다음에 다시 한다', async () => {
  const renew = vi.fn<() => void>().mockImplementationOnce(() => { throw new Error('SQLITE_BUSY') })
  const { loop, onLost, log } = setup({ renew })
  await pass(10_000)
  expect([renew.mock.calls.length, log.mock.calls.length, onLost.mock.calls.length]).toEqual([2, 1, 0])
  await loop.stop()
})

test('stop은 하던 정리 작업을 기다리고 끝나지 않는 tick은 기다리지 않으며, 그 뒤에는 아무것도 부르지 않는다', async () => {
  const cleaning = Promise.withResolvers<void>()
  const broken = Promise.withResolvers<void>()
  const { loop, tick, renew, log } = setup({ housekeep: vi.fn(() => cleaning.promise), tick: vi.fn(() => broken.promise) })
  await pass(0)
  let stopped = false
  const done = loop.stop().then(() => { stopped = true })
  await pass(0)
  expect(stopped).toBe(false)
  cleaning.resolve()
  await done
  loop.kick()
  // 닫는 중에 끊긴 tick의 오류는 알릴 일이 아니다.
  broken.reject(new Error('DB가 닫혔다'))
  await pass(HOUR)
  expect([tick.mock.calls.length, renew.mock.calls.length, log.mock.calls.length]).toEqual([1, 0, 0])
})
