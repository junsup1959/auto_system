import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArtifactStore } from '../src/artifacts/store.ts'
import { acquireLease, type Ctx } from '../src/db/lease.ts'
import { migrate } from '../src/db/migrate.ts'
import { openDb } from '../src/db/open.ts'
import { WorkTokens } from '../src/session/tokens.ts'
import { type WorkFiles, Works } from '../src/works/works.ts'
import { FakeClock } from './fakes.ts'

export const id = 'report'

export interface Def {
  id?: string
  name?: string
  project?: string
  type?: string
  dataPolicy?: string
  triggers?: string
  workspace?: boolean
  run?: string
  target?: string
  show?: string
}

export const yaml = (d: Def = {}) => `# 주석도 그대로 남는다
id: ${d.id ?? id}
name: ${d.name ?? '주간 보고서'}
project: ${d.project ?? 'p'}
type: ${d.type ?? 'document'}
lifetime: recurring
dataPolicy: ${d.dataPolicy ?? 'external_ok'}
triggers: ${d.triggers ?? '[]'}
${d.workspace ? 'workspace: { kind: git }\n' : ''}steps:
  - { id: collect, kind: script, run: ${d.run ?? 'collect.py'}, output: report.md }
  - { id: confirm, kind: approval, needs: [collect], show: [${d.show ?? 'report.md'}] }
  - { id: publish, kind: action, needs: [confirm], action: file.publish, artifact: report.md, target: reports }
targets:
  reports: { kind: folder, path: "${d.target ?? 'C:/work/reports'}" }
`

export const files: WorkFiles = {
  'instructions.md': '지침',
  'scripts/collect.py': 'print(1)\n',
  'templates/양식 1.md': '# 양식',
}

export function setup(commit?: ConstructorParameters<typeof Works>[4]) {
  const tmp = mkdtempSync(join(tmpdir(), 'hub 업무 '))
  const db = openDb(join(tmp, 'hub.db'))
  // 디스크 동기화를 기다리지 않는다. 정전은 시험하지 않는다.
  db.pragma('synchronous = OFF')
  migrate(db)
  db.prepare("INSERT INTO projects (id, name) VALUES ('p', 'p'), ('q', 'q')").run()
  const clock = new FakeClock(1000)
  const ctx: Ctx = { db, clock, lease: acquireLease(db, 'a', 60_000, 0)! }
  const dirs = { works: join(tmp, 'works'), versions: join(tmp, 'versions'), workspaces: join(tmp, 'workspaces'), jobs: join(tmp, 'runner', 'jobs') }
  const store = new ArtifactStore(join(tmp, 'artifacts'))
  const tokens = new WorkTokens(ctx, join(tmp, '.run'))
  const works = new Works(ctx, dirs, store, tokens, commit)
  const close = () => {
    db.close()
    rmSync(tmp, { recursive: true, force: true })
  }
  return { tmp, db, ctx, clock, dirs, store, tokens, works, close }
}

/**
 * update를 거치지 않고 현재 버전의 정의를 바꾼다.
 * 새 버전의 Hub가 저장한 뒤 되돌린 상황처럼, 저장 때의 검사를 통과하지 않은 내용을 만든다.
 */
export function forceStored(env: Pick<ReturnType<typeof setup>, 'db' | 'works'>, text: string, stored: WorkFiles = files, workId = id): void {
  const version = env.db.prepare('SELECT current_version FROM works WHERE id = ?').pluck().get(workId) as number
  writeFileSync(join(env.works.versionDir(workId, version), 'work.yaml'), text)
  const entries = Object.entries(stored).sort(([a], [b]) => (a < b ? -1 : 1))
  const hash = createHash('sha256').update(JSON.stringify([text, entries])).digest('hex')
  env.db.prepare('UPDATE work_versions SET files_hash = ? WHERE work_id = ? AND version = ?').run(hash, workId, version)
}
