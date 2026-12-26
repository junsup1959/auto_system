// 실제 Hub, Runner, bridge 프로세스와 가짜 Claude를 띄우는 시험이 함께 쓰는 것
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from 'vitest'
import { type ChannelMessage, type FakeClaude, startFakeClaude } from '../../bridge/test/fake-claude.ts'
import { hubPaths } from '../src/index.ts'
import { MAIN, Proc, quietPort, RUNNER, until } from './processes.ts'
import { makeRoot, ORIGIN } from './server-client.ts'

/** 강제 종료한 Hub의 lease(15초)가 끝나기를 기다린다. */
const TAKEOVER_MS = 30_000

export interface Session {
  claude: FakeClaude
  /** 이 종류의 메시지를 기다려 ack까지 한다. */
  take(kind: string): Promise<ChannelMessage>
  kinds(): string[]
}

export async function makePlace() {
  const { tmp, root, workspaces } = makeRoot()
  const paths = hubPaths(root)
  // bridge는 Hub를 다시 띄운 뒤에도 같은 주소로 연결한다.
  const port = await quietPort()
  writeFileSync(join(root, 'config', 'settings.yaml'),
    `hub: { port: ${port} }\nweb: { origins: ['${ORIGIN}'] }\nworkspaceRoot: ${JSON.stringify(workspaces)}\n`)
  const procs: Proc[] = []
  const sessions: FakeClaude[] = []
  const secrets = new Set<string>()
  const launch = (args: string[]) => {
    const proc = new Proc(args)
    procs.push(proc)
    return proc
  }
  return {
    tmp, root, port, secrets,
    runDir: (workId: string, runId: string) => join(workspaces, workId, 'runs', runId),
    async startRunner(): Promise<void> {
      const runner = launch([RUNNER, paths.dataDir])
      await runner.wait('Runner 준비', () => runner.stdout.includes('\n'))
    },
    async startHub(): Promise<Proc> {
      const hub = launch([MAIN, root])
      await hub.wait('Hub 준비', () => hub.stdout.includes('Hub가 준비됐습니다'), TAKEOVER_MS)
      return hub
    },
    /** start-work가 연 세션처럼 업무의 토큰으로 bridge를 띄우고, 확인 메시지에 답한다. */
    async openSession(workId: string, windowId: string): Promise<Session> {
      const dir = join(paths.run, workId)
      for (const kind of ['bridge', 'hook']) secrets.add(readFileSync(join(dir, `${kind}.token`), 'utf8'))
      const claude = await startFakeClaude({
        HUB_URL: `ws://127.0.0.1:${port}/session`, HUB_SESSION_ID: `session-${workId}`, HUB_WINDOW_ID: windowId, WORK_ID: workId,
        WORK_TOKEN_FILE: join(dir, 'bridge.token'), HUB_HOOK_TOKEN: readFileSync(join(dir, 'hook.token'), 'utf8'),
      }, tmp)
      sessions.push(claude)
      const session: Session = {
        claude,
        kinds: () => claude.messages.map(({ meta }) => meta.kind),
        async take(kind) {
          const message = await until(`${kind} 메시지`, () => claude.messages.find(({ meta }) => meta.kind === kind))
          expect(await claude.call('ack', { message_id: message.meta.message_id })).toMatchObject({ ok: true })
          return message
        },
      }
      await session.take('probe')
      return session
    },
    /** 띄운 것을 모두 끝내고, 남긴 기록에 오류와 비밀값이 없는지 본다. */
    async close(): Promise<void> {
      // 하나를 닫지 못해도 나머지를 끝낸다. 남은 프로세스는 다음 시험의 포트와 폴더를 붙잡는다.
      const ended = [...await Promise.allSettled(sessions.map((s) => s.close())), ...await Promise.allSettled(procs.map((proc) => proc.crash()))]
      const logs = procs.map((proc) => proc.stdout).join('')
      rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
      expect(ended.filter(({ status }) => status === 'rejected')).toEqual([])
      expect(procs.map((proc) => proc.stderr).join('')).toBe('')
      expect(sessions.flatMap((session) => session.errors)).toEqual([])
      for (const secret of secrets) expect(logs).not.toContain(secret)
    },
  }
}

export type Place = Awaited<ReturnType<typeof makePlace>>

/** 시험이 실패해도 띄운 프로세스를 모두 끝낸다. */
export const inPlace = (work: (place: Place) => Promise<void>) => async () => {
  const place = await makePlace()
  try {
    await work(place)
  } catch (error) {
    // 정리하다 난 오류가 시험이 실패한 까닭을 가리지 않게 한다.
    await place.close().catch(() => {})
    throw error
  }
  await place.close()
}
