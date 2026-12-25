# 1-1 실행 엔진 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 문서 업무 하나가 `script → agent → check → script → approval → file.publish`까지 진행되고, 어느 시점에 꺼져도 이어지는 엔진을 라이브러리로 만든다.

**Architecture:** `apps/hub`의 엔진은 SQLite를 유일한 상태로 쓰고, 프로세스 실행과 세션 통신은 `JobRunner`, `SessionTransport` 인터페이스 뒤에 둔다. 이 부분에서는 두 인터페이스의 가짜 구현만 쓴다. 엔진은 `tick()`을 부를 때마다 DB를 읽고 다음 동작을 정하므로, 다시 시작하는 것과 계속하는 것이 같은 경로다.

**Tech Stack:** TypeScript(ESM, strict), Node.js 24 LTS, pnpm workspace, Vitest, better-sqlite3(WAL), zod, yaml

**Spec:** [ARCHITECTURE.md](../../ARCHITECTURE.md) 5, 6, 7, 8, 11, 16.4, 18장. 전체 순서는 [phase1-roadmap.md](phase1-roadmap.md)

## Global Constraints

- 유료 서비스와 유료 패키지를 쓰지 않는다.
- 엔진에 업무 유형(`document`, `development` 등)별 분기를 넣지 않는다.
- 상태 변경은 `transition()` 하나로만 한다. 상태 변경과 이벤트 기록은 한 트랜잭션이다.
- 모든 쓰기는 `writeTx()`를 거쳐 lease 번호를 확인한다. 예외는 마이그레이션뿐이다.
- 마이그레이션은 추가만 한다. `DROP`, `RENAME`을 쓰지 않는다.
- 명령은 인자 배열로만 다룬다. 셸 문자열로 합치지 않는다.
- 시각은 `Clock`으로 받는다. 엔진 코드에서 `Date.now()`를 직접 부르지 않는다.
- 테스트는 `FakeTransport`와 `FakeRunner`를 쓴다. Claude를 부르지 않는다.
- 사용자에게 보이는 문구와 문서는 한국어다.
- 작업마다 관련 `doc/` 문서를 같은 커밋에서 고친다. 설정과 스크립트에는 근거(내용, 이유, 공식 문서 주소, 요약)를 적는다(CLAUDE.md).
- 커밋 메시지 끝에 `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`을 넣는다.

**구현 전 점검에서 정한 것**

- 5장의 예 2에는 `dataPolicy`가 빠져 있었다. 자료 정책은 필수이므로 ARCHITECTURE.md의 예에 `external_ok`를 넣었다.
- `show`에는 앞 단계의 산출물, 앞 단계의 id, 기본 이름 `diff`와 `review`만 쓸 수 있다. `output: commit`은 파일이 아닌 기본 이름이다. `check`에는 `run`과 `command` 중 하나만 있어야 한다. `triggers`와 `targets`는 생략할 수 있다.
- 예약 트리거가 있는 업무는 활성화되지 않으므로, 작업 5~9의 테스트는 예 1에서 `triggers`를 비운 정의를 쓴다.
- 실행 하나에서는 단계를 한 번에 하나씩, 정의에 적힌 순서로 진행한다. 실행 상태가 하나뿐이라 동시에 진행하면 표현할 수 없다.
- `timeoutSec`의 기본값은 600, `maxOutputBytes`의 기본값은 10 MiB다. (자체 결정)
- 산출물이 없는 단계(`check`)를 `show`에 적으면 저장된 단계 결과를 키 순서로 정렬한 JSON의 sha256을 그 이름의 해시로 쓴다.
- 영구 삭제는 `works.purged_at`으로 표시하고 행은 남긴다. 상태 이름을 새로 만들지 않는다. 산출물 파일은 다른 업무가 같은 해시를 쓰지 않을 때만 지운다.
- `needs_check`를 `succeeded`로 확정할 때도 `output`이 있는 단계는 파일이 있어야 한다.
- 메시지가 `queued`일 때 꺼지면 다시 시작한 뒤 보낸다. `sent`로 저장한 뒤에 꺼지면 실제로 보냈는지와 관계없이 다시 보내지 않는다.
- 아직 처리기가 없는 단계 종류나 읽을 수 없는 정의를 만나면 조용히 건너뛰지 않고 실행을 `needs_check`로 바꾼다(ARCHITECTURE.md 16.4). 그 밖의 오류는 버그이므로 그대로 던진다.
- `0001_init.sql`은 1-6에서 처음 배포하기 전까지 고칠 수 있다. 그 뒤로는 새 파일만 추가한다.

## Review Focus

1. 저장할 폴더가 없거나 접근할 수 없을 때: 폴더를 만들지 않고 단계를 `failed`로 두며 경로를 알려 준다. (작업 8)
2. 저장 도중 꺼져서 파일이 일부만 써졌을 때: 덮어쓰거나 성공으로 처리하지 않고 `needs_check`로 둔다. (작업 8)
3. PC가 절전에서 깨어나 시각이 크게 건너뛸 때: 다른 Hub가 lease를 가져가지 않았으면 계속 쓸 수 있고, `ack`를 기다리던 메시지는 자동으로 다시 보내지 않고 `unconfirmed`가 된다. (작업 3, 6)
4. 경로에 한글과 공백이 있을 때: 산출물 복사와 저장이 그대로 된다. (작업 4, 8)
5. Claude가 완료를 보고했지만 산출물이 없거나 비어 있을 때: 완료로 받지 않고 이유를 돌려준다. (작업 6)

## 파일 구조

```
package.json, pnpm-workspace.yaml, tsconfig.base.json, vitest.config.ts
packages/protocol/src/
  states.ts          상태 이름
  definition.ts      work.yaml 스키마와 검증
  ports.ts           JobRunner, SessionTransport, Clock
apps/hub/src/
  db/open.ts, db/migrate.ts, db/lease.ts, db/events.ts, db/migrations/0001_init.sql
  engine/transition.ts    상태 전이 (유일한 통로)
  engine/engine.ts        tick, startRun, cancelRun
  engine/graph.ts         다음에 할 단계, 되돌아갈 단계 계산 (순수 함수)
  engine/steps/{job,agent,approval,action}.ts   단계 종류별 처리
  works/works.ts          업무 생성, 수정, 상태
  artifacts/store.ts      해시 이름 사본
  approvals/approvals.ts
  effects/publish.ts
apps/hub/test/fakes.ts    FakeRunner, FakeTransport, FakeClock, setupHub
```

---

### Task 1: 작업 공간과 업무 정의 검증

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest.config.ts`, `packages/protocol/{package.json,tsconfig.json}`, `packages/protocol/src/{index,states,definition,ports}.ts`
- Test: `packages/protocol/test/definition.test.ts`
- Docs: `doc/interface-spec.md`(업무 정의 형식), `doc/user-manual.md`(개발 환경 설치)

**Interfaces:**
- Produces:

```ts
export type RunStatus = 'queued'|'running'|'waiting_approval'|'waiting_input'|'waiting_session'|'waiting_work'|'waiting_limit'|'needs_check'|'succeeded'|'failed'|'cancelled'
export type StepStatus = 'pending'|'running'|'waiting'|'needs_check'|'succeeded'|'failed'|'cancelled'
export type WorkStatus = 'draft'|'active'|'paused'|'archived'|'trashed'
export type MessageState = 'queued'|'sent'|'unconfirmed'|'acked'|'done'|'cancelled'
export type WorkDefinition = z.infer<typeof workDefinitionSchema>   // 5장의 예 1, 예 2를 그대로 받는다
export interface Problem { path: string; message: string }
export function parseDefinition(yamlText: string): { ok: true; value: WorkDefinition } | { ok: false; problems: Problem[] }
export function activationProblems(def: WorkDefinition): Problem[]  // 1단계에서 실행할 수 없는 기능

export interface Clock { now(): number }
export interface JobSpec { jobId: string; command: string[]; cwd: string; env: Record<string, string>; timeoutSec: number; maxOutputBytes: number }
export type JobReport =
  | { state: 'unknown' } | { state: 'running' }
  | { state: 'exited'; exitCode: number | null; timedOut: boolean; outputTail: string; logPath: string }
export interface JobRunner { start(spec: JobSpec): Promise<void>; query(jobId: string): Promise<JobReport>; kill(jobId: string): Promise<void> }  // start는 같은 jobId로 두 번 불러도 한 번만 실행
export interface OutboundMessage { messageId: string; runId: string; stepId: string; body: string }
export interface SessionTransport { send(workId: string, msg: OutboundMessage): Promise<void>; status(workId: string): 'offline' | 'connected' }
```

- [ ] **Step 1:** 루트 `package.json`에 `"packageManager": "pnpm@<설치된 버전>"`과 `"test:all": "pnpm -r typecheck && vitest run"`을 넣고, `better-sqlite3`를 설치해 `node -e "new (require('better-sqlite3'))(':memory:')"`가 이 PC의 Node 24에서 오류 없이 끝나는지 확인한다. 실패하면 멈추고 사용자에게 알린다(기본값을 바꾸는 일이다).
- [ ] **Step 2:** 실패하는 테스트를 쓴다. 5장의 예 1과 예 2 YAML을 `packages/protocol/test/fixtures/{weekly-report,login-improvement}.yaml`로 옮겨 쓴다.

```ts
const bad = (edit: (d: any) => void) => { const d = YAML.parse(weekly); edit(d); const r = parseDefinition(YAML.stringify(d)); return r.ok ? [] : r.problems.map(p => p.path) }
test('설계 문서의 두 예를 받는다', () => { for (const y of [weekly, login]) expect(parseDefinition(y).ok).toBe(true) })
test.each([
  ['단계 id 중복', d => { d.steps[1].id = 'collect' }, 'steps.1.id'],
  ['없는 선행 단계', d => { d.steps[1].needs = ['x'] }, 'steps.1.needs'],
  ['순환', d => { d.steps[0].needs = ['publish'] }, 'steps'],
  ['뒤 단계로 되돌리기', d => { d.steps[2].onFail = { retryStep: 'publish', max: 1 } }, 'steps.2.onFail.retryStep'],
  ['자료 정책 없음', d => { delete d.dataPolicy }, 'dataPolicy'],
  ['local_only에 agent', d => { d.dataPolicy = 'local_only' }, 'steps.1.kind'],
  ['등록되지 않은 대상', d => { d.steps[5].target = 'x' }, 'steps.5.target'],
  ['만들지 않는 산출물', d => { d.steps[5].artifact = 'x.docx' }, 'steps.5.artifact'],
  ['승인에서 보여 주지 않은 산출물 반영', d => { d.steps[4].show = ['verify'] }, 'steps.5.artifact'],
  ['폴더 밖 스크립트', d => { d.steps[0].run = '../x.py' }, 'steps.0.run'],
  ['폴더 밖 산출물', d => { d.steps[1].output = 'C:/x.md' }, 'steps.1.output'],
])('%s 거부', (_n, edit, path) => expect(bad(edit)).toContain(path))
test('1단계에서 못 쓰는 기능은 활성화 문제로 알린다', () => {
  expect(activationProblems(ok(weekly)).map(p => p.path)).toEqual(['triggers.0'])
  expect(activationProblems(ok(login)).map(p => p.path)).toEqual(expect.arrayContaining(['workspace.kind', 'steps.5.action']))
})
```

- [ ] **Step 3:** `pnpm vitest run packages/protocol`이 `parseDefinition` 없음으로 실패하는지 확인한다.
- [ ] **Step 4:** 구현한다. 모르는 키는 오류로 처리한다(오타를 조용히 넘기지 않기 위해). `onFail.max`의 기본값은 1이다.
- [ ] **Step 5:** `pnpm test:all`이 통과하는지 확인하고 커밋한다. `feat(protocol): validate work definitions`

### Task 2: DB, 마이그레이션, 이벤트

**Files:**
- Create: `apps/hub/{package.json,tsconfig.json}`, `apps/hub/src/db/{open,migrate,events}.ts`, `apps/hub/src/db/migrations/0001_init.sql`
- Test: `apps/hub/test/db.test.ts`
- Docs: `doc/interface-spec.md`(테이블)

**Interfaces:**
- Produces:

```ts
export type Db = import('better-sqlite3').Database
export function openDb(file: string): Db            // WAL, foreign_keys=ON, busy_timeout=5000
export function migrate(db: Db, dir?: string): string[]   // 새로 적용한 파일 이름. schema_migrations(name, sha256, applied_at)
export interface EventInput { type: string; workId?: string; runId?: string; payload?: unknown }
export function appendEvent(db: Db, e: EventInput, now: number): number   // seq
export function eventsAfter(db: Db, seq: number, limit?: number): EventRow[]
```

- 1단계에서 만드는 테이블(11장): `projects`, `works`, `work_versions`, `work_tokens`, `sessions`, `runs`, `steps`, `jobs`, `artifacts`, `approvals`, `effects`, `messages`, `leases`, `events`, `users`, `auth_sessions`
- 11장에 더하는 컬럼: `steps.feedback`(수정 요청 의견), `effects.planned_path`, `effects.updated_at`, `messages.step_id`, `messages.sent_at`. `steps`는 `(run_id, step_key, attempt)`가 고유하다. 다시 실행할 때 기존 행을 고치지 않고 `attempt`를 올린 새 행을 넣는다.
- 상태 컬럼에 `CHECK`를 걸지 않는다. 새 버전이 쓴 값을 직전 버전이 읽을 수 있어야 한다(16.4).

- [ ] **Step 1:** 실패하는 테스트를 쓴다.

```ts
test('두 번 실행해도 한 번만 적용한다', () => { expect(migrate(db)).toEqual(['0001_init.sql']); expect(migrate(db)).toEqual([]) })
test('적용한 파일이 바뀌면 거부한다', () => { /* 임시 폴더에 복사해 적용 → 내용 변경 → */ expect(() => migrate(db, dir)).toThrow(/바뀌었습니다/) })
test('마이그레이션 파일은 추가만 한다', () => { for (const sql of allSql) expect(sql).not.toMatch(/\b(DROP|RENAME)\b/i) })
test('도중에 실패한 마이그레이션은 흔적을 남기지 않는다', () => { /* 0002에 정상 문장 + 오류 문장 */ expect(tables()).not.toContain('half') })
test('이벤트는 고치거나 지울 수 없다', () => {
  appendEvent(db, { type: 'a' }, 1)
  expect(() => db.prepare("UPDATE events SET type='b'").run()).toThrow(); expect(() => db.prepare('DELETE FROM events').run()).toThrow()
})
```

- [ ] **Step 2:** 실패를 확인하고 구현한다. 이벤트 보호는 SQLite 트리거의 `RAISE(ABORT)`로 한다.
- [ ] **Step 3:** `pnpm test:all` 통과를 확인하고 커밋한다. `feat(hub): add database, append-only migrations and events`

### Task 3: lease와 상태 전이

**Files:**
- Create: `apps/hub/src/db/lease.ts`, `apps/hub/src/engine/transition.ts`, `apps/hub/test/fakes.ts`(`FakeClock`부터)
- Test: `apps/hub/test/{lease,transition}.test.ts`
- Docs: `doc/process-spec.md`(상태 전이, lease)

**Interfaces:**
- Produces:

```ts
export interface Lease { holder: string; epoch: number }
export class LeaseLostError extends Error {}
export function acquireLease(db: Db, holder: string, ttlMs: number, now: number): Lease | null   // 다른 holder의 lease가 유효하면 null
export function renewLease(db: Db, lease: Lease, ttlMs: number, now: number): void               // 잃었으면 LeaseLostError
export function writeTx<T>(ctx: Ctx, fn: () => T): T      // BEGIN IMMEDIATE 뒤 holder와 epoch를 확인
export interface Ctx { db: Db; lease: Lease; clock: Clock }

export class ForbiddenTransition extends Error {}
export function transition(ctx: Ctx, kind: 'run'|'step'|'work'|'message', id: string, to: string, why?: { reason?: string; data?: unknown }): void  // writeTx 안에서만 부른다
```

- lease의 만료는 **다른 Hub가 가져갈 수 있는 시점**일 뿐이다. 만료됐어도 가져간 Hub가 없으면(`epoch`가 같으면) 계속 쓸 수 있다. 절전에서 깨어난 Hub가 멈추지 않게 하기 위해서다.
- 전이 표: `run`과 `work`는 7장과 5장의 그림 그대로다. `run`의 `cancelled`는 끝나지 않은 모든 상태에서 갈 수 있다.
  - `step`: `pending→running,cancelled` / `running→waiting,succeeded,failed,needs_check,cancelled` / `waiting→running,succeeded,failed,needs_check,cancelled` / `needs_check→running,succeeded,failed,cancelled`
  - `message`: `queued→sent,cancelled` / `sent→acked,unconfirmed,cancelled` / `unconfirmed→sent,acked,cancelled` / `acked→done,cancelled`
  - `work`의 `trashed→draft`와 `trashed→archived`는 `trashed_from`과 같을 때만 된다.

- [ ] **Step 1:** 실패하는 테스트를 쓴다.

```ts
test('유효한 lease는 다른 Hub가 가져갈 수 없고, 만료되면 번호가 오른다', () => {
  expect(acquireLease(db, 'a', 10_000, 0)).toEqual({ holder: 'a', epoch: 1 })
  expect(acquireLease(db, 'b', 10_000, 9_999)).toBeNull()
  expect(acquireLease(db, 'b', 10_000, 10_000)).toEqual({ holder: 'b', epoch: 2 })
})
test('lease를 잃은 Hub의 쓰기를 거부하고 아무것도 남기지 않는다', () => { /* a의 ctx로 writeTx */ expect(run).toThrow(LeaseLostError); expect(eventCount()).toBe(before) })
test('만료됐지만 아무도 가져가지 않았으면 계속 쓴다', () => { clock.advance(8 * 3600_000); expect(() => writeTx(ctx, noop)).not.toThrow() })
test('전이 표에 있는 것만 허용한다', () => { /* 모든 (from, to) 조합을 돌며 위 표와 비교 */ })
test('상태와 이벤트가 함께 저장되거나 함께 취소된다', () => {
  expect(() => writeTx(ctx, () => { transition(ctx, 'run', id, 'running'); throw new Error('x') })).toThrow('x')
  expect(statusOf(id)).toBe('queued'); expect(events('run.status')).toHaveLength(0)
})
test('트랜잭션 밖의 전이를 거부한다', () => expect(() => transition(ctx, 'run', id, 'running')).toThrow())
test('초안에서 지운 업무는 보관 상태로 복원되지 않는다', () => expect(() => tx(() => transition(ctx, 'work', w, 'archived'))).toThrow(ForbiddenTransition))
test('모르는 상태의 실행은 needs_check로만 갈 수 있다', () => { setRaw(id, 'future_state'); expect(() => tx(() => transition(ctx, 'run', id, 'running'))).toThrow(); tx(() => transition(ctx, 'run', id, 'needs_check')) })
```

- [ ] **Step 2:** 실패를 확인하고 구현한다. 이벤트의 `type`은 `<kind>.status`, `payload`는 `{ id, from, to, reason, data }`다.
- [ ] **Step 3:** `pnpm test:all` 통과를 확인하고 커밋한다. `feat(hub): add lease fencing and single state transition`

### Task 4: 산출물 사본과 업무 관리

**Files:**
- Create: `apps/hub/src/artifacts/store.ts`, `apps/hub/src/works/works.ts`
- Test: `apps/hub/test/{artifacts,works}.test.ts`
- Docs: `doc/functional-spec.md`(업무 관리)

**Interfaces:**
- Consumes: `parseDefinition`, `activationProblems`, `writeTx`, `transition`
- Produces:

```ts
export class ArtifactStore { constructor(dir: string); put(src: string): { sha256: string; size: number; path: string }; verify(sha256: string): boolean }
export function resolveInside(base: string, rel: string): string   // base 밖이거나 링크로 빠져나가면 오류

export interface WorkFiles { [relPath: string]: string }           // instructions.md, scripts/**, templates/**
export class Works {
  constructor(ctx: Ctx, dirs: { works: string; versions: string })
  create(yaml: string, files: WorkFiles): { workId: string; version: number }         // draft
  update(workId: string, baseVersion: number, yaml: string, files: WorkFiles): number // VersionConflict
  revert(workId: string, version: number, baseVersion: number): number                // 새 버전으로 남긴다
  activate(workId: string): Problem[]     // 문제가 있으면 상태를 바꾸지 않는다
  setStatus(workId: string, to: 'active'|'paused'|'archived'|'trashed'): void
  restore(workId: string): void           // trashed_from으로
  purge(workId: string): void             // trashed에서만
  versionDir(workId: string, version: number): string
}
```

- 버전마다 `data/versions/<workId>/<version>/`에 전체 사본을 만들고 고치지 않는다. 실행은 이 폴더의 스크립트를 쓴다. 세션이 쓸 수 있는 작업 공간에 스크립트를 두면 Claude가 등록된 스크립트를 바꿀 수 있기 때문이다.
- 저장 순서: 버전 폴더 → DB → `works/<workId>/`에 쓰고 git 커밋. git 커밋이 실패해도 저장은 유효하며 `works.git_failed` 이벤트를 남기고 다음 저장 때 다시 커밋한다.
- `update`는 업무 ID를 바꿀 수 없다. `archived`와 `trashed`에서는 거부한다. 단계, 스크립트, 대상, 승인 규칙이 바뀌면 `automation_level`을 `L2`로 되돌린다.

- [ ] **Step 1:** 실패하는 테스트를 쓴다.

```ts
test('같은 내용은 한 번만 보관하고 한글과 공백 경로를 받는다', () => { const a = store.put(join(dir, '주간 보고서 1.md')); const b = store.put(join(dir, '복사본.md')); expect(b.path).toBe(a.path) })
test('보관한 뒤 원본이 바뀌어도 사본은 그대로다', () => { const a = store.put(f); writeFileSync(f, 'x'); expect(store.verify(a.sha256)).toBe(true) })
test.each(['../a', 'C:/a', '\\\\srv\\a', 'a/../../b', 'CON', 'a.txt:s'])('폴더 밖이나 특수 경로 %s 거부', p => expect(() => resolveInside(dir, p)).toThrow())
test('junction으로 빠져나가는 경로 거부', () => { symlinkSync(outside, join(dir, 'j'), 'junction'); expect(() => resolveInside(dir, 'j/x')).toThrow() })
test('나중에 저장한 쪽에 충돌을 알린다', () => { works.update(id, 1, y2, f); expect(() => works.update(id, 1, y3, f)).toThrow(VersionConflict); expect(current(id)).toBe(2) })
test('지원하지 않는 기능이 있으면 초안에 머문다', () => { expect(works.activate(id)).not.toEqual([]); expect(status(id)).toBe('draft') })
test('휴지통에서 복원한 초안은 검증 없이 활성화되지 않는다', () => { trash(id); works.restore(id); expect(status(id)).toBe('draft') })
test('진행 중인 실행이 있으면 보관을 거부한다', () => expect(() => works.setStatus(id, 'archived')).toThrow(/진행 중/))
test('삭제하면 업무 토큰을 바로 폐기한다', () => { works.setStatus(id, 'trashed'); expect(liveTokens(id)).toBe(0) })
test('영구 삭제해도 외부 반영과 이벤트 기록은 남는다', () => { works.purge(id); expect(effects(id)).toBe(1); expect(eventsOf(id)).toBeGreaterThan(0) })
```

- [ ] **Step 2:** 실패를 확인하고 구현한다. 사본은 임시 이름으로 쓴 뒤 해시를 확인하고 이름을 바꾼다.
- [ ] **Step 3:** `pnpm test:all` 통과를 확인하고 커밋한다. `feat(hub): add artifact store and work management`

### Task 5: 엔진과 script, check 단계

**Files:**
- Create: `apps/hub/src/engine/{engine,graph}.ts`, `apps/hub/src/engine/steps/job.ts`
- Modify: `apps/hub/test/fakes.ts`(`FakeRunner`, `setupHub`)
- Test: `apps/hub/test/{graph,engine-jobs}.test.ts`
- Docs: `doc/process-spec.md`(실행 흐름), `doc/interface-spec.md`(스크립트 규격)

**Interfaces:**
- Consumes: `Works.versionDir`, `ArtifactStore`, `JobRunner`
- Produces:

```ts
export interface StepRow { id: string; stepKey: string; attempt: number; status: StepStatus }
export function readySteps(def: WorkDefinition, latest: StepRow[]): string[]                 // needs가 모두 succeeded인 pending
export function rewind(def: WorkDefinition, latest: StepRow[], retryStep: string): string[]  // retryStep과 그 뒤에 이어진 단계 모두

export interface EngineDeps { ctx: Ctx; works: Works; artifacts: ArtifactStore; runner: JobRunner; transport: SessionTransport; workspaceRoot: string; interpreters: Record<string, string[]>; limits: Limits }
export class Engine {
  constructor(deps: EngineDeps)
  startRun(workId: string, opts?: { request?: string }): string
  tick(): Promise<void>               // 할 일이 없을 때까지 진행. 동시에 불러도 한 번에 하나만 돈다
  cancelRun(runId: string, reason: string): Promise<void>
  resolveStep(stepId: string, outcome: 'succeeded'|'failed'): void   // needs_check 확정
}
```

- 실행 폴더는 `<workspaceRoot>/<workId>/runs/<runId>/{in,out,templates}`다. `inputs`를 `in/`에, 버전 폴더의 `templates/`를 `templates/`에 복사한다. 입력이 없거나 비어 있으면 실행을 `failed`로 끝낸다(15장).
- 명령은 `[...interpreters[확장자], <버전 폴더>/scripts/<run>]`이다. 기본값은 `.py`는 `['python', '-X', 'utf8']`, `.ps1`은 `['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File']`, `.mjs`는 `[process.execPath]`다. 작업 폴더는 실행 폴더이고 `HUB_IN`, `HUB_OUT`, `HUB_TEMPLATES`를 환경 변수로 넘긴다.
- 종료 코드 0은 성공이다. 그 외와 시간 초과는 실패이고 `onFail`을 따른다. `script`에 `output`이 있으면 `out/`에 비어 있지 않은 파일이 있어야 성공이다.
- `jobId`는 `steps.id`와 같다. 시작 전에 `jobs`와 `running` 상태를 먼저 저장하고 `runner.start`를 부른다.
- 다시 시작했을 때 `running`인 작업은 `runner.query`로 묻는다. `unknown`이고 `idempotent: true`면 다시 시작하고, 아니면 단계와 실행을 `needs_check`로 둔다. `check`는 항상 `idempotent`로 본다.
- 업무마다 실행은 1건만 진행한다. 나머지는 `queued`에 머문다.

- [ ] **Step 1:** 실패하는 테스트를 쓴다.

```ts
test('되돌리면 그 단계와 뒤의 단계만 다시 한다', () => expect(rewind(weekly, all('succeeded'), 'draft')).toEqual(['draft', 'verify', 'render', 'confirm', 'publish']))
test('스크립트가 순서대로 돌고 산출물이 보관된다', async () => { const r = h.start(scriptOnly); await h.tick(); expect(h.runner.started).toHaveLength(1); h.runner.finish(0, { 'a.txt': '가' }); await h.tick(); /* 다음 단계 시작 */ })
test('실패하면 max까지만 다시 하고 멈춘다', async () => { /* onFail {retryStep, max: 2}, 계속 실패 */ expect(attempts('verify')).toBe(3); expect(run()).toBe('failed') })
test('onFail이 없으면 바로 실패한다', ...)
test('성공했지만 산출물이 없거나 0바이트면 실패다', ...)
test('같은 업무의 두 번째 실행은 기다린다', ...)
test('Hub가 꺼진 동안 끝난 결과를 이어받고 다시 실행하지 않는다', async () => { await h.tick(); h.crash(); h.runner.finish(0, out); await h.restart().tick(); expect(h.runner.startsOf(job)).toBe(1); expect(step()).toBe('succeeded') })
test('Runner도 모르면 idempotent만 다시 실행한다', async () => { /* true → starts 2, false → needs_check */ })
test('정의를 고쳐도 진행 중인 실행은 시작할 때의 스크립트를 쓴다', ...)
test('입력 폴더가 비어 있으면 실행이 실패하고 경로를 알려 준다', ...)
test('취소하면 작업을 죽이고, 늦게 온 결과로 되살아나지 않는다', ...)
```

`...`로 줄인 테스트의 단언은 제목 그대로다. 상태(`run()`, `step()`)와 `h.runner.started`의 개수를 확인한다.

- [ ] **Step 2:** 실패를 확인하고 구현한다. `tick`은 DB만 보고 결정한다. 메모리에 둔 상태로 결정하지 않는다.
- [ ] **Step 3:** `pnpm test:all` 통과를 확인하고 커밋한다. `feat(hub): run script and check steps with recovery`

### Task 6: agent 단계와 메시지

**Files:**
- Create: `apps/hub/src/engine/steps/agent.ts`
- Modify: `apps/hub/src/engine/engine.ts`, `apps/hub/test/fakes.ts`(`FakeTransport`)
- Test: `apps/hub/test/engine-agent.test.ts`
- Docs: `doc/interface-spec.md`(지시와 보고), `doc/process-spec.md`(메시지 상태)

**Interfaces:**
- Produces (1-4의 bridge가 부른다):

```ts
export type ToolResult = { ok: true } | { ok: false; error: string }
Engine.ack(workId: string, messageId: string): ToolResult
Engine.completeStep(workId: string, a: { runId: string; stepId: string; outputs: string[]; summary: string }): ToolResult
Engine.failStep(workId: string, a: { runId: string; stepId: string; reason: string }): ToolResult
Engine.resend(messageId: string): void                 // 사용자가 고른 재전송. message_id 유지
Engine.sessionChanged(workId: string): void            // 연결되거나 끊겼을 때
```

- `stepId`는 `steps.id`다. 다시 실행하면 id가 달라지므로 지난 시도의 늦은 보고를 구분할 수 있다.
- 지시 본문에는 목표, 실행 폴더, 만들 산출물, 앞 단계 결과, 이번 실행의 `request`, 수정 요청 의견(`steps.feedback`), 해당 버전의 `instructions.md`를 넣는다.
- `maxActiveSessions`(기본 2)를 넘는 `agent` 단계는 `pending`에 머문다.
- 세션이 없으면 실행을 `waiting_session`으로 두고, 연결되면 보낸다. `ackTimeoutSec`(기본 120초) 안에 `ack`가 없으면 `unconfirmed`로 두고 다시 보내지 않는다. 늦은 `ack`는 받는다.

- [ ] **Step 1:** 실패하는 테스트를 쓴다.

```ts
test('지시를 보내고 완료 보고를 받으면 산출물을 보관한다', ...)
test('세션이 없으면 waiting_session으로 두고 연결되면 한 번만 보낸다', async () => { h.transport.offline(w); await h.tick(); expect(run()).toBe('waiting_session'); h.transport.online(w); h.engine.sessionChanged(w); await h.tick(); expect(h.transport.sent).toHaveLength(1) })
test('산출물이 없거나 비어 있으면 완료로 받지 않는다', () => { expect(complete()).toEqual({ ok: false, error: expect.stringContaining('report.md') }); expect(step()).toBe('running') })
test('완료 보고가 두 번 와도 결과가 같다', () => { expect(complete()).toEqual({ ok: true }); expect(complete()).toEqual({ ok: true }); expect(artifactsOf(step)).toHaveLength(1) })
test('다른 업무의 토큰으로 보고하면 거부한다', () => expect(h.engine.completeStep('other', a).ok).toBe(false))
test('지난 시도의 늦은 보고를 거부한다', ...)
test('절전으로 시각이 건너뛰면 unconfirmed가 되고 다시 보내지 않는다', async () => { h.clock.advance(8 * 3600_000); await h.tick(); expect(message()).toBe('unconfirmed'); expect(h.transport.sent).toHaveLength(1) })
test('보내기 직전에 꺼지면 다시 시작한 뒤 보내고, 보낸 뒤 꺼지면 다시 보내지 않는다', ...)
test('동시에 Claude를 쓰는 업무는 2개까지다', ...)
```

- [ ] **Step 2:** 실패를 확인하고 구현한다. `queued`를 저장 → `sent`로 바꿔 저장 → `transport.send` 순서로 한다. 보냈는지 모르는 메시지가 두 번 가는 것보다 `unconfirmed`로 남는 것이 낫다.
- [ ] **Step 3:** `pnpm test:all` 통과를 확인하고 커밋한다. `feat(hub): dispatch agent steps with tracked messages`

### Task 7: 승인

**Files:**
- Create: `apps/hub/src/approvals/approvals.ts`, `apps/hub/src/engine/steps/approval.ts`
- Test: `apps/hub/test/approvals.test.ts`
- Docs: `doc/functional-spec.md`(승인), `doc/process-spec.md`(판정별 흐름)

**Interfaces:**
- Produces:

```ts
export type Verdict = 'approve' | 'changes' | 'reject'
export interface Decision { verdict: Verdict; reason?: string; artifactHash: string; by: string; via: 'web' }
export function artifactHash(shown: { name: string; sha256: string }[]): string   // 이름순으로 정렬한 JSON의 sha256
Engine.decide(approvalId: string, d: Decision): { applied: boolean; state: 'approved'|'changes_requested'|'rejected'|'invalidated' }
```

- `artifactHash`가 저장된 값과 다르거나 사본의 해시가 맞지 않으면 승인을 적용하지 않고 `invalidated`로 바꾼 뒤 같은 단계의 승인을 새로 만든다.
- `changes`와 `reject`에는 `reason`이 있어야 한다. `onReject`가 없는 단계의 `changes`는 거부한다.
- 이미 판정된 승인에 다시 판정하면 `applied: false`와 기존 상태를 돌려준다.

- [ ] **Step 1:** 실패하는 테스트를 쓴다.

```ts
test('승인하면 다음 단계로 간다', ...)
test('반려하면 사유를 남기고 실행이 cancelled로 끝난다', ...)
test('수정 요청은 onReject 단계로 되돌리고 의견을 지시에 넣는다', () => { decide('changes', '표를 추가'); expect(lastMessage().body).toContain('표를 추가'); expect(attempts('plan')).toBe(2) })
test('onReject가 없으면 수정 요청을 거부한다', ...)
test('화면에 보인 것과 다른 해시로는 승인되지 않는다', () => { expect(h.engine.decide(id, { ...ok, artifactHash: 'x' }).applied).toBe(false); expect(published()).toHaveLength(0) })
test('보관한 사본이 손상되면 승인이 무효가 된다', ...)
test('두 번 눌러도 한 번만 적용된다', () => { expect(approve().applied).toBe(true); expect(reject()).toEqual({ applied: false, state: 'approved' }) })
test('되돌린 뒤에는 이전 승인을 쓸 수 없다', ...)
```

- [ ] **Step 2:** 실패를 확인하고 구현한다.
- [ ] **Step 3:** `pnpm test:all` 통과를 확인하고 커밋한다. `feat(hub): bind approvals to shown artifacts`

### Task 8: `file.publish`

**Files:**
- Create: `apps/hub/src/effects/publish.ts`, `apps/hub/src/engine/steps/action.ts`
- Test: `apps/hub/test/publish.test.ts`
- Docs: `doc/functional-spec.md`(외부 반영)

**Interfaces:**
- Produces:

```ts
export function effectKey(p: { runId: string; stepKey: string; target: string; sha256: string }): string
export function nextVersionName(existing: string[], name: string): string   // 폴더 목록은 쓰기 트랜잭션 밖에서 읽는다. report.docx → report (2).docx → report (3).docx
export async function publishFile(ctx: Ctx, p: { runId: string; stepId: string; stepKey: string; target: string; dir: string; name: string; sha256: string; source: string }): Promise<{ state: 'done'; path: string } | { state: 'failed' | 'needs_check'; reason: string }>
```

- 순서: `planned_path`를 `effects`에 저장 → `COPYFILE_EXCL`로 복사 → 해시 확인 → `done` 저장. `fs.rename`은 Windows에서 기존 파일을 덮어쓰므로 쓰지 않는다.
- 같은 키가 `done`이면 아무것도 하지 않고 저장된 경로를 돌려준다. `done`이 아니면 `planned_path`를 본다. 파일이 없으면 다시 복사하고, 해시가 같으면 `done`으로 확정하고, 다르면 `needs_check`로 둔다.
- 복사 중 다른 프로그램이 같은 이름을 먼저 만들면(`EEXIST`) 다음 이름으로 `planned_path`를 다시 저장하고 이어 간다.
- 승인된 `artifact_hash`에 들어 있지 않은 산출물은 반영하지 않는다.

- [ ] **Step 1:** 실패하는 테스트를 쓴다.

```ts
test('같은 이름이 있으면 덮어쓰지 않고 새 버전으로 저장한다', ...)
test('한글과 공백이 있는 폴더에 저장한다', ...)
test('폴더가 없으면 만들지 않고 실패하며 경로를 알려 준다', () => { expect(r).toEqual({ state: 'failed', reason: expect.stringContaining(missing) }); expect(existsSync(missing)).toBe(false) })
test('같은 키는 두 번 저장하지 않는다', async () => { const a = await publish(); const b = await publish(); expect(b).toEqual(a); expect(readdirSync(dir)).toHaveLength(1) })
test('복사한 뒤 기록하기 전에 꺼져도 파일은 하나다', ...)
test('일부만 써진 파일이 있으면 needs_check로 두고 건드리지 않는다', () => { writeFileSync(planned, '일부'); expect(r.state).toBe('needs_check'); expect(readFileSync(planned, 'utf8')).toBe('일부') })
test('승인 뒤 작업 공간의 파일을 바꿔도 승인한 사본이 저장된다', ...)
```

- [ ] **Step 2:** 실패를 확인하고 구현한다.
- [ ] **Step 3:** `pnpm test:all` 통과를 확인하고 커밋한다. `feat(hub): publish approved files exactly once`

### Task 9: 끝까지 실행과 강제 종료 시험

**Files:**
- Test: `apps/hub/test/e2e-crash.test.ts`
- Docs: `doc/interface-diagram.md`(모듈 연결), 나머지 네 문서의 누락 확인

**Interfaces:**
- Consumes: 앞의 모든 것. `h.crashAfterWrite(n)`은 n번째 `writeTx`가 커밋된 직후 엔진을 버리고 같은 DB와 `FakeRunner`로 다시 시작한다.

- [ ] **Step 1:** 테스트를 쓴다.

```ts
test('주간 보고서가 끝까지 간다', async () => { await h.driveToEnd(); expect(run()).toBe('succeeded'); expect(readdirSync(reports)).toEqual(['report.docx']) })
test('어느 쓰기 직후에 꺼져도 끝까지 가고 파일은 하나다', async () => {
  const writes = await countWrites()
  for (let n = 1; n <= writes; n++) { const h = setup(); h.crashAfterWrite(n); await h.driveToEnd(); expect(h.run(), `n=${n}`).toBe('succeeded'); expect(readdirSync(h.reports), `n=${n}`).toHaveLength(1) }
}, 60_000)
```

`driveToEnd`는 사용자 역할도 한다. `unconfirmed` 메시지는 `resend`하고, 대기 중인 승인은 승인한다. `needs_check`가 나오면 테스트를 실패시킨다. 이 업무의 스크립트는 모두 `idempotent`이므로 나오면 안 된다.

- [ ] **Step 2:** 실행해 나온 문제를 해당 모듈에서 고친다. 테스트 조건을 느슨하게 바꾸지 않는다.
- [ ] **Step 3:** `pnpm test:all`을 3번 실행해 모두 통과하는지 확인하고 커밋한다. `test(hub): survive a crash after every write`
