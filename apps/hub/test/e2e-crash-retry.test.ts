import { expect, test } from 'vitest'
import { crashEverywhere, MATRIX_LIMIT } from './drive.ts'

test('검사가 실패해 다시 한 실행도 어느 쓰기 직후에 꺼져도 끝까지 간다', async () => {
  await crashEverywhere({ wrongDraft: 'check' })
}, MATRIX_LIMIT)

test('전송에 실패해 사용자가 다시 보낸 실행도 어느 쓰기 직후에 꺼져도 끝까지 간다', async () => {
  const writes = (await crashEverywhere({ firstSendFails: true })).map((p) => p.write)
  expect(writes).toEqual(expect.arrayContaining(['messages.send_failed', 'message.status unconfirmed']))
  // 처음 보낸 것과 다시 보낸 것
  expect(writes.filter((w) => w === 'message.status sent')).toHaveLength(2)
}, MATRIX_LIMIT)
