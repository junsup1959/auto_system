import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { renameWaiting } from '../src/rename.ts'

let tmp: string
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'hub rename '))
  mkdirSync(join(tmp, 'a'))
  writeFileSync(join(tmp, 'a', 'f'), '1')
})
afterEach(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
const [from, to] = [() => join(tmp, 'a'), () => join(tmp, 'b')]

/** 기다리는 동안 이 스레드가 멈추므로 다른 스레드가 파일을 열었다가, 이름 바꾸기가 한 번 실패한 뒤에 닫는다. */
async function lock(): Promise<{ failed: Int32Array; worker: Worker }> {
  const failed = new Int32Array(new SharedArrayBuffer(4))
  const code = `const { workerData, parentPort } = require('node:worker_threads'), fs = require('node:fs')
    const fd = fs.openSync(workerData.file, 'r'); parentPort.postMessage('열었다')
    Atomics.wait(workerData.failed, 0, 0); fs.closeSync(fd)`
  const worker = new Worker(code, { eval: true, workerData: { file: join(from(), 'f'), failed } })
  await new Promise((resolve, reject) => worker.once('message', resolve).once('error', reject))
  return { failed, worker }
}
const release = (failed: Int32Array) => {
  Atomics.store(failed, 0, 1)
  Atomics.notify(failed, 0)
}

test('다른 곳에서 연 파일이 닫히면 이름을 바꾼다', async () => {
  const { failed } = await lock()
  const check = vi.fn(() => release(failed))
  renameWaiting(from(), to(), check)
  expect([existsSync(from()), existsSync(to())]).toEqual([false, true])
  expect(check).toHaveBeenCalled()
})

test('계속 열려 있으면 정한 횟수만 하고 던진다. 다시 하기 전에 확인이 던지면 바꾸지 않는다', async () => {
  const { failed, worker } = await lock()
  const check = vi.fn()
  expect(() => renameWaiting(from(), to(), check)).toThrow('EPERM')
  expect(check).toHaveBeenCalledTimes(10)
  const closed = new Promise((resolve) => worker.once('exit', resolve))
  expect(() => renameWaiting(from(), to(), () => { throw new Error('lease') })).toThrow('lease')
  release(failed)
  await closed
  expect(existsSync(to())).toBe(false)
})

test('없는 파일처럼 잠긴 것이 아닌 오류는 바로 던진다', () => {
  const check = vi.fn()
  expect(() => renameWaiting(join(tmp, '없음'), to(), check)).toThrow('ENOENT')
  expect(check).not.toHaveBeenCalled()
})
