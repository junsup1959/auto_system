import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { expect, test, vi } from 'vitest'
import { type Db, hubPaths, openDb } from '../src/index.ts'
import { MAIN, Proc, until } from './processes.ts'
import { HOST, internal, makeRoot, ORIGIN, raw } from './server-client.ts'

// 실제 main.ts를 띄우고 끈다. Runner는 띄우지 않는다.
vi.setConfig({ testTimeout: 60_000 })

/**
 * 메시지를 받으면 그 이름의 신호를 받은 것처럼 한다. Windows에서 다른 프로세스가 보내는 신호는 강제 종료라 Ctrl+C를 흉내 낼 수 없다.
 * main.ts를 고치지 않고 먼저 읽게 한다.
 */
const SIGNALS = `data:text/javascript,process.on('message', (signal) => process.emit(signal))`

function setup(settings?: (workspaces: string) => string) {
  const place = makeRoot()
  const { tmp, root } = settings ? makeRootWith(place, settings) : place
  const procs: Proc[] = []
  let reader: Db | undefined
  return {
    root,
    db: (): Db => (reader ??= openDb(hubPaths(root).db)),
    /** code는 main.ts보다 먼저 실행한다. */
    launch(code = ''): Proc {
      const first = code ? ['--import', `data:text/javascript,${encodeURIComponent(code)}`] : []
      const proc = new Proc(['--import', SIGNALS, ...first, MAIN, root])
      procs.push(proc)
      return proc
    },
    async close(): Promise<void> {
      await Promise.all(procs.map((proc) => proc.crash()))
      reader?.close()
      rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    },
  }
}

function makeRootWith(place: ReturnType<typeof makeRoot>, settings: (workspaces: string) => string) {
  rmSync(place.tmp, { recursive: true })
  return makeRoot(settings(join(place.tmp, '작업 공간')))
}

type Env = ReturnType<typeof setup>

/** 시험이 실패해도 띄운 프로세스를 모두 끝낸다. */
const using = (work: (env: Env) => Promise<void>, settings?: Parameters<typeof setup>[0]) => async () => {
  const env = setup(settings)
  try {
    await work(env)
  } finally {
    await env.close()
  }
}

const portOf = async (hub: Proc): Promise<number> =>
  Number((await hub.wait('Hub 준비', () => /^Hub가 준비됐습니다: http:\/\/127\.0\.0\.1:(\d+)$/m.exec(hub.stdout), 30_000))[1])
const signal = (hub: Proc, name: string) => void hub.child.send(name)

/**
 * 한 번 비운 뒤 Hub 둘이 차례로 열 포트. 다른 시험이 포트 0으로 받는 범위(49152부터) 밖에서 고르므로 그사이 빼앗기지 않는다.
 */
async function quietPort(): Promise<number> {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 20_000)
    const server = createServer()
    const free = await new Promise<boolean>((resolve) => server.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => resolve(true)))
    if (!free) continue
    await new Promise((resolve) => server.close(resolve))
    return port
  }
}

/** 지금 비어 있는 포트를 붙잡는다. */
async function holdPort(): Promise<{ port: number; release(): Promise<void> }> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: (server.address() as { port: number }).port, release: () => new Promise((resolve) => server.close(() => resolve())) }
}
const settingsFor = (port: number) => (workspaces: string) =>
  `hub: { port: ${port} }\nweb: { origins: ['${ORIGIN}'] }\nworkspaceRoot: ${JSON.stringify(workspaces)}\n`

test.concurrent('Runner 없이도 떠서 무엇이 문제인지 알린다', using(async (env) => {
  const hub = env.launch()
  const port = await portOf(hub)
  expect(await internal(port, 'health')).toMatchObject({ status: 200, body: { ok: true } })
  expect(await internal(port, 'ready')).toMatchObject({ status: 503, body: { problems: [{ path: 'runner', message: expect.stringContaining('Runner') }] } })
  expect(hub.stderr).toBe('')
  // 이 계정, SYSTEM, Administrators
  expect(execFileSync('icacls.exe', [hubPaths(env.root).run], { encoding: 'latin1' }).match(/\(OI\)\(CI\)\(F\)/g)).toHaveLength(3)
}))

test.concurrent('소켓으로 온 Expect와 두 번 적은 Host도 같은 검사를 거친다', using(async (env) => {
  const port = await portOf(env.launch())
  const head = (path: string, ...more: string[]) => raw(port, [`POST ${path} HTTP/1.1`, `Host: ${HOST}`, `Origin: ${ORIGIN}`, ...more, 'Content-Type: application/json', 'Content-Length: 2', 'Connection: close'])
  const unsigned = await head('/api/projects', 'Expect: 100-continue')
  expect(unsigned).toMatch(/^HTTP\/1\.1 401 /)
  expect(unsigned).not.toContain('100 Continue')
  expect(await head('/api/auth/login', 'Expect: something')).toMatch(/^HTTP\/1\.1 417 /)
  expect(await head('/api/auth/login', 'Host: evil.example')).toMatch(/^HTTP\/1\.1 403 /)
  expect(await raw(port, ['GET /internal/health HTTP/1.1', `Host: 127.0.0.1:${port}`, `Host: 127.0.0.1:${port}`, 'Connection: close'])).toMatch(/^HTTP\/1\.1 403 /)
}))

test.concurrent('Ctrl+C를 받으면 정리하고 0으로 끝나 다음 Hub가 기다리지 않는다', using(async (env) => {
  const hub = env.launch()
  await portOf(hub)
  signal(hub, 'SIGINT')
  expect([await hub.exit(), hub.stderr]).toEqual([0, ''])
  expect(env.db().prepare('SELECT expires_at <= ? FROM leases').pluck().get(Date.now())).toBe(1)
}))

test.concurrent('lease를 잃으면 이유를 알리고 0이 아닌 코드로 끝난다', using(async (env) => {
  const hub = env.launch()
  await portOf(hub)
  env.db().prepare("UPDATE leases SET holder = 'other', epoch = epoch + 1, expires_at = ?").run(Date.now() + 60_000)
  expect(await hub.exit()).toBe(1)
  expect(hub.stderr).toContain('lease를 잃었습니다')
  expect(env.db().prepare('SELECT holder FROM leases').pluck().get()).toBe('other')
}))

test.concurrent('출력을 받던 쪽이 사라져도 계속 돌고, Ctrl+C에 정리하고 끝난다', using(async (env) => {
  const hub = env.launch()
  const port = await portOf(hub)
  hub.child.stdout!.destroy()
  hub.child.stderr!.destroy()
  for (let i = 0; i < 5; i++) {
    expect(await internal(port, 'health')).toMatchObject({ status: 200 })
    await setTimeout(50)
  }
  signal(hub, 'SIGINT')
  expect(await hub.exit()).toBe(0)
  expect(env.db().prepare('SELECT expires_at <= ? FROM leases').pluck().get(Date.now())).toBe(1)
}))

test.concurrent('닫는 단계가 실패하면 이유를 알리고 1로 끝난다', using(async (env) => {
  const hub = env.launch()
  await portOf(hub)
  env.db().exec('ALTER TABLE leases RENAME TO leases_away')
  signal(hub, 'SIGINT')
  expect(await hub.exit()).toBe(1)
  expect(hub.stderr).toContain('no such table: leases')
  expect(hub.stdout).not.toContain('Hub를 껐습니다')
}))

test.concurrent('닫다가 멈추면 10초 뒤에 그대로 끝난다', using(async (env) => {
  // 서버가 닫혔다는 답이 오지 않는다.
  const hub = env.launch("import net from 'node:net'; net.Server.prototype.close = function () { return this }")
  await portOf(hub)
  const at = Date.now()
  signal(hub, 'SIGINT')
  expect(await hub.exit()).toBe(1)
  expect(Date.now() - at).toBeGreaterThan(9500)
  expect(hub.stderr).toContain('Hub를 10초 안에 닫지 못해')
}))

test('뜨는 중에 Ctrl+C를 눌렀어도 다른 이유로 뜨지 못했으면 그 이유를 알린다', async () => {
  const held = await holdPort()
  try {
    await using(async (env) => {
      const hub = env.launch(`import net from 'node:net'
const { listen } = net.Server.prototype
net.Server.prototype.listen = function (...args) { process.emit('SIGINT'); return listen.apply(this, args) }`)
      expect(await hub.exit()).toBe(1)
      expect(hub.stderr).toContain('hub.port')
    }, settingsFor(held.port))()
  } finally {
    await held.release()
  }
})

test('같은 폴더의 두 번째 Hub는 열지 않고 기다리다가 첫 번째가 끝나면 이어받는다', async () => {
  const port = await quietPort()
  await using(async (env) => {
    const first = env.launch()
    expect(await portOf(first)).toBe(port)
    // 같은 포트이므로 열려고 하면 오류로 끝난다.
    const second = env.launch()
    await second.wait('기다린다는 안내', () => second.stdout.includes('기다립니다'))
    expect(await internal(port, 'health')).toMatchObject({ status: 200 })
    expect(second.stdout).not.toContain('준비됐습니다')
    const epoch = () => env.db().prepare('SELECT epoch FROM leases').pluck().get()
    expect(epoch()).toBe(1)

    signal(first, 'SIGTERM')
    expect(await first.exit()).toBe(0)
    expect(await portOf(second)).toBe(port)
    expect(epoch()).toBe(2)
    expect(await internal(port, 'health')).toMatchObject({ status: 200 })

    // 기다리는 동안에도 Ctrl+C로 끌 수 있다.
    const third = env.launch()
    await third.wait('기다린다는 안내', () => third.stdout.includes('기다립니다'))
    signal(third, 'SIGINT')
    expect(await third.exit()).toBe(0)
    expect([second.ended, first.stderr, second.stderr, third.stderr]).toEqual([false, '', '', ''])
  }, settingsFor(port))()
})

test('포트가 이미 쓰이면 고칠 곳을 알리고 끝나며 lease를 남기지 않는다', async () => {
  const held = await holdPort()
  try {
    await using(async (env) => {
      const hub = env.launch()
      expect(await hub.exit()).toBe(1)
      expect(hub.stderr).toContain('hub.port')
      expect(hub.stderr).toContain(String(held.port))
      expect(hub.stderr).not.toContain('    at ')
      expect(env.db().prepare('SELECT expires_at <= ? FROM leases').pluck().get(Date.now())).toBe(1)
    }, settingsFor(held.port))()
  } finally {
    await held.release()
  }
})

test('설정이 틀리면 어느 키인지, 인자가 틀리면 사용법을 알리고 끝난다', using(async (env) => {
  const hub = env.launch()
  const usage = new Proc([MAIN])
  expect([await hub.exit(), await usage.exit()]).toEqual([1, 1])
  expect(hub.stderr).toContain('hub.prot')
  expect(hub.stderr).not.toContain('    at ')
  expect(usage.stderr).toContain('사용법')
  await until('끝', () => hub.ended && usage.ended)
}, () => 'hub: { prot: 1 }\n'))
