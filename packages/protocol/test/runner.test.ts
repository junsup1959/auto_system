import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  jobDir, jobIdSchema, jobReportSchema, jobSpecSchema, OUTPUT_TAIL_CHARS, RUNNER_PROTOCOL, runnerHealthSchema,
  runnerPipe, runnerTokenPath,
} from '../src/index.ts'

const spec = {
  jobId: 'a1-B2', command: ['node', 'x.mjs'], cwd: 'C:/w', env: { HUB_IN: 'C:/w/in' }, timeoutSec: 600, maxOutputBytes: 1024,
}
const exited = {
  state: 'exited', exitCode: 0, timedOut: false, outputExceeded: false, outputTail: '', logPath: 'C:/w/output.log',
}

test('규격의 상수', () => {
  expect(RUNNER_PROTOCOL).toBe(1)
  expect(OUTPUT_TAIL_CHARS).toBe(8000)
})

describe('runnerPipe', () => {
  test('대소문자와 끝의 \\만 다른 폴더는 같은 pipe다', () => {
    const name = runnerPipe('C:\\Hub\\Data')
    expect(name).toMatch(/^\\\\\.\\pipe\\hub-runner-[0-9a-f]{16}$/)
    expect(runnerPipe('c:\\hub\\data\\')).toBe(name)
    expect(runnerPipe('C:/hub/data/')).toBe(name)
  })

  test('다른 폴더는 다른 pipe다', () => {
    expect(runnerPipe('C:\\hub\\data')).not.toBe(runnerPipe('C:\\hub\\data2'))
  })
})

describe('작업 폴더', () => {
  test('데이터 폴더의 runner 아래에 둔다', () => {
    expect(runnerTokenPath('C:/hub')).toBe(join('C:/hub', 'runner', 'token'))
    expect(jobDir('C:/hub', 'a1-B2')).toBe(join('C:/hub', 'runner', 'jobs', 'a1-B2'))
  })

  test.each(['../x', '', 'a/b', 'a\\b', 'a.b', 'a'.repeat(65)])('잘못된 jobId %j는 거부한다', (jobId) => {
    expect(() => jobDir('C:/hub', jobId)).toThrow()
    expect(jobIdSchema.safeParse(jobId).success).toBe(false)
  })
})

test('jobSpecSchema는 빈 command를 거부한다', () => {
  expect(jobSpecSchema.parse(spec)).toEqual(spec)
  expect(jobSpecSchema.safeParse({ ...spec, command: [] }).success).toBe(false)
  expect(jobSpecSchema.safeParse({ ...spec, jobId: '../x' }).success).toBe(false)
})

describe('jobReportSchema', () => {
  test('상태별로 읽는다', () => {
    expect(jobReportSchema.parse({ state: 'unknown' })).toEqual({ state: 'unknown' })
    expect(jobReportSchema.parse({ state: 'running' })).toEqual({ state: 'running' })
    expect(jobReportSchema.parse(exited)).toEqual(exited)
    expect(jobReportSchema.parse({ ...exited, exitCode: null })).toMatchObject({ exitCode: null })
    expect(jobReportSchema.safeParse({ state: 'done' }).success).toBe(false)
  })

  test.each(['outputExceeded', 'timedOut', 'exitCode', 'logPath'])('exited에 %s가 없으면 거부한다', (key) => {
    const without = Object.fromEntries(Object.entries(exited).filter(([name]) => name !== key))
    expect(jobReportSchema.safeParse(without).success).toBe(false)
  })

  test('모르는 키가 더 있어도 받는다', () => {
    expect(jobReportSchema.safeParse({ ...exited, extra: 1 }).success).toBe(true)
  })
})

test('runnerHealthSchema', () => {
  expect(runnerHealthSchema.parse({ protocol: 1, pid: 10, running: 0 })).toEqual({ protocol: 1, pid: 10, running: 0 })
  expect(runnerHealthSchema.safeParse({ protocol: 1, pid: 10 }).success).toBe(false)
})
