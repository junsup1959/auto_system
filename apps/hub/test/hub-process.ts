// 시험용 Hub 프로세스: node hub-process.ts <운영 폴더>
// startHub는 진짜이고 세션만 가짜다. 사용자의 요청은 시험이 IPC로 보낸다.
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { OutboundMessage, SessionTransport } from '@hub/protocol'
import { loadSettings, startHub, type WorkFiles } from '../src/index.ts'

/** 꺼진 Hub의 lease를 새 Hub가 기다리는 시간의 상한. 운영 값(15초)이면 시험이 그만큼 길어진다. */
const LEASE_MS = 1000

const root = resolve(process.argv[2]!)
const { workspaceRoot } = loadSettings(root)

/** 지시를 받으면 수집한 숫자로 산출물을 쓰고 완료를 보고하는 세션 */
class FakeSession implements SessionTransport {
  async send(workId: string, msg: OutboundMessage): Promise<void> {
    // 실제 세션처럼 send가 끝난 뒤에 답한다.
    setImmediate(() => {
      const out = join(workspaceRoot, workId, 'runs', msg.runId!, 'out')
      must(engine.ack(workId, msg.messageId))
      writeFileSync(join(out, 'report.md'), `이번 주 합계: ${readFileSync(join(out, 'total.txt'), 'utf8')}`)
      must(engine.completeStep(workId, { runId: msg.runId!, stepId: msg.stepId!, outputs: ['report.md'], summary: '다 썼습니다' }))
      hub.kick()
    })
  }

  async answerPermission(): Promise<void> {}

  status(): 'connected' {
    return 'connected'
  }

  sessionKey(): string {
    return 'i1:s1'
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

const hub = await startHub({ root, transport: new FakeSession(), leaseMs: LEASE_MS })
const { engine, works } = hub
if (works.projects().length === 0) works.createProject({ id: 'p', name: 'p' })

process.on('message', ({ id, name, args }: { id: number; name: keyof Requests; args: [string, never] }) => {
  try {
    const value = requests[name](...args)
    hub.kick()
    process.send!({ id, value })
  } catch (error) {
    process.send!({ id, error: String(error) })
  }
})

// 이어받은 실행을 이미 한 번 봤다.
await engine.tick()
process.send!({ ready: true })
