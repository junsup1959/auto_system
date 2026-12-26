// 시험용 Hub 프로세스: node hub-process.ts <Hub 폴더> <Runner의 데이터 폴더>
// 엔진과 RunnerClient는 진짜이고 세션만 가짜다. 사용자의 요청은 시험이 IPC로 보낸다.
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import type { OutboundMessage, SessionTransport } from '@hub/protocol'
import { acquireLease, ArtifactStore, type Ctx, Engine, type Lease, migrate, openDb, renewLease, RunnerClient, type WorkFiles, Works } from '../src/index.ts'

const TICK_MS = 100
/** 꺼진 Hub의 lease를 새 Hub가 기다리는 시간의 상한. tick마다 갱신한다. */
const LEASE_MS = 1000

const [hubDir, dataDir] = process.argv.slice(2) as [string, string]
const clock = { now: () => Date.now() }

/** 지시를 받으면 수집한 숫자로 산출물을 쓰고 완료를 보고하는 세션 */
class FakeSession implements SessionTransport {
  async send(workId: string, msg: OutboundMessage): Promise<void> {
    // 실제 세션처럼 send가 끝난 뒤에 답한다.
    setImmediate(() => {
      const out = join(workspaceRoot, workId, 'runs', msg.runId, 'out')
      must(engine.ack(workId, msg.messageId))
      writeFileSync(join(out, 'report.md'), `이번 주 합계: ${readFileSync(join(out, 'total.txt'), 'utf8')}`)
      must(engine.completeStep(workId, { runId: msg.runId, stepId: msg.stepId, outputs: ['report.md'], summary: '다 썼습니다' }))
    })
  }

  status(): 'connected' {
    return 'connected'
  }
}

function must(result: { ok: true } | { ok: false; error: string }): void {
  if (!result.ok) throw new Error(result.error)
}

/** 사용자가 화면에서 하는 일 */
const requests = {
  start(yaml: string, files: WorkFiles): string {
    const { workId } = works.create(yaml, files)
    const problems = works.activate(workId)
    if (problems.length > 0) throw new Error(JSON.stringify(problems))
    return engine.startRun(workId, { requestId: randomUUID() })
  },
  approve(approvalId: string, artifactHash: string): string {
    return engine.decide(approvalId, { verdict: 'approve', artifactHash, by: 'me', via: 'web' }).state
  },
}
export type Requests = typeof requests

// 시험이 먼저 죽어도 남지 않는다.
process.on('disconnect', () => process.exit(1))

const db = openDb(join(hubDir, 'hub.db'))
migrate(db)
db.prepare("INSERT OR IGNORE INTO projects (id, name) VALUES ('p', 'p')").run()
let lease: Lease | null
while (!(lease = acquireLease(db, `hub-${process.pid}`, LEASE_MS, clock.now()))) await setTimeout(20)
const ctx: Ctx = { db, clock, lease }

const workspaceRoot = join(hubDir, 'workspaces')
const artifacts = new ArtifactStore(join(hubDir, 'artifacts'))
const dirs = { works: join(hubDir, 'works'), versions: join(hubDir, 'versions'), workspaces: workspaceRoot, jobs: join(dataDir, 'runner', 'jobs') }
// 업무 폴더의 git 커밋은 works-git.test.ts가 확인한다.
const works = new Works(ctx, dirs, artifacts, async () => {})
const engine = new Engine({ ctx, works, artifacts, workspaceRoot, runner: new RunnerClient({ dataDir }), transport: new FakeSession() })

process.on('message', ({ id, name, args }: { id: number; name: keyof Requests; args: [string, never] }) => {
  try {
    process.send!({ id, value: requests[name](...args) })
  } catch (error) {
    process.send!({ id, error: String(error) })
  }
})

for (let first = true; ; first = false) {
  renewLease(db, lease, LEASE_MS, clock.now())
  await engine.tick()
  // 첫 tick까지 마쳤다. 이어받은 실행을 이미 한 번 봤다.
  if (first) process.send!({ ready: true })
  await setTimeout(TICK_MS)
}
