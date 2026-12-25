import { expect, test } from 'vitest'
import { type CrashPoint, crashEverywhere, MATRIX_LIMIT } from './drive.ts'

/** 사용자에게 확인을 받은 자리: 단계, 사용자가 확정한 결과 */
const checked = (points: CrashPoint[]) => points.filter((p) => p.needsCheckAt).map((p) => [p.needsCheckAt, p.confirmed])

test('Runner까지 함께 꺼져도 되풀이할 수 있는 스크립트는 많아야 한 번 더 실행한다', async () => {
  await crashEverywhere({ runnerForgets: true })
}, MATRIX_LIMIT)

test('되풀이할 수 없는 스크립트는 두 번 실행하지 않고 결과를 모르면 확인을 받는다', async () => {
  // 작업을 저장한 뒤 Runner를 부르기 전에 꺼진 자리뿐이다.
  expect(checked(await crashEverywhere({ idempotent: false }))).toEqual([['collect', 'failed'], ['render', 'failed']])
}, MATRIX_LIMIT)

test('Runner까지 함께 꺼져도 되풀이할 수 없는 스크립트는 두 번 실행하지 않는다', async () => {
  expect(checked(await crashEverywhere({ idempotent: false, runnerForgets: true }))).toEqual([['collect', 'failed'], ['render', 'failed']])
}, MATRIX_LIMIT)
