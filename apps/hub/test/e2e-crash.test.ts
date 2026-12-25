import { readdirSync, rmSync, writeFileSync } from 'node:fs'
import type * as Fs from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { crashEverywhere, MATRIX_LIMIT, using, type Weekly } from './drive.ts'

type Copy = (source: string, path: string, mode: number) => Promise<void>
/** 저장할 폴더에 복사하는 순간에 일어나는 일. 없으면 실제로 복사한다. */
const disk = vi.hoisted(() => ({ copy: undefined as ((real: Copy, ...args: Parameters<Copy>) => Promise<void>) | undefined }))
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof Fs>()
  const copyFile: Copy = (...args) => (disk.copy ? disk.copy(real.copyFile as Copy, ...args) : (real.copyFile as Copy)(...args))
  return { ...real, copyFile }
})
afterEach(() => { disk.copy = undefined })

test('주간 보고서가 끝까지 간다', async () => {
  await using({}, async (w) => {
    await w.driveToEnd()
    expect(w.h.run()).toBe('succeeded')
    expect(readdirSync(w.reports)).toEqual(['report.docx'])
    await w.expectSettled()
  })
})

test('어느 쓰기 직후에 꺼져도 끝까지 가고 파일은 하나다', async () => {
  const points = await crashEverywhere({})
  // 커밋 사이의 두 자리도 여기에 든다: 저장할 경로를 정한 뒤 복사하기 전, sent로 저장한 뒤 보내기 전.
  expect(points).toContainEqual(expect.objectContaining({ write: 'effects.planned', savedFiles: 0 }))
  // sent로 저장한 지시는 스스로 다시 보내지 않으므로 이 자리에서만 사용자가 다시 보낸다.
  expect(points.filter((p) => p.resends > 0)).toMatchObject([{ write: 'message.status sent', delivered: 0, resends: 1 }])
}, MATRIX_LIMIT)

test('이어받은 Hub가 첫 쓰기 직후에 또 꺼져도 끝까지 간다', async () => {
  const crashes = (await crashEverywhere({ crashesAgain: true })).map((p) => p.crashes)
  // 마지막 쓰기(실행 succeeded, n=19) 뒤에는 쓸 것이 없어 한 번만 꺼진다.
  expect(crashes).toHaveLength(19)
  expect(crashes).toEqual([...Array.from({ length: 18 }, () => 2), 1])
}, MATRIX_LIMIT)

test('꺼진 뒤에 지우거나 만들거나 바꾼 파일을 알아챈다', async () => {
  await using({}, async ({ h }) => {
    for (const name of ['지울 것', '바꿀 것']) writeFileSync(join(h.tmp, name), '1')
    h.crash()
    expect(h.lateFiles()).toEqual([])
    rmSync(join(h.tmp, '지울 것'))
    writeFileSync(join(h.tmp, '바꿀 것'), '22')
    writeFileSync(join(h.tmp, '새것'), '1')
    expect(h.lateFiles().map((f) => f.split(' ').slice(0, 3).join(' ')).sort()).toEqual(['+ 바꿀 것', '+ 새것 1', '- 바꿀 것', '- 지울 것'])
  })
})

const never = () => new Promise<never>(() => {})

/** 커밋이 아닌 자리에서 한 번 꺼진다. 요청은 답을 받지 못한다. */
const PLACES: [string, (w: Weekly) => void, { savedFiles: number; delivered: number; started: number }][] = [
  ['Runner가 작업을 시작한 뒤, 답을 받기 전', ({ h }) => {
    const { runner } = h
    const start = runner.start.bind(runner)
    runner.start = async (spec) => {
      runner.start = start
      await start(spec)
      h.crash()
      return never()
    }
  }, { savedFiles: 0, delivered: 0, started: 1 }],
  ['sent로 저장한 뒤, 보내기 전', ({ h }) => {
    h.transport.beforeSend = () => {
      h.transport.beforeSend = undefined
      h.crash()
      throw new Error('꺼진 Hub는 보내지 못한다')
    }
  }, { savedFiles: 0, delivered: 0, started: 1 }],
  ['지시를 보낸 뒤', ({ h }) => {
    const { transport } = h
    const send = transport.send.bind(transport)
    transport.send = async (...args) => {
      transport.send = send
      await send(...args)
      h.crash()
      return never()
    }
  }, { savedFiles: 0, delivered: 1, started: 1 }],
  ['저장할 경로를 정한 뒤, 복사하기 전', ({ h }) => {
    disk.copy = async () => {
      disk.copy = undefined
      h.crash()
      return never()
    }
  }, { savedFiles: 0, delivered: 1, started: 3 }],
  ['복사한 뒤, 기록하기 전', ({ h }) => {
    disk.copy = async (real, ...args) => {
      disk.copy = undefined
      await real(...args)
      h.crash()
      return never()
    }
  }, { savedFiles: 1, delivered: 1, started: 3 }],
]

test.for(PLACES)('%s에 꺼져도 끝까지 간다', async ([, arrange, expected]) => {
  await using({}, async (w) => {
    let seen: object | undefined
    void w.h.died.then(() => {
      seen = { savedFiles: readdirSync(w.reports).length, delivered: w.h.transport.sent.length, started: w.h.runner.started.length }
    })
    arrange(w)
    await w.driveToEnd()
    expect(seen).toEqual(expected)
    expect(w.h.run()).toBe('succeeded')
    await w.expectSettled()
  })
})
