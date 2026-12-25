import { expect, test } from 'vitest'
import { crashEverywhere, MATRIX_LIMIT, scriptOf, using, type Weekly } from './drive.ts'

test('되풀이할 수 없는 스크립트는 두 번 실행하지 않고 결과를 모르면 확인을 받는다', async () => {
  const points = await crashEverywhere({ idempotent: false })
  // 작업을 저장한 뒤 Runner를 부르기 전에 꺼진 자리뿐이다.
  expect(points.filter((p) => p.needsCheckAt).map((p) => [p.needsCheckAt, p.confirmed])).toEqual([['collect', 'failed'], ['render', 'failed']])
}, MATRIX_LIMIT)

type Script = 'collect' | 'verify' | 'render'
type Outcome = 'succeeded' | 'failed'
const SCRIPTS: Script[] = ['collect', 'verify', 'render']
const never = () => new Promise<never>(() => {})

/**
 * 작업이 Runner에 있는 동안 Hub와 Runner가 함께 꺼지는 자리. 그동안은 커밋이 없어 쓰기마다 끄는 시험이 닿지 못한다.
 * finishes면 스크립트는 일을 마쳤지만 그 결과를 아무도 모르게 된다.
 */
const PLACES: Record<string, (w: Weekly, script: Script, finishes: boolean) => void> = {
  '작업을 시작한 뒤': ({ h, runScripts }, script, finishes) => {
    const start = h.runner.start.bind(h.runner)
    h.runner.start = async (spec) => {
      await start(spec)
      if (scriptOf(spec) !== script) return
      h.runner.start = start
      expect(h.runner.running()).toEqual([spec])
      if (finishes) runScripts()
      h.crash()
      return never()
    }
  },
  '끝났다는 답을 기록하기 전': ({ h }, script) => {
    const query = h.runner.query.bind(h.runner)
    h.runner.query = async (jobId) => {
      const report = await query(jobId)
      if (report.state !== 'exited' || scriptOf(h.runner.started.find((s) => s.jobId === jobId)!) !== script) return report
      h.runner.query = query
      h.crash()
      return never()
    }
  },
}
const LOST = Object.keys(PLACES).flatMap((place) => SCRIPTS.map((script) => ({ place, script })))
/** Runner가 작업을 잃어 한 번 더 시작한 순서 */
const twice = (script: Script) => SCRIPTS.flatMap((s) => (s === script ? [s, s] : [s]))
const starts = (w: Weekly, script: Script) => w.h.runner.started.filter((s) => scriptOf(s) === script).length

test.for([
  ...LOST.map((c) => ({ ...c, kind: 'idempotent인 업무', idempotent: undefined })),
  // check는 idempotent를 적지 않아도 다시 실행한다.
  ...LOST.filter((c) => c.script === 'verify').map((c) => ({ ...c, kind: 'idempotent가 아닌 업무', idempotent: false as const })),
])('$kind: $script $place Runner도 함께 꺼지면 한 번 더 실행한다', async ({ place, script, idempotent }) => {
  await using({ runnerForgets: true, idempotent }, async (w) => {
    PLACES[place]!(w, script, false)
    await w.driveToEnd()
    expect(starts(w, script), `${script}를 실행한 횟수`).toBe(2)
    expect([w.crashes, w.needsCheckAt, w.h.run()]).toEqual([1, undefined, 'succeeded'])
    await w.expectSettled(twice(script))
  })
})

test.for(
  LOST.filter((c) => c.script !== 'verify').flatMap((c) => (['succeeded', 'failed'] as Outcome[]).map((outcome) => ({ ...c, outcome }))),
)('되풀이할 수 없는 $script: $place Runner도 함께 꺼지면 다시 실행하지 않고 $outcome 확정을 따른다', async ({ place, script, outcome }) => {
  await using({ runnerForgets: true, idempotent: false, confirmAs: outcome }, async (w) => {
    PLACES[place]!(w, script, outcome === 'succeeded')
    await w.driveToEnd()
    expect(starts(w, script), `${script}를 실행한 횟수`).toBe(1)
    expect([w.crashes, w.needsCheckAt, w.confirmed, w.h.run()]).toEqual([1, script, outcome, outcome])
    await w.expectSettled(outcome === 'succeeded' ? SCRIPTS : SCRIPTS.slice(0, SCRIPTS.indexOf(script) + 1))
  })
})
