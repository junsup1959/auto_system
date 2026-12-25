import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { jobDir, type JobSpec } from '@hub/protocol'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { Jobs } from '../src/jobs.ts'
import { isAlive, listProcesses, matchDescendants, type ProcessTable, type Root } from '../src/processes.ts'

// 프로세스 조회의 횟수를 세고, 조회할 수 없는 상황을 만든다.
const lookup = vi.hoisted(() => ({ calls: 0, broken: false }))
vi.mock('../src/processes.ts', async (original) => {
  const processes = await original<typeof import('../src/processes.ts')>()
  return {
    ...processes,
    findDescendants: (roots: Root[]) => {
      lookup.calls++
      return lookup.broken ? Promise.reject(new Error('조회 실패')) : processes.findDescendants(roots)
    },
  }
})

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

let root: string
let dataDir: string
let work: string
let spawned: ChildProcess[]
/** 시험이 띄운 프로세스의 pid 파일 */
let pidFiles: string[]
let opened: Jobs[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hub 복구 '))
  dataDir = join(root, 'data 폴더')
  work = join(root, '실행')
  mkdirSync(work)
  spawned = []
  pidFiles = []
  opened = []
  lookup.calls = 0
  lookup.broken = false
})

afterEach(async () => {
  lookup.broken = false
  for (const child of spawned) child.kill('SIGKILL')
  for (const file of pidFiles) if (existsSync(file)) end(pidIn(file))
  for (const jobs of opened) await until(() => jobs.running() === 0)
  rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
})

async function until(done: () => boolean, ms = 15_000): Promise<void> {
  const limit = Date.now() + ms
  while (!done()) {
    if (Date.now() > limit) throw new Error('조건이 제한 시간 안에 이루어지지 않았다')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const pidIn = (file: string) => Number(readFileSync(file, 'utf8'))

function end(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {}
}

function pidFile(name: string): string {
  const file = join(work, name)
  pidFiles.push(file)
  return file
}

/** 끝난 것을 확인한 pid는 다른 프로그램이 쓸 수 있으므로 정리할 때 건드리지 않는다. */
async function gone(file: string): Promise<void> {
  const pid = pidIn(file)
  await until(() => !isAlive(pid))
  pidFiles = pidFiles.filter((each) => each !== file)
}

function script(name: string, code: string): string {
  const file = join(work, name)
  writeFileSync(
    file,
    `import { appendFileSync, renameSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
const put = (file, text) => { writeFileSync(file + '.tmp', text); renameSync(file + '.tmp', file) }
${code}`,
  )
  return file
}

const FOREVER = 'setInterval(() => {}, 1000)'

/** 실행 횟수를 남기고, 부모가 죽어도 남는 자식을 띄운 뒤 끝나지 않는 작업 */
function parent(jobId: string, file: string, more: Partial<JobSpec> = {}): JobSpec {
  const code = `appendFileSync(${JSON.stringify(join(work, 'count'))}, 'x')
const child = spawn(process.execPath, ['-e', '${FOREVER}'], { stdio: 'ignore', detached: true, windowsHide: true })
put(${JSON.stringify(file)}, String(child.pid))
${FOREVER}`
  return spec(jobId, [process.execPath, script(`${jobId}.mjs`, code)], more)
}

const spec = (jobId: string, command: string[], more: Partial<JobSpec> = {}): JobSpec =>
  ({ jobId, command, cwd: work, env: {}, timeoutSec: 60, maxOutputBytes: 1_000_000, ...more })

const recordPath = (id: string) => join(jobDir(dataDir, id), 'job.json')
const recordOf = (id: string) => JSON.parse(readFileSync(recordPath(id), 'utf8'))
const logText = () => readFileSync(join(dataDir, 'runner', 'runner.log'), 'utf8')

function writeJob(id: string, content: unknown): void {
  mkdirSync(jobDir(dataDir, id), { recursive: true })
  writeFileSync(recordPath(id), typeof content === 'string' ? content : JSON.stringify(content))
}

/** 다른 프로세스의 Jobs에서 작업을 시작하고, ready가 되면 그 프로세스만 강제 종료한다. */
async function crash(job: JobSpec, ready: () => boolean): Promise<void> {
  const host = script(
    'host.mjs',
    `const { Jobs } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../src/jobs.ts')).href)})
new Jobs({ dataDir: ${JSON.stringify(dataDir)} }).start(${JSON.stringify(job)})`,
  )
  const child = spawn(process.execPath, [host], { stdio: 'ignore', windowsHide: true })
  spawned.push(child)
  const closed = new Promise((resolve) => child.on('close', resolve))
  await until(ready)
  child.kill('SIGKILL')
  await closed
  await until(() => !isAlive(recordOf(job.jobId).pid))
}

async function recovered(): Promise<Jobs> {
  const jobs = new Jobs({ dataDir })
  opened.push(jobs)
  await jobs.recover()
  return jobs
}

describe('다시 뜬 Runner', () => {
  test('모두 죽었으면 unknown이고, 그 뒤로는 찾지 않으며, 다시 시작하면 실행된다', async () => {
    const main = pidFile('main')
    const job = spec('dead', [process.execPath, script('dead.mjs', `put(${JSON.stringify(main)}, String(process.pid)); ${FOREVER}`)])
    await crash(job, () => existsSync(main))
    await gone(main)
    const jobs = await recovered()
    await until(() => jobs.query('dead').state !== 'running')
    expect(jobs.query('dead')).toEqual({ state: 'unknown' })
    expect(recordOf('dead').lost).toBe(true)

    lookup.calls = 0
    await recovered()
    expect(lookup.calls).toBe(0)

    rmSync(main)
    pidFiles.push(main)
    jobs.start(job)
    await until(() => existsSync(main))
    expect(jobs.query('dead')).toEqual({ state: 'running' })
    expect(recordOf('dead')).not.toHaveProperty('lost')
    jobs.kill('dead')
    await gone(main)
    await until(() => jobs.running() === 0)
    expect(jobs.query('dead')).toMatchObject({ state: 'exited', exitCode: null })
  })

  test('PowerShell이 띄운 손자가 살아 있으면 running이고 다시 실행하지 않는다. 손자가 끝나면 unknown이다', async () => {
    const file = pidFile('grandchild')
    const count = join(work, 'count')
    const node = script('grandchild.mjs', `put(${JSON.stringify(file)}, String(process.pid)); ${FOREVER}`)
    const ps1 = join(work, 'start.ps1')
    writeFileSync(
      ps1,
      `\uFEFFAdd-Content -LiteralPath '${count}' -Value 'x' -NoNewline
Start-Process -FilePath '${process.execPath}' -ArgumentList '"${node}"' -WindowStyle Hidden
Start-Sleep -Seconds 600`,
    )
    const job = spec('left', ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1])
    await crash(job, () => existsSync(file))

    const jobs = await recovered()
    expect(jobs.query('left')).toEqual({ state: 'running' })
    expect(jobs.running()).toBe(1)
    jobs.start(job)
    expect(jobs.running()).toBe(1)
    expect(readFileSync(count, 'utf8')).toBe('x')

    // 끝난 뒤의 조회가 실패하는 동안에는 unknown이라 하지 않는다.
    lookup.broken = true
    lookup.calls = 0
    end(pidIn(file))
    await gone(file)
    await until(() => lookup.calls > 0)
    expect(jobs.query('left')).toEqual({ state: 'running' })
    lookup.broken = false
    await until(() => jobs.query('left').state !== 'running')
    expect(jobs.query('left')).toEqual({ state: 'unknown' })
    expect(jobs.running()).toBe(0)
    expect(logText()).toContain('조회 실패')
  })

  test('kill과, 처음 시작한 때부터 잰 제한 시간이 남은 프로그램을 끝내고 unknown이 된다', async () => {
    const killed = pidFile('killed')
    const late = pidFile('late')
    await crash(parent('killed', killed), () => existsSync(killed))
    await crash(parent('late', late), () => existsSync(late))
    writeJob('late', { ...recordOf('late'), timeoutSec: 0.001 })
    // 띄우는 데 오래 걸려 기록한 시작 시각이 실제보다 5초 늦은 작업
    const launchedAt = Date.now()
    const slow = spawn(process.execPath, ['-e', FOREVER], { stdio: 'ignore', windowsHide: true })
    spawned.push(slow)
    writeJob('slow', { command: ['x'], cwd: work, env: [], timeoutSec: 60, pid: slow.pid, launchedAt, startedAt: Date.now() + 5000 })

    const jobs = await recovered()
    expect(jobs.running()).toBe(3)
    for (const id of ['killed', 'killed', 'slow']) jobs.kill(id)
    for (const id of ['killed', 'late', 'slow']) expect(jobs.query(id)).toEqual({ state: 'running' })
    await until(() => jobs.running() === 0)
    for (const id of ['killed', 'late', 'slow']) expect(jobs.query(id)).toEqual({ state: 'unknown' })
    expect(isAlive(slow.pid!)).toBe(false)
    await gone(killed)
    await gone(late)
  })

  test('pid를 관계없는 프로세스가 쓰고 있거나 쓰다 끝났으면 unknown이고, 그 프로세스와 자식을 죽이지 않는다', async () => {
    const other = spawn(process.execPath, ['-e', FOREVER], { stdio: 'ignore', windowsHide: true })
    spawned.push(other)
    writeJob('reused', { command: ['x'], cwd: work, env: [], timeoutSec: 1, pid: other.pid, startedAt: Date.now() - 60_000 })
    // 제한 시간이 한참 지난 뒤 같은 pid로 떠서 프로그램을 띄우고 끝난 프로세스
    const file = pidFile('launched')
    const launcher = spawn(process.execPath, [script('launcher.mjs', `const child = spawn(process.execPath, ['-e', '${FOREVER}'], { stdio: 'ignore', detached: true, windowsHide: true })
put(${JSON.stringify(file)}, String(child.pid))
child.unref()`)], { stdio: 'ignore', windowsHide: true })
    spawned.push(launcher)
    await until(() => existsSync(file) && launcher.exitCode !== null)
    writeJob('launcher', { command: ['x'], cwd: work, env: [], timeoutSec: 1, pid: launcher.pid, startedAt: Date.now() - 600_000 })
    const jobs = await recovered()
    for (const id of ['reused', 'launcher']) {
      expect(jobs.query(id)).toEqual({ state: 'unknown' })
      jobs.kill(id)
    }
    expect(jobs.running()).toBe(0)
    expect(isAlive(other.pid!)).toBe(true)
    expect(isAlive(pidIn(file))).toBe(true)
  })

  test('찾을 작업이 없으면 프로세스를 조회하지 않는다', async () => {
    await recovered()
    writeJob('done', { command: ['x'], cwd: work, env: [], timeoutSec: 1, pid: process.pid, startedAt: Date.now() })
    writeFileSync(
      join(jobDir(dataDir, 'done'), 'result.json'),
      JSON.stringify({ state: 'exited', exitCode: 0, timedOut: false, outputExceeded: false, outputTail: '', logPath: 'x' }),
    )
    // 띄우기 전에 꺼진 작업
    writeJob('early', { command: ['x'], cwd: work, env: [], timeoutSec: 1 })
    mkdirSync(jobDir(dataDir, 'empty'))
    mkdirSync(join(dataDir, 'runner', 'jobs', '다른 폴더'))
    writeFileSync(join(dataDir, 'runner', 'jobs', 'file'), '')
    const jobs = await recovered()
    expect(lookup.calls).toBe(0)
    expect(jobs.query('done')).toMatchObject({ state: 'exited' })
    expect(jobs.query('early')).toEqual({ state: 'unknown' })
  })

  test.each([
    ['깨진 JSON', '{'],
    ['객체가 아님', 'null'],
    ['시작 시각이 없음', { timeoutSec: 1, pid: 1234 }],
    ['숫자가 아닌 제한 시간', { timeoutSec: 'x', pid: 1234, startedAt: 1 }],
  ])('job.json: %s. unknown으로 두고 runner.log에 남긴다', async (_name, content) => {
    writeJob('broken', content)
    const jobs = await recovered()
    expect(jobs.query('broken')).toEqual({ state: 'unknown' })
    expect(lookup.calls).toBe(0)
    expect(logText()).toContain('broken')
  })

  test('job.json을 읽을 수 없거나 조회할 수 없으면 recover가 실패한다', async () => {
    mkdirSync(recordPath('locked'), { recursive: true }) // 폴더라서 읽을 수 없다
    await expect(new Jobs({ dataDir }).recover()).rejects.toThrow('작업 기록을 읽을 수 없습니다 [EISDIR]')
    rmSync(recordPath('locked'), { recursive: true })
    const record = { command: ['x'], cwd: work, env: [], timeoutSec: 1, pid: process.pid, startedAt: Date.now() - 60_000 }
    writeJob('locked', record)
    lookup.broken = true
    await expect(new Jobs({ dataDir }).recover()).rejects.toThrow('조회 실패')
    expect(recordOf('locked')).toEqual(record)
  })
})

describe('후손 찾기', () => {
  const START = 1_000_000
  const main: Root = { pid: 10, from: START, to: START + 2000 }
  const find = (rows: [pid: number, parent: number, startedAt: number][], roots = [main], sessionStart?: number) => {
    const table: ProcessTable = { sessionStart, processes: rows.map(([pid, parent, startedAt]) => ({ pid, parent, startedAt })) }
    const found = matchDescendants(table, roots)
    return roots.map((each) => found.get(each)!.map((process) => process.pid))
  }

  test('본체와 후손을 위에서부터 찾고, 부모보다 먼저 시작한 프로세스는 뺀다', () => {
    expect(find([[12, 11, START + 9], [11, 10, START + 5], [10, 1, START + 1], [13, 11, START + 4], [14, 10, START - 1], [15, 1, START + 9]]))
      .toEqual([[10, 11, 12]])
  })

  test('본체가 없어도 자식을 찾는다', () => {
    expect(find([[11, 10, START + 90_000], [12, 11, START + 90_001]])).toEqual([[11, 12]])
  })

  test('본체의 pid를 다른 프로세스가 쓰면 그보다 먼저 생긴 자식만 우리 것이다', () => {
    expect(find([[10, 1, START + 50_000], [11, 10, START + 40_000], [12, 10, START + 50_000], [13, 10, START + 60_000]])).toEqual([[11]])
  })

  test('본체가 살아 있을 수 없는 때에 생긴 자식은 우리 것이 아니다. 자식의 자식에는 적용하지 않는다', () => {
    const limited: Root = { ...main, childrenUntil: START + 60_000 }
    const rows: [number, number, number][] = [[11, 10, START + 50_000], [12, 11, START + 90_000], [13, 10, START + 5 * 3_600_000]]
    expect(find(rows, [limited])).toEqual([[11, 12]])
    // 본체가 살아 있으면 그 자식은 모두 우리 것이다.
    expect(find([[10, 1, START + 1], ...rows], [limited])).toEqual([[10, 11, 13, 12]])
  })

  test('이 Runner 자신과 Runner가 띄운 것은 우리 것이 아니다', () => {
    expect(find([[process.pid, 10, START + 50_000], [11, process.pid, START + 60_000]])).toEqual([[]])
    expect(find([[process.pid, 1, START + 1], [11, process.pid, START + 2]], [{ ...main, pid: process.pid }])).toEqual([[]])
  })

  test('끝내기 직전에 pid를 나중에 시작한 프로세스가 쓰고 있으면 맞지 않는다', () => {
    const exact: Root = { pid: 10, from: START, to: START }
    expect(find([[10, 1, START]], [exact])).toEqual([[10]])
    expect(find([[10, 1, START + 1], [11, 10, START + 2]], [exact])).toEqual([[]])
  })

  test('같은 pid를 쓴 두 작업의 자식을 나눈다', () => {
    const later: Root = { pid: 10, from: START + 50_000, to: START + 52_000 }
    expect(find([[11, 10, START + 40_000], [12, 10, START + 60_000]], [main, later])).toEqual([[11], [12]])
  })

  test('지금의 Windows 세션보다 먼저 시작한 작업은 찾지 않는다', () => {
    const rows: [number, number, number][] = [[10, 1, START + 1], [11, 10, START + 90_000]]
    expect(find(rows, [main], START + 60_000)).toEqual([[]])
    expect(find(rows, [main], START - 60_000)).toEqual([[10, 11]])
  })
})

describe('프로세스 조회', () => {
  test('시작 시각과 부모, 세션의 시작을 읽는다', async () => {
    const before = Date.now()
    const child = spawn(process.execPath, ['-e', FOREVER], { stdio: 'ignore', windowsHide: true })
    spawned.push(child)
    const after = Date.now()
    const { sessionStart, processes } = await listProcesses()
    const row = processes.find(({ pid }) => pid === child.pid)!
    expect(row.parent).toBe(process.pid)
    expect(row.startedAt).toBeGreaterThan(before - 100)
    expect(row.startedAt).toBeLessThan(after + 100)
    // 세션 0(서비스)에는 winlogon.exe가 없다.
    if (sessionStart !== undefined) expect(sessionStart).toBeLessThan(before)
  })

  test('PowerShell을 부를 수 없으면 거부한다', async () => {
    vi.stubEnv('SystemRoot', join(root, '없음'))
    try {
      await expect(listProcesses()).rejects.toThrow('프로세스 목록을 조회할 수 없습니다')
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
