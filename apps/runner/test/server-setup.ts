// server*.test.ts가 함께 쓰는 것. 실제 Runner 프로세스를 띄우거나 이 프로세스 안에서 서버를 연다.
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { type ClientRequest, type IncomingMessage, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RunnerClient } from '@hub/hub'
import { type JobSpec, runnerPipe, runnerTokenPath } from '@hub/protocol'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { killTree } from '../src/processes.ts'

export const MAIN = join(import.meta.dirname, '../src/main.ts')
export const SECRET = 'env-secret-1f0c'
export const FOREVER = 'setInterval(() => {}, 1000)'

export interface Runner {
  child: ChildProcess
  stdout: string
  stderr: string
  /** 끝났으면 종료 코드 */
  code?: number | null
}

export let root: string
export let dataDir: string
let runners: Runner[]
export let servers: { close(): Promise<void> }[]

/** 시험마다 새 폴더를 만들고, 끝나면 띄운 Runner와 연 서버를 정리한다. */
export function setupServers(): void {
  vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hub 서버 '))
    dataDir = join(root, 'data 폴더')
    runners = []
    servers = []
  })

  afterEach(async () => {
    for (const { child, code } of runners) if (code === undefined) await killTree(child.pid!).catch(() => {})
    await until(() => runners.every(({ code }) => code !== undefined))
    for (const server of servers) await server.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  })
}

export async function until(done: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms
  while (!(await done())) {
    if (Date.now() > end) throw new Error('조건이 제한 시간 안에 이루어지지 않았다')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

export const run = (...args: string[]) => launch([MAIN, ...args])

export function launch(args: string[]): Runner {
  const child = spawn(process.execPath, args, {
    cwd: root, env: { ...process.env, RUNNER_SECRET: SECRET }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  const runner: Runner = { child, stdout: '', stderr: '' }
  child.stdout.setEncoding('utf8').on('data', (text) => (runner.stdout += text))
  child.stderr.setEncoding('utf8').on('data', (text) => (runner.stderr += text))
  child.on('close', (code) => (runner.code = code))
  runners.push(runner)
  return runner
}

export async function ready(dir = dataDir, runner = run(dir)): Promise<Runner> {
  await until(() => runner.stdout.includes('\n') || runner.code !== undefined)
  expect(runner.stderr).toBe('')
  return runner
}

export async function ended(runner: Runner): Promise<Runner> {
  await until(() => runner.code !== undefined)
  return runner
}

export const client = (dir = dataDir) => new RunnerClient({ dataDir: dir })
export const tokenOf = (dir = dataDir) => readFileSync(runnerTokenPath(dir), 'utf8')
export const logText = () => readFileSync(join(dataDir, 'runner', 'runner.log'), 'utf8')

export const spec = (jobId: string, code: string, more: Partial<JobSpec> = {}): JobSpec => ({
  jobId, command: [process.execPath, '-e', code], cwd: root, env: {}, timeoutSec: 60, maxOutputBytes: 1_000_000, ...more,
})

type Answer = { status: number; body: { error?: string } & Record<string, unknown> }
type Raw = { token?: string | null; body?: string; send?: (req: ClientRequest) => void }

/** RunnerClient가 보내지 않는 요청을 보낸다. token이 null이면 인증 헤더를 뺀다. */
export async function raw(method: string, path: string, { token = tokenOf(), body, send }: Raw = {}): Promise<Answer> {
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const headers = token === null ? {} : { authorization: `Bearer ${token}` }
    const req = request({ socketPath: runnerPipe(dataDir), method, path, headers, agent: false, timeout: 10_000 }, resolve)
    req.on('error', reject).on('timeout', () => req.destroy(new Error('답이 없다')))
    if (send) send(req)
    else req.end(body)
  })
  let text = ''
  for await (const chunk of res.setEncoding('utf8')) text += chunk
  return { status: res.statusCode!, body: JSON.parse(text) }
}
