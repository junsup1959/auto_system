import { test } from 'vitest'
import { crashEverywhere, MATRIX_LIMIT } from './drive.ts'

test('수정 요청으로 되돌아간 뒤 검사까지 실패한 실행도 어느 쓰기 직후에 꺼져도 끝까지 간다', async () => {
  await crashEverywhere({ wrongDraft: 'changes' })
}, MATRIX_LIMIT)
