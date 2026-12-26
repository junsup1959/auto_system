// Hub를 이루는 것을 하나로 묶는다. 순서: 설정, DB, 마이그레이션, lease 대기, 엔진, 포트, 되풀이
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { setTimeout } from 'node:timers/promises'
import type { SessionTransport } from '@hub/protocol'
import { buildServer, type ServerDeps } from './api/server.ts'
import { serveSessions, sessionUpgrade } from './api/session.ts'
import { ArtifactStore } from './artifacts/store.ts'
import { Auth } from './auth/auth.ts'
import { hubPaths, loadSettings, type Settings } from './config.ts'
import { acquireLease, assertLease, type Ctx, type Lease, LeaseLostError, releaseLease, renewLease } from './db/lease.ts'
import { migrate } from './db/migrate.ts'
import { type Db, openDb } from './db/open.ts'
import { Engine } from './engine/engine.ts'
import { removeLeftovers } from './engine/prepare.ts'
import { Refused } from './errors.ts'
import { Loop, withoutRepeats } from './loop.ts'
import { RunnerClient } from './runner/client.ts'
import { ChannelTransport } from './session/channel.ts'
import { SessionHooks } from './session/hooks.ts'
import { Permissions } from './session/permissions.ts'
import { Records } from './session/records.ts'
import { WorkTokens } from './session/tokens.ts'
import { Usage } from './session/usage.ts'
import { Works } from './works/works.ts'

/** 꺼진 Hub의 자리를 새 Hub가 기다리는 시간의 상한 */
const LEASE_MS = 15_000
const WAIT_MS = 500

export interface HubOptions {
  /** 운영 폴더 */
  root: string
  /** 없으면 업무 세션의 bridge를 /session으로 받는다. */
  transport?: SessionTransport
  /** 다른 Hub가 이 폴더를 쓰고 있어 기다리기 시작했다. */
  onWaiting?(): void
  /** lease를 잃었다. 받을 수 있는 요청에도 503을 주는 상태이며, 부른 쪽이 close()를 부르고 프로세스를 끝내야 한다. */
  onLost?(error: unknown): void
  /** 뜨기 전에 취소하면 그 이유로 거부한다. */
  signal?: AbortSignal
  log?: ServerDeps['log']
  /** 토큰이 든 폴더를 다른 계정이 읽지 못하게 한다. 실패하면 기록만 남기고 뜬다. */
  protect?(dir: string): Promise<void>
  /** 시험만 줄인다. */
  leaseMs?: number
}

export interface RunningHub {
  port: number
  engine: Engine
  works: Works
  /** 엔진이 바로 다음 일을 하게 한다. */
  kick(): void
  /** 하던 일을 멈추고 lease를 내려놓는다. 여러 번 불러도 한 번만 한다. 실패한 단계가 있으면 나머지를 모두 한 뒤 거부한다. */
  close(): Promise<void>
}

async function waitForLease(db: Db, ttlMs: number, { signal, onWaiting }: HubOptions): Promise<Lease> {
  const holder = `hub-${process.pid}-${randomUUID()}`
  for (let first = true; ; first = false) {
    signal?.throwIfAborted()
    const lease = acquireLease(db, holder, ttlMs, Date.now())
    if (lease) return lease
    if (first) onWaiting?.()
    await setTimeout(WAIT_MS, undefined, { signal })
  }
}

export async function startHub(opts: HubOptions): Promise<RunningHub> {
  const settings = loadSettings(opts.root)
  const paths = hubPaths(opts.root)
  const leaseMs = opts.leaseMs ?? LEASE_MS
  mkdirSync(paths.dataDir, { recursive: true })
  const db = openDb(paths.db)
  try {
    migrate(db)
    const lease = await waitForLease(db, leaseMs, opts)
    try {
      return await assemble(opts, settings, { db, lease, clock: { now: () => Date.now() } }, leaseMs)
    } catch (error) {
      try {
        releaseLease(db, lease, Date.now())
      } catch {
        // 뜨지 못한 이유가 더 중요하다. 다음 Hub가 lease의 기한까지 기다릴 뿐이다.
      }
      throw error
    }
  } catch (error) {
    db.close()
    throw error
  }
}

async function assemble(opts: HubOptions, settings: Settings, ctx: Ctx, leaseMs: number): Promise<RunningHub> {
  const { db, lease } = ctx
  const paths = hubPaths(opts.root)
  const { workspaceRoot, limits } = settings
  const artifacts = new ArtifactStore(paths.artifacts)
  const tokens = new WorkTokens(ctx, paths.run)
  const works = new Works(ctx, { works: paths.works, versions: paths.versions, workspaces: workspaceRoot, jobs: paths.jobs }, artifacts, tokens)
  const auth = new Auth(ctx)
  const runner = new RunnerClient({ dataDir: paths.dataDir })
  const logRunError = withoutRepeats((what, err) => log(what, err))
  const logSession = withoutRepeats((what, err) => log(what, err))
  const records = new Records(ctx)
  const channel = opts.transport ? undefined : new ChannelTransport({
    ctx, ackTimeoutSec: limits.ackTimeoutSec, engine: () => engine, permissions: () => permissions, clean: (text) => records.cleanText(text),
    hookTokenLive: (workId, hash) => tokens.isLive(workId, 'hook', hash),
    kick: () => kick(), log: (what, error) => logSession(what, error),
  })
  const transport = opts.transport ?? channel!
  const engine: Engine = new Engine({
    ctx, works, artifacts, runner, workspaceRoot, limits, transport,
    onRunError: (id, error) => logRunError(id === undefined ? '세션에 메시지를 보내지 못했습니다' : `실행을 진행하지 못했습니다: ${id}`, error),
  })
  const permissions: Permissions = new Permissions({ ctx, transport, engine, records })
  let loop: Loop | undefined
  const log = (what: string, err: unknown) => app.log.error({ err }, what)
  let lost = false
  const kick = () => loop?.kick()
  const hooks = channel && new SessionHooks({ ctx, engine, channel, permissions, records, kick, log: (what, error) => logSession(what, error) })
  const usage = channel && new Usage({ ctx, log: (what, error) => logSession(what, error) })
  const app = buildServer({
    ctx, auth, tokens, works, engine, artifacts, settings, kick, hooks, usage, permissions, log: opts.log, lost: () => lost,
    session: channel && sessionUpgrade(channel, tokens), sessionState: channel && ((workId) => channel.detail(workId)),
    seats: channel && (() => channel.seats()),
    async ready() {
      // DB도 읽어 본다.
      assertLease(ctx)
      try {
        await runner.health()
        return { problems: [] }
      } catch (error) {
        return { problems: [{ path: 'runner', message: (error as Error).message }] }
      }
    },
  })

  if (channel) serveSessions(app, ctx, channel)
  if (opts.log) ctx.log = log

  try {
    try {
      await opts.protect?.(paths.run)
    } catch (error) {
      log(`업무 토큰 폴더를 지키지 못해 이 PC의 다른 계정이 토큰을 읽을 수 있습니다: ${paths.run}. ${(error as Error).message}`, error)
    }
    // 앞의 Hub가 토큰을 바꾸다 꺼졌을 수 있다. 세션이 붙기 전에 맞춘다.
    tokens.ensureAll()
    channel?.listening()
    await app.listen({ host: '127.0.0.1', port: settings.hub.port })
    opts.signal?.throwIfAborted()
  } catch (error) {
    await app.close()
    const { code } = error as NodeJS.ErrnoException
    if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error
    const why = code === 'EADDRINUSE' ? '다른 프로그램이 쓰고 있습니다' : 'Windows가 이 포트를 쓰지 못하게 합니다'
    throw new Refused(`포트 ${settings.hub.port}을 열 수 없습니다. ${why}. 그 프로그램을 끄거나 config/settings.yaml의 hub.port를 바꾸세요`)
  }

  /** 하던 정리 작업이 오래 닫기를 막지 않게 한다. */
  const leaving = new AbortController()
  loop = new Loop({
    renew: () => renewLease(db, lease, leaseMs, ctx.clock.now()),
    tick: () => engine.tick(),
    async housekeep() {
      // 하나가 계속 실패해도 다른 것은 한다.
      const chores = [
        ['끝난 로그인', () => auth.deleteEnded()], ['휴지통', () => works.purgeExpired()], ['도구 기록', () => records.deleteOld()],
        ['꺼진 복사의 임시 폴더', () => removeLeftovers(ctx, workspaceRoot, leaving.signal)],
      ] as const
      for (const [what, work] of chores) {
        try {
          await work()
        } catch (error) {
          if (error instanceof LeaseLostError) throw error
          log(`정리 작업에 실패했습니다: ${what}`, error)
        }
      }
    },
    onLost(error) {
      lost = true
      opts.onLost?.(error)
    },
    log,
    renewMs: leaseMs / 3,
  })
  void works.reconcile()

  let closing: Promise<void> | undefined
  async function shutdown(running: Loop): Promise<void> {
    leaving.abort()
    const cleaned = running.stop()
    const errors: unknown[] = []
    const stopEngine = async () => {
      for (const { runId, doing } of await engine.stop()) app.log.warn(`끝나기를 기다리다 그만뒀습니다: ${runId === undefined ? '' : `${runId} `}${doing}`)
    }
    // 하나가 실패해도 lease는 내려놓는다. 답을 못 받고 남은 요청은 닫힌 DB를 만나 오류로 끝나고 기록만 남는다.
    const steps = [
      () => app.close(), stopEngine, () => works.stop(), () => cleaned,
      () => releaseLease(db, lease, ctx.clock.now()), () => db.close(),
    ]
    for (const step of steps) {
      try {
        await step()
      } catch (err) {
        log('Hub를 닫는 중에 실패했습니다', err)
        errors.push(err)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, errors.map(String).join('\n'))
  }

  const { port } = app.server.address() as AddressInfo
  return { port, engine, works, kick, close: () => (closing ??= shutdown(loop!)) }
}
