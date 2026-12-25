import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RUNNER_PROTOCOL, runnerTokenPath } from '@hub/protocol'
import { describe, expect, test } from 'vitest'
import { client, dataDir, ended, FOREVER, ready, root, run, setupServers, spec, tokenOf, until } from './server-setup.ts'

setupServers()

describe('Runner 프로세스의 시작', () => {
  test('준비되면 한 줄을 출력하고 작업을 시작, 조회, 종료한다', async () => {
    const runner = await ready()
    expect(runner.stdout).toMatch(/^Runner가 준비됐습니다: .*data 폴더\n$/)
    expect(await client().health()).toEqual({ protocol: RUNNER_PROTOCOL, pid: runner.child.pid, running: 0 })
    expect(await client().query('none')).toEqual({ state: 'unknown' })

    await client().start(spec('quick', 'console.log("끝")'))
    await until(async () => (await client().query('quick')).state === 'exited')
    expect(await client().query('quick')).toMatchObject({ exitCode: 0, outputTail: '끝\n' })

    await client().start(spec('long', FOREVER))
    expect(await client().query('long')).toEqual({ state: 'running' })
    expect((await client().health()).running).toBe(1)
    await client().kill('long')
    await until(async () => (await client().query('long')).state === 'exited')
    expect(await client().query('long')).toMatchObject({ exitCode: null })
  })

  test('토큰을 32바이트로 한 번만 만든다', async () => {
    const first = await ready()
    const token = tokenOf()
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    first.child.kill()
    await ended(first)
    await ready()
    expect(tokenOf()).toBe(token)
    expect(readdirSync(join(dataDir, 'runner'))).toEqual(['token'])
  })

  test.each(['', 'short', 'x'.repeat(64)])('쓸 수 없는 토큰 파일은 새로 만든다: %j', async (bad) => {
    mkdirSync(join(dataDir, 'runner'), { recursive: true })
    writeFileSync(runnerTokenPath(dataDir), bad)
    await ready()
    expect(tokenOf()).toMatch(/^[0-9a-f]{64}$/)
    await client().health()
  })

  test('같은 폴더의 두 번째는 아무것도 바꾸지 않고 끝나고 첫 번째는 계속 동작한다', async () => {
    const first = await ready()
    // 두 번째가 토큰을 다시 만들거나 작업을 되찾으면 드러난다.
    const token = tokenOf()
    await client().start(spec('long', FOREVER))
    const files = () => readdirSync(join(dataDir, 'runner'), { recursive: true }).sort()
    const before = files()
    rmSync(runnerTokenPath(dataDir))

    const second = await ended(run(dataDir.toUpperCase()))
    expect(second.code).toBe(1)
    expect(second.stderr).toContain('이미 떠 있습니다')
    expect(second.stdout).toBe('')
    expect(existsSync(runnerTokenPath(dataDir))).toBe(false)

    writeFileSync(runnerTokenPath(dataDir), token)
    expect(files()).toEqual(before)
    expect(await client().health()).toMatchObject({ pid: first.child.pid, running: 1 })
  })

  test('다른 폴더면 함께 뜬다', async () => {
    const other = join(root, 'other')
    const [first, second] = [await ready(), await ready(other)]
    expect((await client().health()).pid).toBe(first.child.pid)
    expect((await client(other).health()).pid).toBe(second.child.pid)
    expect(tokenOf(other)).not.toBe(tokenOf())
  })

  test.each([[[]], [['']], [['a', 'b']]])('데이터 폴더를 하나 주지 않으면 사용법을 알리고 끝난다: %j', async (args) => {
    const runner = await ended(run(...args))
    expect(runner.code).toBe(1)
    expect(runner.stderr).toContain('사용법: node')
    expect(runner.stdout).toBe('')
    expect(readdirSync(root)).toEqual([])
  })
})
