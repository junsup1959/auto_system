# 1-3 Hub 서버 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 엔진을 실제 Hub 프로세스로 띄우고, 로그인한 사용자만 HTTP API로 업무를 다루며 WebSocket으로 빠짐없이 이벤트를 받게 한다.

**Architecture:** `apps/hub/src/main.ts`가 설정을 읽고 DB, lease, 엔진, Fastify 서버를 한 프로세스에 묶는다. API는 `Works`와 `Engine`을 부르는 얇은 층이고 상태는 바꾸지 않는다. WebSocket은 접속마다 마지막 `seq`를 기억해 `events` 테이블을 읽어 보내므로, 처음 재전송과 실시간 전송이 같은 코드다.

**Tech Stack:** Fastify 5.12.10, `ws` 8.23.4(둘 다 MIT, 버전 고정), zod, `yaml`, Node 24 기본 모듈의 `crypto.argon2`. TOTP와 쿠키 해석은 직접 만들고 패키지를 더하지 않는다.

**Spec:** [ARCHITECTURE.md](../../ARCHITECTURE.md) 5, 7, 11, 12, 13.1, 14, 15, 16장. 넘겨받은 일은 [phase1-roadmap.md](phase1-roadmap.md)

## Global Constraints

- [1-1 계획](2026-12-25-phase1-1-engine.md)의 Global Constraints를 그대로 따른다. 상태는 `transition()`에서만 바꾸고 모든 쓰기는 `writeTx()`를 거친다. 시험에서 Claude를 부르지 않는다.
- Hub는 `127.0.0.1`에만 연다. 로그인하지 않은 요청에는 로그인에 필요한 것 외에 아무 정보도 주지 않는다.
- 비밀번호, TOTP 비밀값과 코드, 세션 비밀값, 쿠키, 요청 본문은 로그, 이벤트, 오류 응답에 남기지 않는다.
- 서버의 내부 오류는 "내부 오류"와 요청 번호만 응답하고 자세한 내용은 로그에만 남긴다. 사용자가 고칠 수 있는 거절은 이유를 그대로 보여 준다.
- `0001_init.sql`은 아직 배포 전이라 직접 고친다. 1-6 배포 뒤에는 고칠 수 없다.
- 시험은 포트 0(빈 포트)과 임시 폴더를 쓴다. `phase0/`와 포트 47800은 건드리지 않는다. 자기가 띄운 프로세스만 PID로 끝낸다.
- 시험은 고정된 시간을 기다리지 않고 조건을 되풀이해 확인한다. `pnpm test:all`은 1분을 넘기지 않는다(시작할 때 약 26~41초).
- 문서는 1-3 전체를 작업 1건으로 보고 문서마다 한 번만 보관한다. 설정마다 내용, 이유, 공식 문서 주소와 요약을 적는다(CLAUDE.md).

## 미리 확인한 것 (2026-12-26)

| 확인한 것 | 결과 | 설계에 준 영향 |
|---|---|---|
| 이 PC의 Node 24.15.0에서 `crypto.argon2('argon2id')` 실행 | 동작한다. 64 MiB, 3회, 병렬 4에 115 ms. [공식 문서](https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptoargon2algorithm-parameters-callback): 24.7.0에 추가, `memory`는 KiB 단위 | 네이티브 패키지를 더하지 않는다. `engines`를 `>=24.7`로 올린다 |
| [OWASP 권장값](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#argon2id) | 최소 19 MiB, 2회, 병렬 1 | 위 값은 최소보다 강하다 |
| [Caddy의 기본 헤더](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#defaults) | `Host`는 그대로 넘기고, 클라이언트가 보낸 `X-Forwarded-*`는 무시하고 새로 쓴다 | Hub는 `127.0.0.1`에서 온 `X-Forwarded-For`만 믿는다 |
| [쿠키 규칙](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie#cookie_prefixes) | `__Host-` 이름은 `Secure`, `Path=/`, `Domain` 없음이 필수. HTTP는 `localhost`만 예외 | HTTPS(Caddy) 없이 브라우저로 쓰는 것은 1-5에서 `localhost`로 확인한다 |
| [Fastify의 본문 해석기](https://fastify.dev/docs/latest/Reference/ContentTypeParser/) | 기본으로 `application/json`과 `text/plain`을 받는다 | `text/plain`은 뺀다. 다른 사이트의 단순 양식 요청을 받지 않기 위해서다 |

## 정한 것 (자체 결정)

| 정한 것 | 이유 | 틀렸을 때 |
|---|---|---|
| 첫 사용자는 PC에서 명령으로 만든다. Hub가 꺼져 있을 때만 된다 | 웹에 가입 화면을 두면 먼저 접속한 사람이 주인이 된다. 비밀번호 분실도 같은 명령으로 해결한다 | 명령 1개 변경 |
| 비밀번호는 12자 이상. TOTP는 30초, 6자리, SHA-1, 앞뒤 1칸 허용. 한 번 쓴 코드는 다시 받지 않는다 | 인증 앱의 공통 규격이다. 재사용을 막아 훔쳐본 코드를 못 쓰게 한다 | 작음 |
| TOTP 비밀값은 DB에 원문으로 둔다 | 검증하려면 원문이 필요하다. DB를 읽을 수 있으면 세션도 만들 수 있어 숨기는 이득이 작다 | DB 백업에도 들어간다. 자격 증명 관리자로 옮기는 작업 추가 |
| 로그인은 14일 동안 유지하고 자동으로 늘리지 않는다 | 휴대폰에서 매번 코드를 넣지 않게 하면서 기한을 둔다 | 숫자 1개 변경 |
| 15분에 IP마다 5번, 계정마다 20번 실패하면 막는다. 이미 로그인한 기기는 영향받지 않는다. 횟수는 메모리에 둔다 | 설계 14장. 비밀번호 확인은 한 번에 하나만 해서 메모리를 쓰는 공격도 막는다 | 여러 IP로 공격하면 새 로그인이 잠시 막힌다. PC에서 Hub를 다시 켜면 풀린다 |
| 실행 시작에만 `Idempotency-Key`를 필수로 받고 `runs`에 저장한다 | 다른 요청은 다시 보내도 충돌이나 "이미 처리됨"이 되어 두 번 적용되지 않는다 | 요청 기록 테이블 추가 |
| 등록되지 않은 프로젝트의 업무는 API가 거부한다 | 오타로 프로젝트가 늘지 않게 한다 | 검사 1곳 삭제 |
| `/activate`를 API에 더한다 | 설계의 표에 "검증 후 등록"(draft → active)이 빠져 있다 | 이름 변경 |
| 입력 복사는 뒤에서 하고, 그동안 다른 업무를 진행한다 | 큰 폴더를 읽는 업무 하나가 전체를 막지 않게 한다 | 엔진의 `tick` 변경을 되돌림 |
| 휴지통에서 30일이 지난 업무는 1시간마다 확인해 지운다. 막힌 것은 다음 확인 때 다시 한다 | 설계 5장의 기본값. 별도 예약 기능 없이 된다 | 최대 1시간 늦다 |

**이번에 하지 않는 것**

| 설계 12장의 항목 | 넘기는 곳 | 이유 |
|---|---|---|
| `/session`, `/hooks`, 업무에 지시 보내기(`/works/:id/messages`) | 1-4 | bridge가 있어야 한다. 그때까지 모든 세션은 "연결 안 됨"이고 `agent` 단계는 기다린다 |
| 정적 파일, 정의의 모의 실행 | 1-5 | 화면과 함께 만든다. 이번 `validate`는 정의 검사까지만 한다 |
| 이름만 바꾸는 `PATCH`, 일정 | 1-5, 3단계 | 이름은 `work.yaml`에 있어 정의 수정으로 바꾼다. 이번 `PATCH`는 우선순위만 받는다 |
| `/steps/:id/retry` | 1-5에서 필요한지 결정 | 실패한 실행은 끝난 상태라 다시 열 수 없다(7장). 새 실행으로 대신한다 |
| `standby`, 정상 종료 IPC, 로그 파일 관리 | 1-6 | Supervisor와 함께 만든다 |

## Review Focus

1. 이벤트가 1,000건 넘게 밀린 화면이 다시 연결할 때: 빠짐이나 중복 없이 순서대로 받는다. (작업 6)
2. 받는 속도가 느린 휴대폰이 접속해 있을 때: Hub의 메모리가 계속 늘지 않고 다른 접속이 느려지지 않는다. (작업 6)
3. 로그아웃하거나 로그인 기한이 지났는데 WebSocket이 열려 있을 때: 연결이 끊긴다. (작업 6)
4. 응답을 못 받은 "실행" 버튼을 다시 눌렀을 때: 실행은 하나다. (작업 1, 5)
5. Runner가 꺼진 채 Hub만 떴을 때: Hub는 동작하고, 준비 상태에서 Runner 문제를 알린다. (작업 7)

## 파일 구조

```
apps/hub/src/
  errors.ts              NotFound, Refused: 사용자에게 이유를 보여 줄 오류
  auth/password.ts       Argon2id 해시와 확인
  auth/totp.ts           코드 계산과 확인, otpauth 주소
  auth/auth.ts           사용자, 로그인, 로그아웃, 세션, 시도 제한
  auth/create-user.ts    명령: node apps/hub/src/auth/create-user.ts <운영 폴더> [--reset]
  api/server.ts          Fastify 구성: Host/Origin, 로그인 확인, 오류 응답
  api/works.ts           프로젝트와 업무 경로
  api/runs.ts            실행, 단계, 승인, 산출물, snapshot 경로
  api/events.ts          /ws
  config.ts              settings.yaml 읽기, 운영 폴더의 경로
  loop.ts                lease 갱신, tick, 정리 작업
  hub.ts                 위를 하나로 묶는 startHub()
  main.ts                시작점: node apps/hub/src/main.ts <운영 폴더>
config/settings.yaml     기본값과 예시
```

---

### Task 1: 스키마, 오류 구분, 실행 요청 id

**Files:** Create `apps/hub/src/errors.ts`. Modify `0001_init.sql`, `apps/hub/src/{index.ts,db/lease.ts,engine/engine.ts,engine/steps/agent.ts,engine/transition.ts,approvals/approvals.ts,works/works.ts}`. Test `apps/hub/test/{db,errors,engine-jobs}.test.ts`

**Interfaces — Produces:**

```ts
export class NotFound extends Error {}   // 업무, 실행, 단계, 승인, 메시지, 버전이 없다
export class Refused extends Error {}    // 지금 상태에서는 할 수 없다. message를 그대로 보여 준다
// ForbiddenTransition은 Refused를 상속한다. InvalidDefinition과 VersionConflict는 그대로 둔다
Engine.startRun(workId: string, opts: { request?: string; requestId: string }): string
interface Ctx { db: Db; lease: Lease; clock: Clock; onCommit?: () => void } // writeTx가 커밋한 뒤 부른다
```

`0001_init.sql`에 더하는 것: `users.totp_secret TEXT NOT NULL`, `users.totp_last_step INTEGER NOT NULL DEFAULT 0`, `runs.request_id TEXT UNIQUE`, `works.files_removed_at INTEGER`(영구 삭제한 파일을 모두 지운 시각), 인덱스 `runs_by_work (work_id, created_at)`.

- [ ] **1. 실패하는 시험을 쓴다.** 같은 `requestId`로 `startRun`을 두 번 부르면 같은 실행 id가 돌아오고 실행과 `runs.created` 이벤트는 하나다. 두 번째 때 업무가 일시정지돼 있어도 같은 id를 준다. 같은 `requestId`를 다른 업무나 다른 `request`에 쓰면 `Refused`다. 없는 업무는 `NotFound`, 활성이 아닌 업무는 `Refused`다. 끝난 실행의 취소, 이미 처리된 확인, 보관할 수 없는 업무는 `Refused`다. `onCommit`은 커밋한 뒤에만 불리고 되돌린 트랜잭션에서는 불리지 않는다. `onCommit`이 던져도 커밋한 쓰기의 결과는 그대로 돌아온다.
- [ ] **2.** `pnpm vitest run apps/hub/test/errors.test.ts apps/hub/test/db.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** 지금의 `throw new Error` 중 사용자의 요청을 거절하는 것만 바꾼다. 내부 모순(진행할 단계를 찾을 수 없음 등)은 `Error`로 남긴다. `agent.ts`에 이미 있는 내부용 `Refused`는 새 것으로 합친다. 영구 삭제하면 `request_id`는 남기고 `request`만 지운다.
- [ ] **4.** `pnpm test:all`이 통과한다.
- [ ] **5.** `doc/process-spec.md`의 실행 시작을 고치고 커밋한다: `feat(hub): tell refusals from faults and start a run once per request`

### Task 2: 엔진과 저장이 서로를 막지 않게

**Files:** Modify `apps/hub/src/{engine/engine.ts,works/works.ts,works/git.ts}`, `apps/hub/test/hub-process.ts`. Test `apps/hub/test/{engine-parallel,works,works-git}.test.ts`

**Interfaces — Produces:**

```ts
commitAll(dir: string, message: string, exclude: string[]): Promise<void>
Works.create, update, revert                                // 지금처럼 동기. DB와 버전 폴더까지 저장하고 돌아온다
Works.settled(): Promise<void>                              // 뒤에서 하던 works/ 복사와 커밋이 끝날 때까지
Works.purge(workId: string): Promise<{ remaining: { path: string; reason: string }[] }>
Works.purgeExpired(): Promise<void>                         // 30일이 지난 것과 파일이 남은 것
```

- [ ] **1. 실패하는 시험을 쓴다.**
  - 한 업무의 입력 복사가 끝나지 않는 동안 다른 업무의 스크립트가 시작되고 끝난다. 복사 중에 부른 `tick()`은 새 일을 바로 처리한다. 같은 실행의 복사가 두 번 시작되지 않는다. 복사 중에 취소하면 실행은 `cancelled`이고 임시 폴더가 남지 않는다.
  - `tick()`이 돌려준 promise는 지금처럼 시작한 복사까지 끝난 뒤 끝난다. 한 복사의 오류는 다른 실행을 막지 않는다. 복사하는 동안 lease를 잃으면 `LeaseLostError`로 끝난다.
  - 커밋이 끝나지 않아도 `update`가 돌아온다. 커밋은 한 번에 하나만 돌고, 기다리는 동안 저장이 여러 번이면 마지막 내용이 커밋된다. 실패하면 지금처럼 `works.git_failed`가 남는다.
  - 영구 삭제: 스크립트가 돌 수 있으면 `Refused`이고 아무것도 지우지 않는다. 일부만 지우면 `remaining`에 경로와 이유가 있고, `purgeExpired`가 마저 지운 뒤 `files_removed_at`을 채운다. 같은 경로와 같은 이유의 `works.purge_failed`는 한 번만 남긴다.
  - 29일 된 휴지통 업무는 남고 30일 된 것은 지워진다. 하나가 실패해도 다음 업무를 지운다.
- [ ] **2.** `pnpm vitest run apps/hub/test/engine-parallel.test.ts apps/hub/test/works.test.ts`에서 새 시험이 실패하는지 본다.
- [ ] **3. 구현한다.** 엔진은 실행 id별 복사 promise를 `Map`에 둔다. `pass()`는 복사를 시작만 하고, `loop()`는 할 일이 없을 때 복사 하나가 끝나거나 새 `tick()`이 올 때까지 기다린다. Git은 `execFile`로 바꾸고 `Works` 안의 promise 하나로 줄을 세운다. 영구 삭제의 파일 삭제는 `fs/promises`를 쓴다.
- [ ] **4.** `pnpm test:all`이 통과한다. 강제 종료 시험이 그대로 통과해야 하며, 쓰기 횟수가 바뀌면 이유를 보고서에 적는다.
- [ ] **5.** `doc/process-spec.md`를 고치고 커밋한다: `fix(hub): keep one slow work from holding up the others`

알려진 한계: 산출물을 보관하고 해시를 확인하는 일은 트랜잭션 안에서 해야 하므로 여전히 이벤트 루프를 막는다. 1 GB 파일에 몇 초가 걸릴 수 있다. lease는 늦게라도 갱신된다.

### Task 3: 비밀번호, TOTP, 로그인

**Files:** Create `apps/hub/src/auth/{password,totp,auth,create-user}.ts`. Modify `package.json`(`engines`). Test `apps/hub/test/{auth,create-user}.test.ts`

**Interfaces — Produces:**

```ts
hashPassword(password: string): Promise<string>      // $argon2id$v=19$m=65536,t=3,p=4$<salt>$<hash>
verifyPassword(password: string, hash: string): Promise<boolean>
totpCode(secret: Buffer, step: number): string
class Auth {
  constructor(ctx: Ctx)
  createUser(name: string, password: string): Promise<{ otpauthUrl: string; secret: string }>
  resetUser(name: string, password: string): Promise<{ otpauthUrl: string; secret: string }> // 모든 로그인을 끊는다
  login(a: { name: string; password: string; code: string; ip: string }): Promise<
    { ok: true; cookie: string; expiresAt: number } | { ok: false; reason: 'invalid' | 'limited'; retryAfterSec?: number }>
  check(cookie: string | undefined): { userId: string; name: string; sessionId: string; expiresAt: number } | undefined
  logout(sessionId: string): void
}
```

- [ ] **1. 실패하는 시험을 쓴다.**
  - TOTP는 [RFC 6238 부록 B](https://www.rfc-editor.org/rfc/rfc6238.txt)의 SHA-1 예시(마지막 6자리)와 같다. 앞뒤 1칸은 받고 2칸은 거부한다. 쓴 코드와 그보다 앞 칸의 코드는 거부한다.
  - 이름이 없음, 비밀번호가 틀림, 코드가 틀림은 응답이 모두 `invalid`로 같고 셋 다 Argon2 계산을 한 번 한다.
  - 같은 IP의 6번째 시도와 같은 계정의 21번째 시도는 계산 없이 `limited`다. 15분이 지나면 풀린다. 성공하면 그 IP의 횟수는 지워진다. 동시에 100개를 보내도 계산은 한 번에 하나이고 제한을 넘겨 계산하지 않는다.
  - 비밀번호는 맞고 코드만 틀린 시도도 실패로 센다. 실패마다 `auth.login_failed` 이벤트가 남지만 막힌 시도는 15분에 한 번만 남긴다. 이벤트에는 IP와 이름(100자까지)만 있다.
  - 쿠키의 원문은 DB에 없다. 14일이 지나거나 로그아웃하거나 비밀번호를 다시 정하면 `check`가 `undefined`다.
  - 명령: Hub가 lease를 가지고 있으면 이유를 알리고 0이 아닌 코드로 끝난다. 이미 있는 이름은 `--reset` 없이 바꾸지 않는다. 12자보다 짧은 비밀번호는 거부한다. 비밀번호는 명령 인자로 받지 않는다.
- [ ] **2.** `pnpm vitest run apps/hub/test/auth.test.ts apps/hub/test/create-user.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** 세션 비밀값은 32바이트 무작위이고 DB에는 sha256만 둔다. 비교는 `timingSafeEqual`로 한다. 명령은 터미널에서 비밀번호를 화면에 보이지 않게 두 번 받고, 인증 앱에 넣을 값을 보여 준 뒤 코드 하나를 확인해야 저장한다. 끝나면 lease를 바로 만료시켜 Hub가 기다리지 않게 한다.
- [ ] **4.** 시험과 타입 검사가 통과한다.
- [ ] **5.** `doc/functional-spec.md`에 로그인을, `doc/user-manual.md`에 사용자 만들기와 비밀번호 분실을 적고 커밋한다: `feat(hub): sign in with a password and a one-time code`

### Task 4: 서버의 바깥 경계

**Files:** Create `apps/hub/src/{config.ts,api/server.ts}`, `config/settings.yaml`. Modify `apps/hub/package.json`. Test `apps/hub/test/{config,api-boundary}.test.ts`

**Interfaces — Produces:**

```ts
interface Settings { hub: { port: number }; web: { origins: string[] }; limits: Limits }
loadSettings(root: string): Settings                 // <root>/config/settings.yaml. 모르는 키와 틀린 값은 오류
hubPaths(root: string): { db: string; artifacts: string; versions: string; works: string; workspaces: string; dataDir: string; jobs: string }
interface ServerDeps { ctx: Ctx; auth: Auth; works: Works; engine: Engine; artifacts: ArtifactStore; settings: Settings; kick(): void; ready(): Promise<Ready> }
buildServer(deps: ServerDeps): FastifyInstance       // 열지는 않는다
```

기본값: `hub.port: 47801`, `web.origins: ['http://localhost:47801']`. `dataDir`은 `<root>/data`이고 `jobs`는 거기서 `@hub/protocol`의 함수로 만든다. 두 값을 따로 설정할 수 없게 한다.

| 경로 | Host | Origin | 로그인 |
|---|---|---|---|
| `POST /api/auth/login` | 웹 주소 | 필수 | 없음 |
| 그 밖의 `/api/*`, `/ws` | 웹 주소 | 바꾸는 요청과 `/ws`는 필수. 읽기는 있으면 확인 | 필수 |
| `/internal/*` | `127.0.0.1:<Hub 포트>`만 | 있으면 거부 | 없음 |
| 나머지 | | | 404 |

- [ ] **1. 실패하는 시험을 쓴다.** 위 표의 각 칸을 맞는 값과 틀린 값으로 확인한다. `Origin: null`, 포트만 다른 Host, `Host`가 두 개인 요청, 웹 주소로 온 `/internal/health`는 거부된다. 로그인하지 않으면 있는 경로와 없는 `/api/` 경로의 응답이 같다(401). `text/plain`과 양식 본문은 415, 1 MiB를 넘는 본문은 413, 깨진 JSON은 400이다. 쿠키는 `__Host-hub=…; HttpOnly; Secure; SameSite=Strict; Path=/`이고 만료가 있다. 막힌 로그인은 429와 `Retry-After`다. `X-Forwarded-For`는 `127.0.0.1`에서 온 것만 IP로 쓴다. 내부 오류의 응답과 로그에 비밀번호, 쿠키, 코드가 없다. 모든 응답에 `X-Content-Type-Options: nosniff`와 `Cache-Control: no-store`가 있다.
- [ ] **2.** `pnpm vitest run apps/hub/test/config.test.ts apps/hub/test/api-boundary.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** 로그인 확인은 경로마다 붙이지 않고 `onRequest` 한 곳에서 하며, 예외 목록에 없는 경로는 모두 막힌다. 오류 응답은 `{ error: string, problems?: Problem[] }`이다. `InvalidDefinition`과 요청 형식 오류는 400, `NotFound`는 404, `Refused`와 `VersionConflict`는 409, 나머지는 500이다. lease를 잃었으면 503이다.
- [ ] **4.** 시험과 타입 검사가 통과한다. 시험은 `app.inject()`를 쓰고 포트를 열지 않는다.
- [ ] **5.** `doc/interface-spec.md`에 HTTP 공통 규칙과 설정 근거를 적고 커밋한다: `feat(hub): guard the http boundary`

### Task 5: API

**Files:** Create `apps/hub/src/api/{works,runs}.ts`. Modify `apps/hub/src/{works/works.ts,api/server.ts}`. Test `apps/hub/test/{api-works,api-runs}.test.ts`

**Interfaces — Consumes** 작업 1의 오류, 작업 2의 `purge`, 작업 4의 `ServerDeps`. **Produces:** `Works.validate(yaml, files): { problems: Problem[]; activation: Problem[] }`(저장하지 않는다), `Works.read(workId, version)`, `Works.setPriority(workId, priority)`, 요청과 응답의 zod 스키마 `packages/protocol/src/api.ts`(1-5의 웹이 함께 쓴다)

| 요청 | 하는 일 |
|---|---|
| `GET /api/me`, `POST /api/auth/logout` | 로그인 상태, 로그아웃 |
| `GET /api/snapshot` | 프로젝트, 업무(휴지통 포함, 영구 삭제 제외), 끝나지 않은 실행과 업무별 마지막 실행, 대기 중인 승인, 마지막 `seq`. 한 트랜잭션에서 읽는다 |
| `GET, POST /api/projects` | `id`, `name` |
| `GET, POST /api/works`, `GET /api/works/:id` | 목록, 생성, 정의와 파일 |
| `PUT /api/works/:id/definition` | `{ baseVersion, yaml, files }` |
| `POST /api/works/:id/validate` | 저장하지 않고 검사. 아직 없는 업무 id도 받는다 |
| `PATCH /api/works/:id` | `{ priority }` |
| `POST /api/works/:id/duplicate` | `{ id, name }`. 새 초안 |
| `POST /api/works/:id/{activate,pause,resume,archive,restore}` | `restore`는 보관이면 활성으로, 휴지통이면 삭제 전 상태로 |
| `GET /api/works/:id/delete-impact` | 진행 중인 실행 수, 남을 저장 기록 수, `work_done`으로 이 업무를 기다리는 업무 |
| `DELETE /api/works/:id` | 휴지통. `?permanent=true`면 영구 삭제하고 `remaining`을 돌려준다 |
| `GET /api/works/:id/versions`, `GET …/versions/:v`, `POST …/versions/:v/revert` | 목록, 내용, 되돌리기 |
| `POST /api/works/:id/runs` | `{ request? }`와 `Idempotency-Key`(1~100자) 필수 |
| `GET /api/runs/:id`, `POST /api/runs/:id/{cancel,resume}` | 단계, 작업, 산출물, 승인, 메시지 상태, 이벤트 |
| `POST /api/steps/:id/resolve` | `{ outcome }`. Runner가 답한 거절 이유를 그대로 보여 준다 |
| `GET /api/artifacts/:id` | 파일 내려받기 |
| `POST /api/approvals/:id/decision` | `{ verdict, reason?, artifactHash }`. `by`는 로그인한 사용자, `via`는 `web`으로 서버가 정한다 |
| `POST /api/messages/:id/resend` | 미확인 지시 다시 보내기 |

- [ ] **1. 실패하는 시험을 쓴다.** 요청마다 정상 하나와 거절 하나를 확인한다. 그 밖에:
  - 두 화면이 같은 `baseVersion`으로 저장하면 나중 것은 409이고 저장되지 않는다.
  - 휴지통에서 복원한 초안은 `draft`이고, 정의가 틀리면 `activate`가 문제 목록과 함께 400이다.
  - 연결된 업무가 있으면 삭제가 409다. 휴지통에 없는 업무의 영구 삭제도 409다.
  - 같은 `Idempotency-Key`로 두 번 보내면 실행은 하나이고 응답이 같다. 키가 없으면 400이다.
  - 같은 승인을 두 번 누르면 두 번째는 `applied: false`다. 본문에 `by`나 `via`를 넣으면 400이다.
  - 상태를 바꾸는 요청 뒤에 `kick`이 불리고, 거절한 요청 뒤에는 불리지 않는다.
  - 산출물은 `attachment`와 `Content-Security-Policy: sandbox`로 나가고 한글 파일 이름이 맞다. 사본이 바뀌었으면 409이고 내용이 나가지 않는다. 영구 삭제한 것은 404다.
  - 영구 삭제한 업무의 정의, 요청, 결과는 어느 경로로도 나오지 않는다.
- [ ] **2.** `pnpm vitest run apps/hub/test/api-works.test.ts apps/hub/test/api-runs.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** 본문은 모르는 키를 거부하는 zod 스키마로 검증한다. 경로 함수는 검증, 호출, 응답만 한다. 업무 규칙이 필요하면 `Works`나 `Engine`에 둔다. 산출물은 해시를 비동기로 확인한 뒤 같은 파일 핸들에서 보낸다.
- [ ] **4.** `pnpm test:all`이 통과한다.
- [ ] **5.** `doc/interface-spec.md`에 API를 적고 커밋한다: `feat(hub): manage works and runs over http`

### Task 6: 실시간 이벤트

**Files:** Create `apps/hub/src/api/events.ts`. Modify `apps/hub/src/api/server.ts`. Test `apps/hub/test/api-events.test.ts`

**Interfaces — Consumes** `Ctx.onCommit`, `eventsAfter`, `Auth.check`. **Produces:** `attachEvents(app: FastifyInstance, deps: ServerDeps): { notify(): void; dropSession(sessionId: string): void; close(): void }`

보내는 것은 `{ "type": "event", seq, event, workId, runId, payload, at }`와 `{ "type": "reset" }` 두 가지다. `reset`은 "snapshot을 다시 읽으라"는 뜻이다.

- [ ] **1. 실패하는 시험을 쓴다.** 실제 포트(0번)와 `ws` 클라이언트를 쓴다.
  - 로그인하지 않았거나 `Origin`이 틀리거나 없으면 연결 전에 401 또는 403이다.
  - 연결을 끊고 이벤트 2,500건을 만든 뒤 `after`로 다시 연결하면 빠짐과 중복 없이 순서대로 받고, 그 사이에 생긴 것도 이어진다.
  - `after`가 없으면 지금부터 보낸다. 마지막 `seq`보다 크면 `reset`을 보낸다. 숫자가 아니면 400이다.
  - 읽지 않는 클라이언트가 있어도 다른 클라이언트는 바로 받는다. 읽지 않는 쪽의 보낼 데이터는 1 MiB 근처에서 멈추고, 다시 읽으면 빠짐없이 이어진다.
  - 되돌린 트랜잭션의 이벤트는 나가지 않는다.
  - 로그아웃하면 그 로그인의 연결만 4401로 끊긴다. 로그인 기한이 지나도 끊긴다.
  - 답이 없는 연결은 30초 간격 확인 두 번 안에 정리된다. 클라이언트가 1 KiB보다 큰 메시지를 보내면 끊는다.
- [ ] **2.** `pnpm vitest run apps/hub/test/api-events.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** `ws`의 `noServer` 방식으로 `upgrade`에서 작업 4와 같은 검사 함수를 부른다. 접속마다 보낸 `seq`를 두고 `bufferedAmount`가 1 MiB 미만인 동안 `eventsAfter`를 200건씩 읽어 보낸다. 커밋 하나에 여러 번 불려도 한 번만 읽도록 `setImmediate`로 모은다.
- [ ] **4.** 시험이 3번 연속 통과한다.
- [ ] **5.** `doc/interface-spec.md`와 `doc/interface-diagram.md`에 `/ws`를 적고 커밋한다: `feat(hub): stream events and resume from a sequence number`

### Task 7: Hub 프로세스와 끝까지 확인

**Files:** Create `apps/hub/src/{loop,hub,main}.ts`. Modify `apps/hub/test/{hub-process.ts,e2e-runner.test.ts}`, `CLAUDE.md`, `README.md`, `ARCHITECTURE.md`(12장에 `/activate`, 11장에 새 열), `doc/*`, `doc/plans/phase1-roadmap.md`. Test `apps/hub/test/{loop,e2e-server}.test.ts`

**Interfaces — Produces:**

```ts
startHub(opts: { root: string; transport?: SessionTransport }): Promise<{ port: number; kick(): void; close(): Promise<void> }>
class Loop { constructor(opts: { renew(): void; tick(): Promise<void>; housekeep(): Promise<void>; onLost(error: unknown): void }); kick(): void; stop(): Promise<void> }
```

lease는 15초이고 5초마다 `tick`과 별개로 갱신한다. `tick`은 `kick`이 불리면 바로, 아니면 1초마다 부른다. 정리 작업은 시작할 때와 1시간마다 한다. `transport`를 주지 않으면 모든 세션이 `offline`이다.

- [ ] **1. 시험을 쓴다.**
  - `tick`이 오래 걸려도 lease가 갱신된다. `tick`의 오류는 로그에 남고 다음에 다시 부른다. lease를 잃으면 새 요청에 503을 주고 프로세스가 0이 아닌 코드로 끝난다.
  - 실제 `main.ts`와 Runner를 띄우고 사용자를 만든다. HTTP로 로그인하고, 프로젝트와 `script → check → approval → file.publish` 업무를 만들고, 활성화하고, 실행하고, `/ws`로 진행을 보고, 승인해 파일이 저장되는 데까지 간다. 폴더 이름에 한글과 공백을 넣는다.
  - 실행 도중 Hub를 강제 종료하고 다시 띄우면 로그인이 유지되고, `/ws?after=`로 빠짐없이 이어 받고, 실행이 끝나고, 스크립트는 한 번만 돈다.
  - 같은 폴더로 두 번째 Hub를 띄우면 첫 번째가 살아 있는 동안 요청을 받지 않고 기다린다. 포트가 이미 쓰이면 이유를 알리고 끝난다.
  - Runner 없이 띄우면 `/internal/health`는 200, `/internal/ready`는 503이고 `runner`가 문제라고 알린다. 설정이 틀리면 어느 키인지 알리고 끝난다.
- [ ] **2. 구현한다.** 순서는 설정 → DB → 마이그레이션 → lease 대기 → 엔진 → 포트 → 반복이다. `hub-process.ts`는 `startHub`에 가짜 세션을 넣는 것으로 줄인다.
- [ ] **3.** `pnpm vitest run apps/hub/test/e2e-server.test.ts`를 3번 연속 통과한다.
- [ ] **4.** `pnpm test:all`이 1분 안에 통과하고 시험이 띄운 프로세스가 남지 않는다.
- [ ] **5.** 문서를 실제 코드에 맞춘다. 로드맵의 1-3을 완료로 표시하고 넘길 일과 정한 것을 옮긴다. `CLAUDE.md`의 현재 상태와 명령 표를 고친다.
- [ ] **6.** 커밋한다: `feat(hub): run the hub as a server`

## 끝났다고 보는 기준

`pnpm test:all`이 통과하고, 로그인 없는 요청이 거부되며, 끊긴 WebSocket이 `seq`부터 이어받는 것을 실제 프로세스로 확인한다. 로드맵에서 1-3으로 넘긴 아홉 항목(1-1에서 4건, 1-2에서 5건)이 모두 해결돼 있다. 단, "세션 보고와 `sessionChanged` 뒤의 `tick`"은 `kick`까지만 만들고 부르는 곳은 1-4에서 붙인다.
