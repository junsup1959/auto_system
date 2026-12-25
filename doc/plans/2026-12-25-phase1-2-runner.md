# 1-2 Runner 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 스크립트를 Hub와 다른 프로세스에서 실행해, Hub를 강제 종료해도 스크립트가 계속 돌고 다시 뜬 Hub가 결과를 이어받게 한다.

**Architecture:** `apps/runner`는 Windows named pipe 위의 HTTP로 요청을 받는 단일 프로세스다. 작업마다 폴더 하나에 기록, 출력, 결과를 남기므로 Hub나 Runner가 다시 떠도 파일로 답한다. Hub는 `JobRunner`를 구현한 `RunnerClient`로만 통신하고, 1-1의 엔진은 넘겨받은 결함만 고친다.

**Tech Stack:** Node.js 24 기본 모듈(`node:http`, `node:child_process`), zod, Vitest. 새 패키지는 넣지 않는다.

**Spec:** [ARCHITECTURE.md](../../ARCHITECTURE.md) 3, 7, 9.5, 16.2, 16.4장. 넘겨받은 일은 [phase1-roadmap.md](phase1-roadmap.md)

## Global Constraints

- [1-1 계획](2026-12-25-phase1-1-engine.md)의 Global Constraints를 그대로 따른다. 단, 이번에는 실제 프로세스를 띄우는 시험이 있다. Claude는 부르지 않는다.
- Runner는 무엇을 실행할지 판단하지 않는다. DB와 업무 정의를 읽지 않는다.
- `shell: true`를 쓰지 않는다. `.cmd`, `.bat`만 `cmd.exe /d /v:off /s /c`로 실행한다.
- 환경 변수의 **값**은 파일, 로그, 응답에 남기지 않는다. 이름만 남긴다.
- 결과를 모르는 작업을 끝난 것이나 성공으로 답하지 않는다. 아직 도는 프로세스가 있으면 `unknown`이 아니라 `running`이다.
- 시험은 자기가 띄운 프로세스만 PID로 끝내고, 끝난 뒤 남기지 않는다. 이름으로 프로세스를 끝내지 않는다. `phase0/`와 포트 47800은 건드리지 않는다.
- 시험은 고정된 시간을 기다리지 않고 조건을 짧게 되풀이해 확인한다. 전체 시험은 1분을 넘기지 않는다.
- 문서에 적는 공식 문서는 실제로 열어 확인한다(CLAUDE.md).

**구현 전 점검에서 정한 것**

- `Clock` 규칙은 엔진에만 적용한다. Runner는 실제 시각을 쓴다.
- 실패한 요청의 응답은 `{ "error": "이유" }`이고 `RunnerClient`의 오류 메시지에 그 이유가 들어간다. 그래야 폴더를 만들 수 없다는 이유가 이벤트에 남는다.
- `unknown`인 작업을 다시 시작할 때는 이전 `result.json`과 `output.log`를 먼저 지운다.
- 되찾은(Runner가 다시 뜬 뒤 남아 있는) 작업에도 처음 시작한 때부터 잰 제한 시간을 적용한다. 스크립트가 띄워 둔 프로그램 때문에 영원히 `running`으로 남지 않게 한다. 그래서 `job.json`에 `timeoutSec`도 남긴다.
- 되찾은 작업을 끌 때는 끄기 직전에 후손을 다시 조회한다. pid가 그 사이 다른 프로그램에 재사용됐을 수 있다.
- 본체의 pid를 지금 다른 프로세스가 쓰고 있으면, 그 프로세스가 시작한 뒤에 생긴 자식은 우리 것이 아니다.
- `apps/runner`의 시험은 `RunnerClient`를 쓰므로 `@hub/hub`를 개발 의존성으로 둔다. Hub는 Runner 패키지에 의존하지 않고 `main.ts`를 경로로 띄운다.
- 문서 보관은 1-2 전체를 작업 1건으로 본다. 문서마다 처음 고치는 작업이 `doc/old/<이름>_2026-12-26.md`로 한 번만 보관한다.

## 미리 확인한 Windows 동작

2026-12-25에 이 PC(Windows 11, Node 24.15.0)에서 직접 시험했다.

| 시험 | 결과 | 설계에 준 영향 |
|---|---|---|
| Runner 역할의 프로세스를 강제 종료 | 직접 띄운 자식은 함께 죽는다. **PowerShell이 띄운 손자는 계속 돈다** | 다시 뜬 Runner는 남은 후손을 찾아 `running`으로 답한다 |
| `taskkill /PID n /T /F` | 자식과 손자가 모두 끝난다. 약 0.4초 | 종료는 이것으로 한다 |
| 인자를 큰따옴표로 감싸 `.cmd`에 전달 | 공백, `&`, 파이프, `<>`, `^`, `()`, `!`, 한글, 끝의 `\`, 빈 값이 그대로 간다 | `^` 이스케이프 대신 따옴표를 쓴다 |
| 같은 방법에서 인자에 `"`나 `%` | `"`는 뒤의 `&` 명령이 **실행되고**, `%PATHEXT%`는 값으로 바뀐다 | 두 글자와 줄바꿈이 있으면 실행을 거부한다 |
| `C:/Windows/System32/cmd.exe`처럼 `/`로 적기 | 구문 오류 | `cmd.exe` 경로는 `\`로 적는다 |
| 같은 이름의 pipe를 두 번 열기 | 두 번째가 `EADDRINUSE` | 이것으로 Runner를 하나만 띄운다 |
| PowerShell 5.1의 한글 출력 | UTF-8이 아니라 CP949 | UTF-8이 아니면 `euc-kr`로 읽는다 |

## 정한 것 (자체 결정)

| 정한 것 | 이유 | 틀렸을 때 |
|---|---|---|
| 포트가 아니라 named pipe를 쓴다 | 네트워크에 열리지 않고 포트가 겹치지 않는다 | 서버와 클라이언트의 주소 1곳씩 변경 |
| pipe 이름은 데이터 폴더 경로의 해시로 만들고 토큰을 함께 확인한다 | 시험 환경과 운영 환경이 섞이지 않는다. 같은 Windows 계정의 프로그램까지 막지는 못한다 | 작음 |
| 프로그램은 `PATH`에서만 찾는다. 작업 폴더에서는 찾지 않는다 | 작업 폴더에는 Claude가 만든 파일이 있어, 가짜 `python.exe`가 실행될 수 있다 | 작음 |
| Runner의 환경 변수는 정해진 이름만 스크립트에 넘긴다 | 토큰이나 API 키가 스크립트로 새지 않는다 | 필요한 이름 추가 |
| Runner가 죽었을 때 남은 후손은 죽이지 않고 끝나기를 기다린 뒤 `unknown`으로 답한다 | 바로 `unknown`이라고 하면 같은 스크립트가 두 개 돌 수 있다. 종료 코드는 알 수 없다 | 기다리는 대신 종료로 변경 |
| 제한 시간에는 PC가 절전이던 시간도 들어간다 | 별도 처리를 넣지 않는다 | 시간 계산 변경 |
| `jobs`의 로그 폴더는 Hub가 영구 삭제 때 직접 지운다 | Runner가 꺼져 있어도 지울 수 있다 | `forget` 요청 추가 |

**알려진 한계:** 중간 프로세스가 먼저 끝난 손자는 찾거나 끄지 못할 수 있다. `command` 검사와 비밀값 전달은 이번에 하지 않는다(2단계 이후).

## Review Focus

1. 스크립트가 끝났는데 그것이 띄운 백그라운드 프로그램이 출력을 붙잡고 있을 때: 작업이 영원히 `running`으로 남지 않고 끝난다. (작업 3)
2. Runner가 죽은 동안 PowerShell이 띄운 프로그램이 계속 돌 때: 같은 스크립트를 다시 시작하지 않는다. (작업 4)
3. 디스크가 가득 차거나 폴더를 쓸 수 없을 때: 시작하지 않고 이유를 알린다. 결과를 못 쓰면 정상으로 보이지 않는다. (작업 3)
4. 데이터 폴더와 스크립트 경로에 한글과 공백이 있을 때: 그대로 동작한다. (작업 2, 7)
5. Python이 설치되지 않았을 때(Microsoft Store 연결용 `python.exe`만 있을 때 포함): 실패로 끝나고 사용자가 이유를 알 수 있다. (작업 2, 3)

## 파일 구조

```
packages/protocol/src/runner.ts      요청과 응답 스키마, pipe 이름, 작업 폴더 경로
packages/protocol/src/ports.ts       JobRunner 약속 보완
apps/runner/package.json, tsconfig.json
apps/runner/src/
  command.ts     프로그램 찾기, .cmd 따옴표, 환경 변수
  store.ts       작업 폴더의 기록과 결과 읽고 쓰기
  jobs.ts        실행, 제한 시간, 출력 한도, 종료
  processes.ts   taskkill, 남은 후손 찾기
  server.ts      pipe HTTP 서버와 토큰
  main.ts        시작점: node apps/runner/src/main.ts <데이터 폴더>
apps/hub/src/runner/client.ts        RunnerClient
```

작업 폴더: `<데이터 폴더>/runner/jobs/<jobId>/`에 `job.json`, `output.log`, `result.json`. 토큰은 `<데이터 폴더>/runner/token`.

---

### Task 1: 규격과 Hub 쪽 클라이언트

**Files:** Create `packages/protocol/src/runner.ts`, `apps/hub/src/runner/client.ts`. Modify `packages/protocol/src/{index,ports}.ts`, `apps/hub/src/index.ts`. Test `packages/protocol/test/runner.test.ts`, `apps/hub/test/runner-client.test.ts`

**Interfaces — Produces:**

```ts
// @hub/protocol
export const RUNNER_PROTOCOL = 1
export const OUTPUT_TAIL_CHARS = 8000
export const jobIdSchema      // /^[A-Za-z0-9-]{1,64}$/
export const jobSpecSchema    // JobSpec과 같은 모양. command는 1개 이상
export const jobReportSchema  // JobReport와 같은 모양. state로 구분
export const runnerHealthSchema // { protocol: number, pid: number, running: number }
export function runnerPipe(dataDir: string): string   // \\.\pipe\hub-runner-<경로 해시 16자리>
export function runnerTokenPath(dataDir: string): string
export function jobDir(dataDir: string, jobId: string): string // jobId가 틀리면 예외
// @hub/hub
export class RunnerClient implements JobRunner {
  constructor(opts: { dataDir: string; timeoutMs?: number }) // 기본 5000
  health(): Promise<{ protocol: number; pid: number; running: number }>
}
```

요청은 모두 `Authorization: Bearer <토큰>`이 붙는다.

| 요청 | 본문 | 응답 |
|---|---|---|
| `GET /v1/health` | 없음 | `runnerHealthSchema` |
| `POST /v1/jobs/start` | `JobSpec` | `{}` |
| `POST /v1/jobs/query` | `{ jobId }` | `JobReport` |
| `POST /v1/jobs/kill` | `{ jobId }` | `{}` |
| `POST /v1/shutdown` | 없음 | `{}`. 도는 작업이 있으면 409 |

- [ ] **1. 실패하는 시험을 쓴다.** 규격: 대소문자와 끝의 `\`만 다른 폴더는 같은 pipe 이름, 다른 폴더는 다른 이름. `jobDir`에 `../x`를 주면 예외. `exited`에서 `outputExceeded`, `timedOut`, `exitCode`, `logPath`가 하나라도 빠지면 거부하고, 모르는 키가 더 있으면 받는다. 클라이언트(시험용 pipe 서버 사용): 정상 응답, 연결할 서버가 없음, 토큰 파일이 없음, 500, JSON이 아님, `outputExceeded`가 빠진 응답, 1 MiB를 넘는 응답은 모두 거부(reject)된다. 응답하지 않는 서버는 `timeoutMs` 뒤에 거부된다. 서버가 토큰을 새로 만들면 다음 요청은 새 토큰을 쓴다.
- [ ] **2.** `pnpm vitest run packages/protocol/test/runner.test.ts apps/hub/test/runner-client.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** 토큰은 요청마다 파일에서 읽는다. 제한 시간은 연결부터 본문을 다 받을 때까지 전체에 건다(`AbortSignal.timeout`). `JobSpec`, `JobReport`는 타입이 스키마와 어긋나면 타입 검사가 실패하게 연결한다.
- [ ] **4.** 같은 시험과 `pnpm typecheck`가 통과한다.
- [ ] **5.** `doc/interface-spec.md`에 IPC 절을 추가하고 커밋한다: `feat(protocol): define the runner protocol and the hub client`

### Task 2: 프로그램 찾기와 명령 만들기

**Files:** Create `apps/runner/{package.json,tsconfig.json}`, `apps/runner/src/command.ts`. Test `apps/runner/test/command.test.ts`

**Interfaces — Produces:**

```ts
export interface Launch { file: string; args: string[]; verbatim: boolean }
export function resolveProgram(name: string, env: Record<string, string>): string | undefined // 절대 경로
export function buildLaunch(command: string[], env: Record<string, string>): Launch | { problem: string }
export function childEnv(base: NodeJS.ProcessEnv, extra: Record<string, string>): Record<string, string>
```

`childEnv`가 `base`에서 넘기는 이름(대소문자 무시): `PATH`, `PATHEXT`, `SystemRoot`, `SystemDrive`, `windir`, `COMSPEC`, `TEMP`, `TMP`, `USERPROFILE`, `USERNAME`, `HOMEDRIVE`, `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`, `ProgramData`, `ProgramFiles`, `ProgramFiles(x86)`, `NUMBER_OF_PROCESSORS`, `PROCESSOR_ARCHITECTURE`. `extra`가 이긴다.

- [ ] **1. 실패하는 시험을 쓴다.** 찾기: 확장자가 없으면 `PATHEXT` 순서로 찾는다. `PATH`의 빈 항목과 상대 경로는 무시한다. 현재 폴더에만 있는 프로그램은 찾지 못한다. `\`나 `/`가 든 이름은 절대 경로일 때만 받는다. 명령: 한글과 공백이 든 폴더의 `.cmd`를 실제로 실행해 `['a b','x&echo HACK','p|q','<r>','^c^','(d)','!PATH!','한글 é','end\\','','--k=v;w,x','*']`가 그대로 돌아온다. `.cmd`의 경로나 인자에 `"`, `%`, `\r`, `\n`, `\0`이 있으면 `problem`이고 실행하지 않는다. `.exe`에는 `"`와 `%`가 든 인자도 그대로 간다. 환경: `ANTHROPIC_API_KEY`, `GH_TOKEN`은 빠지고 `Path`로 적힌 값은 남는다.
- [ ] **2.** `pnpm vitest run apps/runner/test/command.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** Store 연결용 `python.exe`는 `stat`이 실패할 수 있으므로 있는지는 `lstat`으로 본다. `cmd.exe`는 `<SystemRoot>\System32\cmd.exe`를 `\`로 적고, 명령줄은 아래처럼 만들어 `windowsVerbatimArguments`로 넘긴다.

```ts
const quote = (arg: string) => `"${arg.replace(/(\\+)$/, '$1$1')}"`
args = ['/d', '/s', '/c', `"${[file, ...rest].map(quote).join(' ')}"`]
```

- [ ] **4.** 시험과 타입 검사가 통과한다.
- [ ] **5.** 근거(Node의 `.cmd` 거부, `cmd /s`의 따옴표 규칙)를 `doc/interface-spec.md`에 적고 커밋한다: `feat(runner): resolve programs and quote batch arguments`

### Task 3: 작업 실행

**Files:** Create `apps/runner/src/{store,jobs,processes}.ts`. Test `apps/runner/test/jobs.test.ts`

**Interfaces:** Consumes 작업 1의 `jobDir`, `OUTPUT_TAIL_CHARS`, 작업 2의 `buildLaunch`, `childEnv`. Produces:

```ts
export class Jobs {
  constructor(opts: { dataDir: string; baseEnv?: NodeJS.ProcessEnv })
  start(spec: JobSpec): void            // 폴더나 기록을 만들 수 없으면 예외
  query(jobId: string): JobReport
  kill(jobId: string): void             // 모르는 작업과 끝난 작업은 아무 일도 하지 않는다
  running(): number
}
export function killTree(pid: number): Promise<void> // taskkill /PID <pid> /T /F
```

- [ ] **1. 실패하는 시험을 쓴다.** `process.execPath`로 짧은 스크립트를 실제로 실행한다.
  - 종료 코드 0과 3, stdout과 stderr가 `output.log`에 남는다. `HUB_OUT`을 받는다.
  - 같은 `jobId`로 두 번 시작해도, 끝난 뒤 다시 시작해도 한 번만 실행된다.
  - 없는 프로그램과 `problem`인 명령, 없는 `cwd`: `exited`, `exitCode: null`, `outputTail`에 이유가 있다.
  - `timeoutSec: 1`: `timedOut: true`이고 손자 프로세스까지 끝난다. 아주 큰 `timeoutSec`가 곧바로 끝나지 않는다.
  - `maxOutputBytes`를 넘으면 `outputExceeded: true`이고, 로그 크기는 한도와 같고, 프로세스가 끝난다. 정확히 한도만큼이면 정상이다.
  - `kill`: `exitCode: null`로 끝난다.
  - 본체는 끝났는데 손자가 출력을 붙잡고 있으면 3초 안에 `exited`가 되고 종료 코드가 맞다.
  - `outputTail`은 8,000자 이하이고 글자 중간에서 깨지지 않는다. CP949로 쓴 한글이 바르게 읽힌다.
  - `job.json`에 환경 변수의 이름만 있고 값은 어디에도 없다.
  - `Jobs`를 새로 만들어도 끝난 작업의 결과가 같다. `result.json`이 깨졌으면 `unknown`이다.
- [ ] **2.** `pnpm vitest run apps/runner/test/jobs.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** 순서는 `job.json` 저장 → 실행 → `pid`와 시작 시각을 `job.json`에 추가 → 종료 → `result.json`이다. 파일은 임시 이름에 쓰고 디스크에 내린 뒤 이름을 바꾼다. 실행 옵션은 `windowsHide: true`, `stdio: ['ignore', 'pipe', 'pipe']`이며 `detached`는 쓰지 않는다. `exit` 뒤 2초 안에 `close`가 오지 않으면 출력 연결을 닫고 끝낸다. 한도를 넘은 바이트는 버린다. 종료 요청이 듣지 않으면 5초마다 다시 하고, 실제로 끝나기 전에는 `running`으로 답한다. 결과를 쓰지 못하면 메모리의 결과로 답하고 `runner.log`에 남긴다. `setTimeout`에는 2,147,483,647 ms까지만 넘긴다.
- [ ] **4.** 시험과 타입 검사가 통과하고, 시험이 띄운 프로세스가 남지 않는다.
- [ ] **5.** `doc/functional-spec.md`에 스크립트 실행을, `doc/interface-spec.md`에 작업 폴더의 파일을 적고 커밋한다: `feat(runner): run jobs with a time limit and an output limit`

### Task 4: Runner가 다시 떴을 때

**Files:** Modify `apps/runner/src/{jobs,processes}.ts`. Test `apps/runner/test/recovery.test.ts`

**Interfaces — Produces:** `Jobs.recover(): Promise<void>` (요청을 받기 전에 한 번 부른다), `findDescendants(roots: { pid: number; startedAt: number }[]): Promise<Map<number, number[]>>` (`roots`의 pid마다 남은 프로세스의 pid)

- [ ] **1. 실패하는 시험을 쓴다.** 별도 프로세스에서 `Jobs`를 돌리고 그 프로세스만 강제 종료한다.
  - 본체와 후손이 모두 죽었으면 `unknown`이고, 같은 `jobId`로 다시 시작하면 실행된다.
  - PowerShell이 띄운 손자가 살아 있으면 `running`이고, 다시 시작해도 실행되지 않는다. 손자가 끝나면 `unknown`이다.
  - 살아 있는 손자에 `kill`을 부르면 끝난다.
  - `job.json`의 pid를 관계없는 다른 프로세스가 쓰고 있으면(시작 시각이 다름) 그 작업은 `unknown`이고 그 프로세스를 죽이지 않는다.
  - 실행 중이던 작업이 없으면 PowerShell을 부르지 않는다.
- [ ] **2.** `pnpm vitest run apps/runner/test/recovery.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** 결과가 없는 작업이 있을 때만 `Get-CimInstance Win32_Process`를 한 번 불러 `ProcessId`, `ParentProcessId`, `CreationDate`를 얻는다. 본체는 시작 시각이 기록과 2초 안에서 같아야 한다. 부모가 죽어도 `ParentProcessId`는 남으므로 그것으로 후손을 잇되, 부모보다 먼저 시작한 프로세스는 pid가 재사용된 것이므로 뺀다. 남은 pid는 1초마다 살아 있는지 본다. 조회에 실패하면 `recover`가 실패하고 Runner는 시작하지 않는다. 모르는 채로 `unknown`이라고 답하면 스크립트가 두 번 돌 수 있기 때문이다.
- [ ] **4.** 시험과 타입 검사가 통과한다.
- [ ] **5.** `doc/process-spec.md`에 Runner가 죽었을 때의 절차를 적고 커밋한다: `feat(runner): account for programs that outlive a runner crash`

### Task 5: 서버와 시작점

**Files:** Create `apps/runner/src/{server,main}.ts`. Test `apps/runner/test/server.test.ts`

**Interfaces — Produces:** `startServer(opts: { dataDir: string; jobs: Jobs }): Promise<{ close(): Promise<void> }>`, 실행 `node apps/runner/src/main.ts <데이터 폴더>`

- [ ] **1. 실패하는 시험을 쓴다.** `RunnerClient`로 실제 `main.ts` 프로세스에 요청한다. `health`의 pid가 맞다. 시작, 조회, 종료가 된다. 토큰이 없거나 틀리면 401이고 아무것도 실행되지 않는다. 틀린 본문은 400, 1 MiB를 넘는 본문은 413, 모르는 주소는 404다. 같은 폴더로 두 번째를 띄우면 0이 아닌 코드로 끝나고 첫 번째는 계속 동작하며 토큰도 바뀌지 않는다. 다른 폴더면 함께 뜬다. 작업이 도는 중의 `shutdown`은 409이고, 없으면 프로세스가 끝난다. 데이터 폴더를 주지 않으면 사용법을 알리고 끝난다.
- [ ] **2.** `pnpm vitest run apps/runner/test/server.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** 순서는 pipe 열기(이미 있으면 종료) → 토큰(32바이트 무작위, 없을 때만 생성) → `recover()` → 요청 처리다. `recover`가 끝나기 전의 요청은 503이다. 토큰은 `timingSafeEqual`로 비교한다. 처리하지 못한 오류는 500과 `runner.log`로 남기며 프로세스를 끝내지 않는다.
- [ ] **4.** 시험과 타입 검사가 통과한다.
- [ ] **5.** pipe의 기본 접근 권한과 같은 계정의 프로그램은 막지 못한다는 한계를 `doc/interface-spec.md`에, 실행 방법을 `doc/user-manual.md`에 적고 커밋한다: `feat(runner): serve jobs over a named pipe`

### Task 6: 엔진이 넘겨준 결함

**Files:** Modify `apps/hub/src/engine/{engine.ts,steps/job.ts}`, `apps/hub/src/works/works.ts`, `apps/hub/test/fakes.ts`. Test `apps/hub/test/{engine-jobs,engine-unknown,works}.test.ts`

**Interfaces:** `Engine.resolveStep(...)`이 `Promise<void>`를 돌려준다. `Works`의 `dirs`에 `jobs: string`(작업 폴더들의 상위 폴더)이 추가된다. 부르는 곳과 시험을 모두 맞춘다.

- [ ] **1. 실패하는 시험을 쓴다.**
  - `unknown`으로 닫은 작업을 `resumeRun` 뒤에 Runner가 `running`이라고 하면 `jobs.state`가 `running`으로 돌아오고 `jobs.status` 이벤트가 한 번 남는다. 그 뒤 취소하면 `kill`이 불린다.
  - `needs_check`인 실행을 취소하거나 단계를 `failed`로 확정했는데 스크립트가 실제로는 돌고 있으면, 다음 tick에서 종료된다. 그 순간 Runner가 꺼져 있었어도 다시 연결되면 종료된다. Runner도 모르면 `unknown`으로 닫히고 되풀이해 묻지 않는다.
  - `resolveStep('succeeded')`: Runner가 `running`이면 "아직 실행 중"으로, 연결되지 않으면 "확인할 수 없음"으로, `exited`면 "결과가 확인됨, 이어서 진행"으로 거부하고 상태를 바꾸지 않는다. `unknown`이면 지금처럼 확정한다. 묻는 사이에 취소되면 확정하지 않는다.
  - 영구 삭제하면 그 업무의 작업 폴더가 모두 지워지고 `jobs.log_path`가 비며 다른 업무의 것은 남는다. 지우지 못하면 `works.purge_failed`가 남고 다시 부르면 마저 지운다.
- [ ] **2.** `pnpm vitest run apps/hub/test`에서 새 시험만 실패하는지 본다.
- [ ] **3. 구현한다.** 실행을 끝내는 두 곳(`cancelRun`, `resolveStep('failed')`)은 같은 트랜잭션에서 그 실행의 `unknown` 작업을 `running`으로 되돌리는 함수 하나를 쓴다. 정리는 지금의 `reapJob`이 한다. `resolveStep`은 Runner에 먼저 묻고 그 뒤 트랜잭션에서 상태를 다시 확인한다.
- [ ] **4.** `pnpm test:all`이 통과한다. 강제 종료 시험의 쓰기 횟수가 바뀌었으면 이유를 보고서에 적는다.
- [ ] **5.** `doc/process-spec.md`의 취소, 확정, 영구 삭제를 고치고 커밋한다: `fix(hub): never lose track of a script that may still run`

### Task 7: 끝까지 확인

**Files:** Create `apps/hub/test/{hub-process.ts,e2e-runner.test.ts}`. Modify `CLAUDE.md`, `README.md`, `ARCHITECTURE.md`(7장의 `.cmd` 이스케이프 문장), `doc/interface-diagram.md`, `doc/plans/phase1-roadmap.md`

`hub-process.ts`는 엔진과 `RunnerClient`를 띄워 100 ms마다 `tick`을 부르는 시험용 프로세스다. 세션은 가짜이며 지시를 받으면 산출물을 쓰고 완료를 보고한다.

- [ ] **1. 시험을 쓴다.** 폴더 이름에 한글과 공백을 넣는다.
  - 문서 업무가 실제 `.mjs`와 `.ps1` 스크립트로 `script → agent → check → script → approval → file.publish`까지 끝난다.
  - 스크립트가 도는 중에 Hub 프로세스를 강제 종료한다. 스크립트는 끝까지 돌고, 새 Hub가 결과를 받아 다음 단계로 간다. 스크립트가 남긴 시작 횟수는 1이다.
  - Hub가 꺼져 있는 동안 스크립트가 끝나도 결과가 같다.
  - 스크립트가 도는 중에 Runner를 강제 종료하고 다시 띄우면, `idempotent`가 아닌 단계는 `needs_check`가 되고 다시 실행되지 않는다. `idempotent: true`는 한 번 더 실행돼 끝난다.
- [ ] **2.** `pnpm vitest run apps/hub/test/e2e-runner.test.ts`를 3번 연속 통과한다.
- [ ] **3.** `pnpm test:all`이 통과하고, 시험이 띄운 `node`, `powershell` 프로세스가 남지 않는다.
- [ ] **4.** 문서를 실제 코드에 맞춘다. 로드맵의 1-2를 완료로 표시하고 넘길 일과 정한 것을 옮긴다.
- [ ] **5.** 커밋한다: `test(hub): keep scripts alive across a hub crash`

## 끝났다고 보는 기준

`pnpm test:all`이 통과하고, 작업 7의 강제 종료 시험이 실제 프로세스로 통과한다. 로드맵에서 1-2로 넘긴 다섯 항목이 모두 시험과 함께 해결돼 있다.
