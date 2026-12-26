# 인터페이스 정의서

최종 수정일: 2026-12-27
변경 요약: "Claude 세션" 절(bridge 도구, `/session`, hook, 세션 여는 명령, 토큰, 사용량)을 더했다. API에 업무 지시(`POST /api/works/:id/messages`), 도구 승인과 질문의 판정, 업무의 세션 상태, 실행의 사용량을 더했다. `SessionTransport`, `Engine`, 이벤트, 테이블, `limits`의 설명과 근거를 코드에 맞췄다. 마지막으로 `hello`의 `hookTokenHash`와 닫기 코드 4403, 세션의 글을 저장하기 전에 가리는 것, 실패 이유를 `steps.result`에 두는 것을 더했다.

지금 구현된 것은 `packages/protocol`(`@hub/protocol`)과 `apps/hub`(`@hub/hub`)의 DB 계층, 상태 전이 함수, 업무 관리, 실행 엔진(`script`, `check`, `agent`, `approval` 단계와 `action`의 `file.publish`), Runner에 요청하는 `RunnerClient`, HTTP 서버, 그리고 이를 묶어 띄우는 Hub 프로세스(`main.ts`)다. `apps/runner`(`@hub/runner`)에는 실행할 프로그램과 명령줄, 환경 변수를 만드는 함수, 작업을 실행하는 `Jobs`, 요청을 받는 Runner 프로세스(`main.ts`)가 있다. `apps/bridge`(`@hub/bridge`)에는 Claude 세션과 Hub를 잇는 bridge와 세션을 여는 명령이 있다. Hub와 Runner를 자동으로 띄우는 프로세스는 아직 없다.

## 업무 정의 (work.yaml)

- `parseDefinition(yamlText)`: 성공하면 `{ ok: true, value }`, 실패하면 `{ ok: false, problems: [{ path, message }] }`. 예외를 던지지 않는다. `path`는 `steps.2.onFail.retryStep` 형식이고 YAML 문법 오류는 `path`가 빈 문자열이다.
- 모르는 키는 오류다. `__proto__` 키도 버리지 않고 오류로 돌려준다.
- YAML 경고(알 수 없는 태그 등)도 오류로 돌려주며 화면이나 stderr에 출력하지 않는다.
- `publishSource(steps, actionStep)`: `artifact`를 만드는 선행 단계 `source`와, 그 산출물을 보여 주는 선행 승인 단계들 `approvals`(`{ step, items }`, `items`는 그 산출물을 가리키는 `show` 항목). 만드는 단계가 없으면 `undefined`.
- `showSource(steps, approvalStep, item)`: 승인의 `show` 항목이 가리키는 선행 단계(산출물 이름이 단계 id보다 먼저). 없으면 `undefined`.
- `activationProblems(def)`: 정의는 맞지만 아직 실행할 수 없는 기능의 목록. 비어 있어야 활성화할 수 있다.
- 승인의 `show`에 적은 `diff`, `review`는 같은 이름의 선행 단계나 선행 산출물이 없으면 아직 실행할 수 없는 기능(`steps.N.show.M`)이다.
- 예시: `packages/protocol/test/fixtures/weekly-report.yaml`, `login-improvement.yaml`

### 최상위 항목

| 키 | 필수 | 값 |
|---|---|---|
| `id` | 예 | 영문 소문자, 숫자, `-` |
| `name` | 예 | 문자열 |
| `project`, `type` | 예 | 영문, 숫자, `_`, `-` |
| `lifetime` | 예 | `once`, `recurring` |
| `dataPolicy` | 예 | `external_ok`, `local_only` |
| `triggers` | 아니오 (`[]`) | 아래 표 |
| `overlap` | 아니오 | `skip` |
| `inputs` | 아니오 (`[]`) | `{ id, kind: folder, path(절대 경로), mode: read }` |
| `workspace` | 아니오 | `{ kind: git }` |
| `steps` | 예 (1개 이상) | 아래 표 |
| `targets` | 아니오 (`{}`) | 이름: `{ kind: folder, path(절대 경로), onConflict: new_version(기본값) }` |

| 트리거 `kind` | 다른 키 |
|---|---|
| `manual`, `webhook` | 없음 |
| `schedule` | `cron`, `timezone`, `missed`(`skip` 기본값, `run_once`) |
| `folder` | `path`(절대 경로) |
| `work_done` | `work`(업무 id) |

### 단계

모든 단계에 `id`(영문, 숫자, `_`, `-`), `kind`, `needs`(기본값 `[]`)가 있다.

| `kind` | 필수 | 선택 |
|---|---|---|
| `agent` | `goal` | `output`, `onFail` |
| `script` | `run` | `output`, `onFail`, `timeoutSec`, `maxOutputBytes`, `idempotent` |
| `check` | `run`과 `command` 중 하나만 | `output`, `onFail`, `timeoutSec`, `maxOutputBytes`, `idempotent` |
| `approval` | `show`(1개 이상) | `by: mergePolicy`, `onReject: { retryStep }` |
| `action` | `action` (`file.publish`는 `artifact`, `target`도) | `artifact`, `target`, `onFail` |
| `collab` | `goal` | `output`, `onFail` |

- 기본값(근거는 아래 "설정과 스크립트의 근거"): `timeoutSec` 600, `maxOutputBytes` 10485760(10 MiB), `idempotent` false, `onFail.max` 1
- `action` 값: `file.publish`, `git.merge`, `email.send`, `http.request`, `self.deploy`, `notify`
- `command`는 프로젝트에 등록한 명령의 이름이다. 명령 문자열은 쓸 수 없다.
- `run`, `output`, `show`, `artifact`는 상대 경로다. 절대 경로, `..`, 빈 조각, 점이나 공백으로 끝나는 조각은 거부한다.
- 같은 네 값에 제어 문자와 `: * ? < > | "`는 쓸 수 없다. 조각의 첫 점 앞이 Windows 장치 이름(`CON`, `PRN`, `AUX`, `NUL`, `COM1`~`COM9`, `LPT1`~`LPT9`, 위 첨자 `¹²³`)이면 확장자가 있어도 거부한다. 대소문자는 가리지 않는다.
- `inputs`, `targets`, `folder` 트리거의 절대 경로는 드라이브(`C:/`)나 공유 이름(`//서버/공유`)으로 시작해야 한다. `/x`는 거부한다.
- `output: commit`은 파일 산출물이 아니다.

### 단계 사이의 검증

- 단계 `id`와 파일 산출물 이름은 겹치지 않는다. 산출물 이름은 대소문자와 `/`, `\`를 구분하지 않고 비교한다.
- `show`와 `artifact`가 산출물을 가리킬 때는 `output`에 적은 글자 그대로 적어야 한다(대소문자, 구분자 포함).
- `inputs`의 `id`는 대소문자를 구분하지 않고 겹치지 않으며, Windows 장치 이름(`aux` 등)과 `previous`는 쓸 수 없다. 입력을 이 이름의 폴더로 복사하고, `in/previous/`에는 시스템이 지난 산출물을 넣기 때문이다.
- `needs`는 있는 단계만 가리키고 순환하지 않는다.
- `retryStep`은 자신이나 선행 단계(`needs`를 따라 거슬러 올라간 단계)다.
- `show`는 선행 단계의 산출물, 선행 단계의 id, `diff`, `review`만 쓸 수 있다.
- `action`의 `target`은 `targets`에 있어야 한다. `artifact`는 선행 단계가 만들고, 선행 승인 단계의 `show`에 산출물 이름이나 만든 단계의 id로 있어야 한다. 그 항목이 실제로 같은 산출물을 가리키는지는 `publishSource`로 확인한다(같은 이름의 다른 산출물이 먼저면 거부).
- `local_only` 업무에는 `agent`, `collab` 단계를 쓸 수 없다.

### 저장한 정의 읽기 (`usesGitWorkspace`)

`usesGitWorkspace(yaml)`은 저장해 둔 정의가 `workspace.kind: git`인지 돌려준다. 지금 버전의 검증을 통과하지 않아도 읽으며, 해석할 수 없으면 `true`다.

### 아직 실행할 수 없는 기능 (`activationProblems`)

`manual` 이외의 트리거, `workspace`, `collab` 단계, `command`를 쓰는 `check` 단계, `by: mergePolicy` 승인, `file.publish` 이외의 `action`, 같은 산출물을 보여 준 선행 승인이 없는 `file.publish`(`steps.N.artifact`)

### YAML 설정 읽기 (`parseYaml`)

`parseYaml(yamlText, schema)`는 `parseDefinition`과 같은 모양으로 돌려준다. YAML 오류와 경고, 모르는 키, 틀린 값이 모두 `problems`에 들어가고 예외를 던지지 않는다. 빈 파일은 빈 설정(`{}`)이다.

## Hub 프로세스

`node apps/hub/src/main.ts <운영 폴더>`. 상대 경로는 현재 폴더 기준이다. `config/settings.yaml`이 있어야 한다. 순서는 [process-spec.md](process-spec.md)의 "Hub의 시작과 종료"에 있다.

| 출력 | 내용 |
|---|---|
| stdout, `{`로 시작하는 줄 | 기록(JSON). "본문과 응답"의 로그, 되풀이하는 일의 오류, 커밋 뒤의 알림과 업무 폴더 커밋의 오류(`ctx.log`) |
| stdout, `Hub가 준비됐습니다: http://127.0.0.1:<포트>` | 요청을 받는다. 포트는 실제로 연 것이다(`hub.port`가 0이면 빈 포트) |
| stdout, `다른 Hub가 이 운영 폴더를 쓰고 있어 끝날 때까지 기다립니다` | lease를 기다린다. 포트를 열지 않았다 |
| stdout, `Hub를 껐습니다` | 신호를 받아 정상으로 끝났다 |
| stderr | 코드 1로 끝나는 이유. 사용자가 고칠 수 있는 것은 이유만, 나머지는 오류의 위치까지 |

| 종료 코드 | 상황 |
|---|---|
| 0 | `SIGINT`, `SIGTERM`, `SIGHUP`, `SIGBREAK`를 받고 10초 안에 모두 닫음 |
| 1 | 인자나 설정이 틀림, 포트를 열 수 없음, lease를 잃음, 닫는 단계가 실패함, 10초 안에 닫지 못함, 그 밖의 시작 오류 |

`startHub({ root, transport?, onWaiting?, onLost?, signal?, log?, protect?, leaseMs? })`는 요청을 받을 수 있을 때 `{ port, engine, works, kick(), close() }`로 풀린다.

| 항목 | 약속 |
|---|---|
| `transport` | 없으면 `ChannelTransport`로 세션의 bridge를 `/session`으로 받는다. 시험이 가짜를 넣을 때만 쓴다 |
| `onWaiting()` | 다른 Hub를 기다리기 시작할 때 한 번 |
| `onLost(error)` | lease를 잃었을 때 한 번. 부른 쪽이 `close()`를 부르고 프로세스를 끝내야 한다 |
| `signal` | 뜨기 전에 취소하면 lease를 내려놓고 거부한다 |
| `log` | `ServerDeps.log`. 없으면 기록하지 않는다 |
| `protect(dir)` | 토큰이 든 `<운영 폴더>/.run`을 다른 계정이 읽지 못하게 한다. `main.ts`가 `protectFolder`를 넘긴다. 실패하면 기록만 남기고 뜬다 |
| `leaseMs` | 기본값 15000. 시험만 줄인다. 갱신 간격은 이 값의 1/3이다 |
| `close()` | 여러 번 불러도 한 번만 닫는다. 한 단계가 실패해도 나머지를 모두 하고, 실패가 있었으면 그 오류(여러 건이면 `AggregateError`)로 거부한다. 전체 시간의 한도는 `main.ts`가 둔다 |

`Loop({ renew, tick, housekeep, onLost, log, renewMs? })`는 만들면 바로 되풀이를 시작한다. `tick()`은 하던 것이 있으면 같은 promise를 돌려줘야 한다. `kick()`은 바로 `tick`을 부르고, `stop()`은 멈춘 뒤 하던 정리 작업이 끝나면 풀린다.

## HTTP 공통 규칙

원본은 `apps/hub/src/api/boundary.ts`(받을지 정하는 표)와 `server.ts`(`buildServer`)다. `buildServer(deps)`는 Fastify 서버를 만들기만 하고 열지 않는다.

### 받는 요청

본문을 읽기 전에 Host, Origin, 로그인의 순서로 확인하고, 처음 틀린 것으로 거절한다.

| 경로 | Host | Origin | 로그인 |
|---|---|---|---|
| `POST /api/auth/login` | 웹 주소 | 필수 | 없음 |
| 그 밖의 `/api`, `/api/*`, `/ws` | 웹 주소 | `GET`, `HEAD`가 아닌 요청과 `/ws`는 필수. 읽기는 있으면 확인 | 필수 |
| `/internal/*` | `127.0.0.1:<요청이 들어온 포트>` | 있으면 거절. `X-Forwarded-*`, `Forwarded`, `Sec-Fetch-Site` 헤더가 있어도 거절(403) | 없음 |
| `/session`(WebSocket), `/hooks/*` | `/internal/*`과 같음 | `/internal/*`과 같음 | 업무 토큰. `Authorization: Bearer <토큰>`이며 `/session`은 `bridge`, `/hooks/*`는 `hook` 토큰만. 틀리면 401 `업무 토큰이 필요합니다` |
| 나머지 | | | 모두 404 |

- 웹 주소는 설정의 `web.origins`다. Origin은 그 값과 글자 그대로 같아야 하고, Host는 그 값의 이름과 포트여야 한다(대소문자는 구분하지 않는다). Host와 Origin은 **같은** 웹 주소의 것이어야 한다. 한 주소의 화면이 다른 주소로 부르면 403이다.
- `Expect` 헤더가 있는 요청도 같은 표를 먼저 거친다. `100-continue`는 표를 통과한 뒤에만 `100 Continue`를 보내고, 다른 값은 417이다. 거절한 연결은 닫는다.
- Host나 Origin이 두 번 오면 거절한다. 읽기에서도 `Origin: null`은 거절한다.
- 경로는 적힌 글자 그대로 본다. `/%61pi/me`, `//api/me`, `/API/me`, 주소 전체를 적은 요청은 "나머지"다. 표에 없는 경로는 코드에 등록돼 있어도 404다.
- 로그인하지 않으면 있는 `/api/` 경로와 없는 경로, 읽을 수 없는 경로(`/api/%zz`)의 답이 모두 같다(401).
- WebSocket 연결 요청(upgrade)도 같은 표를 거친다. 표를 통과해도 `/ws`나 `/session`이 아니면 404이고 연결되지 않는다. `/ws`를 보통 요청으로 부르면 로그인했을 때 404다.

| 함수 | 결과 |
|---|---|
| `checkRequest(req, { settings, auth, tokens })` | `{ ok: true, session?, work? }`(`work`는 토큰의 업무 id) 또는 `{ ok: false, status: 401 \| 403 \| 404, error }`. `req`는 `http.IncomingMessage`에서 `method`, `url`, `rawHeaders`, `socket`만 쓴다 |
| `hostAllowed(req, hosts)`, `originAllowed(req, origins, required)`, `sessionOf(req, auth)` | 위 검사를 하나씩 한다 |
| `clientIp(req)` | 연결한 쪽이 `127.0.0.1`이면 `X-Forwarded-For`의 마지막 값(IP일 때만), 아니면 연결한 쪽의 주소. 로그인 시도 제한이 쓴다 |
| `sessionCookie(value, maxAgeSec)` | `Set-Cookie`의 값 |

### 본문과 응답

- 본문은 `application/json`만, 1 MiB까지 받는다. 모르는 키가 있으면 거절한다. `/hooks/*`는 8 MiB, `/hooks/usage`는 4 MiB까지이고 모르는 키를 버린다.
- 모든 응답에 `X-Content-Type-Options: nosniff`와 `Cache-Control: no-store`가 있다. 예외는 서버를 닫는 동안 이미 열려 있던 연결로 온 요청에 Fastify가 보내는 503이다.
- 서버를 닫기 시작하면 2초 안에 끝난 요청은 답을 받고, 그때까지 끝나지 않은 연결은 답 없이 끊는다. 다 보내지 않은 요청, 아무것도 보내지 않은 연결, 내려받는 중인 산출물도 같다.
- 오류의 본문은 `{ "error": "<이유>", "problems"?: [{ "path", "message" }] }`다. 받은 값과 모르는 키의 이름은 옮기지 않는다.

| 상태 | 뜻 |
|---|---|
| 400 | JSON이 아니거나 형식이 틀림, 업무 정의가 틀림(`InvalidDefinition`). 틀린 곳은 `problems` |
| 401 | 로그인하지 않았거나 기한이 지남, 로그인 정보가 틀림, 업무 토큰이 없거나 폐기됨 |
| 403 | 받지 않는 Host나 Origin |
| 404 | 없는 주소나 대상(`NotFound`) |
| 408, 431 | 요청을 60초 안에 다 보내지 않음, 헤더가 너무 큼 |
| 409 | 지금 할 수 없음(`Refused`), 다른 곳에서 먼저 저장함(`VersionConflict`), 이 버전이 다룰 수 없는 단계(`UnsupportedStep`). 이유를 그대로 보여 준다 |
| 417 | 모르는 `Expect` 값 |
| 413, 415 | 본문이 위의 한도를 넘음, `application/json`이 아님 |
| 429 | 로그인 시도가 많음. `Retry-After`(초) |
| 500 | 내부 오류. 요청 번호만 알려 주고 자세한 내용은 로그에 그 번호(`reqId`)와 함께 남긴다 |
| 503 | lease를 잃음(`LeaseLostError`), 준비되지 않음(`/internal/ready`). `deps.lost()`가 참이면 위의 표를 통과한 모든 요청과 `/ws`가 503이고 연결을 닫는다 |

로그는 `deps.log`로 받은 곳에 JSON 한 줄씩 쓰고, 주지 않으면 남기지 않는다. 요청마다 요청 번호, 방식, 질의를 뺀 경로, 상태 코드, 걸린 시간을 남기고, 헤더, 쿠키, 본문, 질의는 남기지 않는다. `/hooks/*`의 성공한 요청은 도구마다 오므로 남기지 않고, 토큰이 틀린 거절은 되풀이되면 한 번만 남긴다. 오류는 `stack`과 원인의 `stack`만 남긴다.

### 주소

| 요청 | 본문 | 성공 | 거절 |
|---|---|---|---|
| `POST /api/auth/login` | `{ name(1~100자), password(1~1024자), code(숫자 6자리) }` | 204와 `Set-Cookie: __Host-hub=<값>; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=<남은 초>` | 형식이 틀리면 400(시도로 세지 않음), 정보가 틀리면 401, 막혔으면 429 |
| `GET /internal/health` | | 200 `{ "ok": true }`. 프로세스가 요청에 답할 수 있다는 뜻이다 | |
| `GET /internal/ready` | | 200 `{ "ok": true }` | 503과 `problems`. Runner가 답하지 않으면 `path`가 `runner`다. DB를 읽을 수 없으면 500, lease를 잃었으면 503이다 |
| `GET /internal/sessions` | | 200 `{ missing }`. 토큰이 없거나 맞지 않아 세션을 열 수 없는 활성 업무의 수. 어느 업무인지는 Hub의 기록에만 남긴다 | |

`/session`과 `/hooks/*`는 아래 "Claude 세션"에 있다.

### API

원본은 `apps/hub/src/api/works.ts`, `runs.ts`이고, 본문과 응답의 모양은 `packages/protocol/src/api.ts`의 zod 스키마다. 이 파일은 zod와 타입만 가져와 화면도 `@hub/protocol/api`로 쓸 수 있다. 응답의 상태 이름은 새 버전이 더 쓸 수 있어 글자로 정했다.

- 모두 로그인이 필요하고, 위 "HTTP 공통 규칙"의 오류를 쓴다. 아래 "거절"은 그 요청에서 주로 나는 것이다.
- 본문이 없는 `POST`는 본문을 생략하거나 `{}`를 보낸다. `application/json`이라고 하고 빈 본문을 보내면 400이다.
- 영구 삭제한 업무와 그 아래의 것(실행, 단계, 산출물, 승인, 메시지, 버전)은 어느 주소에서 어느 id로 불러도 404이고(남은 파일을 지우는 `DELETE ?permanent=true`는 예외), 목록에 나오지 않는다. `:id`, `:v`가 없는 것이어도 404다.
- 상태를 바꾼 요청만 답하기 전에 `deps.kick()`을 부른다. 거절한 요청, `validate`, 로그인, 로그아웃, 반영되지 않은 승인 판정(`applied: false`)은 부르지 않는다.
- 업무의 `id`와 프로젝트의 `id`는 100자까지다.
- 저장해 둔 정의를 쓸 수 없어서 `resume`, `restore`, `revert`, 실행 시작, 복제, 승인 판정이 안 되면 400이 아니라 409와 이유, `problems`다. `activate`만 400이다.
- 업무는 등록한 프로젝트의 것이어야 한다. `Works`가 저장하는 트랜잭션에서 확인하며, 아니면 409다.

| 요청 | 본문 | 성공 | 거절 |
|---|---|---|---|
| `GET /api/me` | | 200 `{ name, expiresAt }` | |
| `POST /api/auth/logout` | 없음 | 204. 이 로그인만 끊고 `Set-Cookie`(`Max-Age=0`)로 쿠키를 지운다 | |
| `GET /api/snapshot` | | 200 `{ projects, works, runs, approvals, moreRuns, moreApprovals, seq }`. 한 읽기 트랜잭션에서 읽는다. `works`는 휴지통 포함. `runs`는 끝나지 않은 실행과 업무마다 마지막 실행이며, 일하거나 기다리는 것, 대기(`queued`), 끝난 것의 순서이고 그 안에서는 새 것부터다. `approvals`는 대기 중인 것을 새 것부터 준다. 둘 다 500개까지이고 더 있으면 각각 `moreRuns`, `moreApprovals`가 `true`다. `seq`는 마지막 이벤트 번호. `works[].session`과 `approvals[].tool`은 아래 "세션에 관한 값" | |
| `GET /api/projects` | | 200 `{ projects: [{ id, name }] }` | |
| `POST /api/projects` | `{ id(영문, 숫자, `_`, `-`, 영문이나 숫자로 시작), name(1~100자) }` | 201, 본문 없음. 이벤트 `projects.created` | 이미 있으면 409 |
| `GET /api/works` | | 200 `{ works }`. 우선순위 높은 것부터, 같으면 id 순 | |
| `POST /api/works` | `{ yaml, files? }` | 201 `{ workId, version: 1 }`. 초안이다 | 정의가 틀리면 400, 쓴 적 있는 id거나 등록되지 않은 `project`면 409 |
| `GET /api/works/:id` | | 200 `{ work, yaml, files }`(현재 버전) | 버전 폴더가 없거나 바뀌었으면 409(업무와 버전을 알린다) |
| `PUT /api/works/:id/definition` | `{ baseVersion, yaml, files? }` | 200 `{ workId, version }` | 400(위와 같음), 등록되지 않은 `project`, 다른 곳에서 먼저 저장함, 보관이나 휴지통이면 409 |
| `POST /api/works/:id/validate` | `{ yaml, files? }` | 200 `{ problems, activation }`. 저장하지 않는다. `problems`는 저장할 수 없는 것(주소의 id와 다른 `id`, 등록되지 않은 `project` 포함), `activation`은 실행할 수 없는 것. 아직 없는 id도 받는다 | |
| `PATCH /api/works/:id` | `{ priority(정수) }` | 204. 이벤트 `works.priority` | |
| `POST /api/works/:id/duplicate` | `{ id, name }` | 201 `{ workId, version: 1 }`. 현재 버전의 정의에서 `id`, `name`만 바꾼 초안. 주석은 남는다 | 새 `id`, `name`이 틀리면 400, 쓴 적 있는 id거나 등록되지 않은 `project`면 409. 현재 버전의 정의를 쓸 수 없으면 409와 `problems` |
| `POST /api/works/:id/activate` | 없음 | 204 | 검사에 걸리면 400과 `problems`, 할 수 없는 상태면 409 |
| `POST /api/works/:id/pause` | 없음 | 204 | `active`가 아니면 409 |
| `POST /api/works/:id/resume` | 없음 | 204 | `paused`가 아니면 409, 검사에 걸리면 409와 `problems` |
| `POST /api/works/:id/archive` | 없음 | 204 | 끝나지 않은 실행이 있으면 409 |
| `POST /api/works/:id/restore` | 없음 | 204. 보관이면 검사를 거쳐 `active`, 휴지통이면 지우기 전 상태 | 그 밖의 상태면 409, 검사에 걸리면 409와 `problems` |
| `GET /api/works/:id/delete-impact` | | 200 `{ openRuns, records, waiting: [{ id, name }] }`. 끝나지 않은 실행 수, 영구 삭제해도 남는 외부 반영 기록 수, `work_done`으로 이 업무를 기다리는 업무 | |
| `DELETE /api/works/:id` | 질의 `permanent`(`true`, `false`) | 204(휴지통) | 초안이나 보관이 아니거나 기다리는 업무가 있으면 409. 모르는 질의는 400 |
| `DELETE /api/works/:id?permanent=true` | | 200 `{ remaining: [{ path, reason }] }`. 지우지 못한 것이 있으면 영구 삭제한 뒤에도 다시 부를 수 있다 | 휴지통에 없거나 스크립트가 돌 수 있으면 409. 모두 지운 뒤에는 404 |
| `GET /api/works/:id/versions` | | 200 `{ versions: [{ version, current }] }`. 새 것부터 | |
| `GET /api/works/:id/versions/:v` | | 200 `{ version, yaml, files }` | 버전 폴더가 없거나 바뀌었으면 409(업무와 버전을 알린다) |
| `POST /api/works/:id/versions/:v/revert` | `{ baseVersion }` | 200 `{ workId, version }` | `PUT`과 같되, 되돌릴 버전의 정의를 쓸 수 없으면 400이 아니라 409와 `problems` |
| `POST /api/works/:id/runs` | `{ request?(1~10000자) }`와 헤더 `Idempotency-Key`(1~100자) | 201 `{ runId }`. 같은 키로 다시 보내면 실행은 하나이고 답이 같다 | 키가 없으면 400. `active`가 아니거나 키를 다른 업무나 요청에 썼으면 409 |
| `GET /api/runs/:id` | | 200 `{ run, steps, jobs, artifacts, approvals, messages, events, moreEvents }`. 이벤트는 마지막 200개를 오래된 것부터 주고, 더 있으면 `moreEvents: true`. 메시지는 본문까지 주고, 토큰 사용량은 `usage`다(아래 "세션에 관한 값"). 작업의 명령과 서버의 파일 경로 필드는 없다(이벤트와 단계 결과의 글에는 있을 수 있다). `artifacts[].name`은 산출물 파일 이름이고 정의를 읽을 수 없으면 단계 id | |
| `POST /api/works/:id/messages` | `{ text(1~10,000자) }`와 헤더 `Idempotency-Key`(1~100자) | 202 `{ messageId }`: 끝나지 않은 실행의 메모로 받았다. 201 `{ runId }`: 이 글을 요청으로 새 실행을 만들었다. 같은 키로 다시 보내면 처음의 답이다 | 키가 없으면 400. `active`가 아니거나, `agent` 단계가 없거나, 키를 다른 업무나 글에 썼으면 409 |
| `POST /api/runs/:id/cancel` | 없음 | 204 | 끝난 실행이면 409 |
| `POST /api/runs/:id/resume` | 없음 | 204 | `needs_check`나 `waiting_limit`가 아니면 409 |
| `POST /api/steps/:id/resolve` | `{ outcome: succeeded \| failed }` | 204 | 확정할 수 없으면 409와 이유(Runner가 답한 것 포함) |
| `POST /api/approvals/:id/decision` | `{ verdict: approve \| changes \| reject, reason?, artifactHash }` | 200 `{ applied, state }`. `by`는 로그인한 사용자, `via`는 `web`으로 Hub가 정한다. 이미 판정했으면 `applied: false`와 그 상태, 해시가 다르면 `applied: false`, `invalidated`이고 새 승인이 생긴다 | `by`, `via`를 넣으면 400. 반려나 수정 요청에 사유가 없으면 409 |
| `POST /api/approvals/:id/decision` (`kind`가 `decision`인 질문) | `{ answer(1자 이상) }` | 200 `{ applied, state }`. 이미 답했거나 무효면 `applied: false` | 선택지에 없는 답, 10,000자를 넘는 답이면 409 |
| `POST /api/approvals/:id/decision` (`kind`가 `tool`인 도구 승인) | `{ behavior: allow \| deny }` | 200 `{ applied, state, sent? }`. `sent: false`면 세션에 아직 전하지 못했고 같은 세션이 다시 붙으면 보낸다 | 물은 세션이 연결돼 있지 않거나, 취소를 알리는 중인데 `allow`면 409 |
| `GET /api/artifacts/:id` | | 200 파일. `Content-Type: application/octet-stream`, `Content-Length`, `Content-Disposition: attachment; filename="..."; filename*=UTF-8''...`, `Content-Security-Policy: sandbox`. 보내기 전에 해시를 확인하고 확인할 때 연 파일에서 보낸다. 그사이 사본을 바꿔치거나 지워도 안전하지만, 다른 프로그램이 같은 파일에 덮어쓰는 것은 알아내지 못한다 | 사본이 없거나 바뀌었으면 409 |
| `POST /api/messages/:id/resend` | 없음 | 204 | `unconfirmed`가 아니거나 보낼 수 없으면 409 |

#### 세션에 관한 값

| 항목 | 값 |
|---|---|
| `works[].session` | `{ state }`. `offline`, `checking`, `no_channel`, `connected`. 세션을 쓰지 않거나 아직 켜지 않은 업무는 `null` |
| `approvals[].tool` | 도구 승인만. `{ name, description, input, truncated, source, agent, sent }`. `source`는 `main`, `subagent`, `unknown`이고 `agent`는 서브에이전트의 이름이나 `null`. `truncated`면 줄였거나 가린 것이 있다. 세션이 보낸 글이므로 화면은 글자로만 보여 준다 |
| `approvals[].question` | 실행 상세의 질문만. `{ question, options }`. 답은 `reason` |
| `messages[]` | `{ id, stepId, kind, direction, state, sentAt, body, nextRunId, undelivered }`. `nextRunId`는 보내기 전에 끝난 메모를 요청으로 넘겨받은 실행, `undelivered`는 세션에도 다음 실행에도 전하지 못한 메모 |
| `usage` | `{ main, subagents, other, partial }`. 앞의 셋은 `{ input, output, cacheRead, cacheCreation }`(토큰 수). 받은 기록이 없으면 `null`이며 0이 아니라 "알 수 없음"이다. 이 실행의 `agent` 단계에서 쓴 것만 들어 있다 |

### 실시간 이벤트 (`/ws`)

원본은 `apps/hub/src/api/events.ts`이고, 메시지의 모양은 `packages/protocol/src/api.ts`의 `streamMessageSchema`다.

`GET /ws?after=<seq>`로 WebSocket을 연다. Hub가 보내기만 하고, 받은 메시지는 읽지 않고 버린다.

| 메시지 | 뜻 |
|---|---|
| `{ "type": "event", seq, event, workId, runId, payload, at }` | 이벤트 1건. `event`는 이름, `at`은 시각(epoch 밀리초). `workId`, `runId`, `payload`는 없으면 `null`이다. 영구 삭제한 업무의 것은 `payload`가 항상 `null`이고 나머지는 그대로다. 삭제했는지는 보낼 때 본다 |
| `{ "type": "reset" }` | 이어서 보낼 수 없다. snapshot을 다시 읽어야 한다. 그 뒤로는 지금부터 생기는 이벤트를 보낸다 |

| `after` | 처음 보내는 것 |
|---|---|
| 없음 | 지금부터 생기는 이벤트 |
| 마지막 번호까지 10,000건 이하 | `after` 다음 번호부터 모두 |
| 10,000건보다 많이 밀림 | `reset`과 지금부터 생기는 이벤트 |
| 마지막 번호보다 큼(DB를 백업으로 되돌림) | `reset`과 지금부터 생기는 이벤트 |

- `seq` 순서로 보내고 한 연결에서 빠지거나 겹치지 않는다. 화면은 snapshot의 `seq`나 마지막으로 받은 `seq`를 `after`로 준다. `reset` 뒤에 읽은 snapshot의 `seq`보다 작거나 같은 이벤트는 이미 반영된 것이므로 버린다.
- DB를 되돌린 뒤 새 이벤트가 `after`를 넘을 만큼 쌓였으면 되돌린 것을 알아내지 못한다. DB를 되돌렸으면 화면을 새로 고쳐야 한다.
- 받는 쪽이 읽지 않아 보낼 것이 1 MiB쯤 쌓이면 멈추고, 다 나가면 DB에서 이어 읽는다.

연결 전의 거절은 HTTP로 답하고 연결을 닫는다. 본문과 헤더는 "본문과 응답"과 같다.

| 상태 | 상황 |
|---|---|
| 401, 403, 404 | "받는 요청"의 표. 로그인하지 않으면 질의가 틀려도 401이다 |
| 400 | `after`가 숫자가 아니거나 두 개, 모르는 질의, WebSocket 연결 요청의 형식이 틀림 |
| 405 | `GET`이 아님 |
| 500 | 내부 오류. 요청 번호만 알려 준다 |
| 503과 `Retry-After: 30` | 연결이 이미 20개이거나 Hub를 닫는 중이거나 lease를 잃음 |

| 닫기 코드 | 상황 | 화면이 할 일 |
|---|---|---|
| 4401 (`SIGNED_OUT_CODE`) | 열려 있는 동안 로그아웃했거나 로그인 기한이 지남. 로그아웃은 바로, 기한은 다음 이벤트를 보내기 전이나 30초 확인 때 끊는다 | 로그인 화면 |
| 1001 | Hub를 닫음 | 마지막 `seq`로 다시 연결 |
| 1009 | 1 KiB보다 큰 메시지를 보냄 | |
| 1011 | 이벤트를 읽거나 보내다 오류. 이유는 로그에 있다 | 마지막 `seq`로 다시 연결 |
| 1006 (닫기 코드 없이 끊김) | 위의 표로 연결을 거절함(401, 503 포함), 30초마다 보내는 ping에 다음 확인까지 답하지 않음, 끊겠다고 알린 뒤 2초 안에 답하지 않음, 네트워크가 끊기거나 Hub가 꺼짐 | 아래 순서 |

브라우저의 화면은 거절한 HTTP 상태를 볼 수 없고 모두 1006으로 보인다. 그래서 1006이거나 연결하지 못했으면 바로 다시 연결하지 않고 아래 순서를 따른다. 그러지 않으면 로그인 기한이 지난 화면이 끝없이 다시 연결한다.

1. `GET /api/me`를 먼저 부른다.
2. 401이면 로그인 화면으로 간다.
3. 200이거나 답이 없으면 기다렸다가 마지막 `seq`로 다시 연결한다. 실패할 때마다 기다리는 시간을 늘린다.

끊겠다고 알린 뒤 2초 안에 답이 없으면 연결을 없앤다. 연결과 거절은 로그에 남기지 않고 내부 오류만 남긴다.

`attachEvents(app, deps)`는 `{ notify(), dropSession(sessionId), close() }`를 돌려준다. `buildServer`가 `notify`를 `deps.ctx.onCommit`에 걸고, 로그아웃 경로에서 `dropSession`을, Fastify의 `preClose`에서 `close`를 부른다. 그래서 `deps.ctx`는 엔진, 업무, 로그인이 쓰는 것과 같은 객체여야 한다. `notify`는 동기 함수이고 보낼 연결을 적어 두기만 한다.

## 내부 인터페이스 (`@hub/protocol`)

`JobRunner`는 `RunnerClient`(아래 "IPC")가, `SessionTransport`는 `ChannelTransport`(`apps/hub/src/session/channel.ts`)가 구현한다. 원본은 `packages/protocol/src/ports.ts`, `states.ts`다. 테스트는 `apps/hub/test/fakes.ts`의 `FakeClock`, `FakeRunner`, `FakeTransport`를 쓴다. 연결은 [interface-diagram.md](interface-diagram.md)에 있다.

| 인터페이스 | 메서드 | 약속 |
|---|---|---|
| `Clock` | `now(): number` | 엔진이 시각을 받는 곳 |
| `JobRunner` | `start(spec)`, `query(jobId)`, `kill(jobId)` | `start`는 같은 `jobId`로 두 번 불러도 한 번만 실행. `command`는 인자 배열. 세 요청은 Runner에 닿지 못했거나, Runner가 거절했거나, 답을 읽을 수 없을 때 거부하며, 응답이 없어도 제한 시간 안에 반드시 끝난다. 엔진은 거부를 모두 같게 다룬다. 프로그램을 시작하지 못한 것은 `query`가 `exited`, `exitCode: null`, `outputTail`의 이유로 알린다. `exited`의 값은 `{ exitCode, timedOut, outputExceeded, outputTail, logPath }`이고, 출력이 `maxOutputBytes`를 넘었으면 `outputExceeded: true`다 |
| `SessionTransport` | `send(workId, msg)`, `answerPermission(workId, requestId, behavior)`, `status(workId)`, `sessionKey(workId)` | `send`는 전송까지만 보장하고 5초 안에 반드시 끝난다(`ChannelTransport`는 4초). `answerPermission`은 도구 승인의 판정(`allow`, `deny`)을 보낸다. `status`는 `offline`, `connected` 둘뿐이며 확인 메시지에 `ack`가 온 세션만 `connected`다. `sessionKey`는 `<instanceId>:<sessionId>`이고, 바뀌면 새로 연 세션이다 |

상태 이름: `RunStatus`, `StepStatus`, `WorkStatus`, `MessageState`, `ApprovalState`, `EffectState`, `SessionState`(`offline`, `checking`, `no_channel`, `connected`)

메시지의 종류(`MessageKind`): Hub가 보내는 `instruction`, `continue`, `cancel`, `note`, `answer`, `nudge`, `probe`와 세션이 보내는 `reply`

## Claude 세션

Claude Code 세션 하나가 업무 하나를 맡는다. 세션이 띄운 bridge 프로세스가 Hub의 `/session`에 WebSocket으로 붙고, 세션의 hook과 사용량은 `/hooks/*`로 온다. 규격의 원본은 `packages/protocol/src/session.ts`, bridge는 `apps/bridge/src/`, Hub 쪽은 `apps/hub/src/session/`과 `api/session.ts`다.

### 세션 여는 명령

`scripts/start-work.ps1 <업무 id> -Root <운영 폴더> [-New]`, `scripts/start-work.ps1 -All -Root <운영 폴더>`. 실제 일은 `apps/bridge/src/start-work.ts`가 한다. 사용법은 [user-manual.md](user-manual.md)의 "업무 세션"에 있다.

| 항목 | 내용 |
|---|---|
| 종료 코드 | 업무 하나면 `claude`의 종료 코드, 열지 못했으면 1. `-All`은 모두 열었거나 열 것이 없으면 0, 하나라도 실패했거나 토큰이 없는 업무가 있으면 1 |
| Hub에 묻기 | `<운영 폴더>/config/settings.yaml`의 `hub.port`로 `GET /hooks/launch`. `-All`은 `GET /internal/sessions`도 |
| 한 창만 | 업무마다 `\\.\pipe\hub-work-<해시>`를 열어 둔다. 이미 열려 있으면 다시 열지 않는다 |
| 만드는 것 | 작업 폴더 `<workspaceRoot>/<workId>/`와 그 안의 `.claude/settings.local.json`(플러그인), `.run/<workId>/settings.json`, `.run/<workId>/prompt.md`(`config/common-prompt.md`의 사본). 사용자 설정(`~/.claude`)에는 플러그인을 찾을 위치 `hub-local`이 더해진다 |
| `claude`의 인자 | `--name`, `--session-id` 또는 `--resume`, `--model`, `--permission-mode auto`, `--append-system-prompt-file`, `--settings`, `--agents`(`config/subagents/*.md`를 JSON으로), `--setting-sources project,local`, `--tools`, `--no-chrome`, `--system-prompt-snapshot off`, `--channels plugin:hub-bridge@hub-local` |
| 내장 도구 | `--tools`에 `Agent`, `Bash`, `Read`, `Edit`, `Write`, `Glob`, `Grep`, `WebSearch`, `WebFetch`, `TaskStop`, `ToolSearch`를 적는다. 실제 세션의 메인에는 `WebFetch`가 없다. 내장 `web-fetch` 서브에이전트가 대신한다 |

토큰은 `claude`의 인자와 설정 파일에 넣지 않는다. hook 토큰은 환경 변수로, bridge 토큰은 파일의 위치(`WORK_TOKEN_FILE`)만 넘긴다. bridge는 연결할 때마다 토큰 파일을 새로 읽지만 hook 토큰은 창을 열 때의 것 그대로다. 그래서 hook 토큰이 바뀌면 창을 새로 열어야 한다. 값과 이유는 아래 "설정과 스크립트의 근거"에 있다.

### 업무 토큰

| 항목 | 값 |
|---|---|
| 파일 | `<운영 폴더>/.run/<workId>/bridge.token`, `hook.token`. 무작위 32바이트의 16진수 |
| DB | `work_tokens`에 sha256과 종류(`bridge`, `hook`)만 |
| 만드는 때 | `agent` 단계가 있는 업무를 켤 때. Hub가 뜰 때도 없거나 맞지 않으면 다시 만든다 |
| 끝나는 때 | 보관하거나 휴지통에 넣을 때. 일시정지 동안에는 그대로다. 다시 켜면 새 토큰이라 전에 연 창은 4403으로 거절된다 |

### bridge 도구

Claude가 보는 이름은 `mcp__plugin_hub-bridge_bridge__<도구>`(`BRIDGE_TOOL_PREFIX`)다.

| 도구 | 입력 | Hub의 처리 |
|---|---|---|
| `ack` | `message_id` | 받은 메시지의 확인. `Engine.ack`. 확인 메시지(`probe`)면 세션이 `connected`가 된다 |
| `reply` | `message_id`, `text` | 메모나 상태 물음에 대한 답. `Engine.reply` |
| `request_decision` | `run_id`, `step_id`, `question`, `options[]` | 사용자에게 질문. 답은 Hub에서만 받아 `answer` 메시지로 보낸다. `Engine.askDecision` |
| `complete_step` | `run_id`, `step_id`, `outputs[]`, `summary` | `Engine.completeStep` |
| `fail_step` | `run_id`, `step_id`, `reason` | `Engine.failStep` |

세션이 쓴 글(`text`, `question`, `options`, `outputs`, `summary`, `reason`)은 저장하기 전에 비밀값을 `[가림]`으로 바꾼다. 가려서 선택지가 같아지면 질문을 거절한다.

입력이 틀렸거나 Hub가 거부하면 도구의 결과가 오류(`isError`)이고 이유가 글로 온다. 채널 메시지는 `content`와 `meta`(`message_id`, `kind`, 있으면 `run_id`, `step_id`)로 온다.

bridge는 MCP의 stdout에 규격 밖의 것을 쓰지 않는다. 기록은 `.run/<workId>/bridge.log`에 남기며 512 KB가 되면 `.1`로 넘긴다. 토큰과 메시지의 내용은 적지 않는다. stdin이 닫히면 끝난다.

### `/session` WebSocket

규격 번호는 `SESSION_PROTOCOL` = 1이다. 메시지는 JSON 하나이고 1 MiB까지다. 모르는 키는 버린다. 연 세션은 그때의 bridge를 계속 쓰므로 새 Hub도 이전 bridge와 이어져야 하기 때문이다.

| 방향 | 메시지 |
|---|---|
| bridge → Hub | `{ type: "hello", protocol, instanceId, sessionId, windowId, pid, negotiated, hookTokenHash }`. 연결하고 처음 보낸다. `hookTokenHash`는 창을 열 때 받은 `HUB_HOOK_TOKEN`의 SHA-256(16진수)이다. 토큰은 보내지 않는다 |
| | `{ type: "call", id, tool, args }`. 다시 연결하면 같은 `id`로 다시 보낸다. Hub는 업무마다 최근 1,000개의 답을 기억해 두 번 처리하지 않는다 |
| | `{ type: "permission_request", id, requestId, toolName, description, inputPreview }` |
| Hub → bridge | `{ type: "result", id, ok, text }` |
| | `{ type: "message", content, meta }`. 채널로 그대로 넘긴다 |
| | `{ type: "verdict", requestId, behavior }`. `allow`, `deny` |

| 닫기 코드 (`SESSION_CLOSE`) | 상황 | bridge가 하는 일 |
|---|---|---|
| 4400 `unreadable` | 읽을 수 없거나 순서가 틀린 메시지 | 30초 뒤 다시 연결 |
| 4401 `revoked` | 토큰이 더는 통하지 않음 | 토큰 파일을 다시 읽고 연결 |
| 4403 `outdated` | `hookTokenHash`가 이 업무에서 지금 통하는 hook 토큰의 것이 아니거나 없음. 연결된 동안 바뀌어도 닫는다. 이유(`이 창의 토큰이 바뀌었습니다. 창을 닫고 다시 여세요`)를 함께 보낸다 | 다시 연결하지 않는다. 도구 요청마다 창을 닫고 다시 열어야 한다고 답하고 `bridge.log`에 `window_outdated`를 남긴다 |
| 4408 `noHello` | `hello`를 보내지 않음 | 다시 연결 |
| 4409 `taken` | 다른 세션이 이 업무를 맡고 있음 | 기다리던 도구 요청에 거절로 답하고 다시 연결해 본다 |
| 4410 `replaced` | 같은 bridge의 새 연결로 바뀜 | 새 연결을 쓴다 |
| 4426 `protocol` | Hub가 모르는 규격 번호 | 위와 같이 답하고 30초 뒤 다시 연결 |
| 1001, 1009, 1011 | Hub가 꺼짐, 1 MiB를 넘은 메시지, 내부 오류 | 다시 연결 |

- 연결이 끊기면 bridge는 0.25초부터 3초까지 늘려 가며 다시 연결한다. 답을 받지 못한 도구 요청은 60초까지 가지고 있다가 다시 보낸다.
- Hub는 10초마다 ping을 보내고 두 번 답이 없으면 끊는다.
- Hub를 닫는 중이면 연결 요청에 503으로 답한다.
- Claude와 협상한 MCP 개정판이 `2026-07-28` 이상이면 채널을 쓸 수 없으므로 bridge는 Hub에 연결하지 않는다.

### hook (`POST /hooks/<이벤트>`)

`Authorization: Bearer <hook 토큰>`과 `X-Hub-Window: <HUB_WINDOW_ID>` 헤더가 있어야 한다. 본문은 Claude Code가 보내는 JSON이고 `hookInputSchema`의 항목만 읽는다. 200과 `{}`로 답한다. 200이 아니면 Claude는 하던 대로 계속한다.

| 이벤트 | 방식 | Hub의 처리 |
|---|---|---|
| `SessionStart`, `SessionEnd` | 명령(`session-hook.ts`). Claude Code의 제한 15초, 스스로 두는 제한 4초 | 세션 id를 고치거나 `offline`으로 바꾼다 |
| `PreToolUse` | HTTP, 5초 | 도구의 시작을 기록한다. `ack`하지 않은 `cancel`이 있으면 `permissionDecision: "deny"`로 막는다. bridge 도구와 `ToolSearch`는 막지 않는다 |
| `PostToolUse`, `PostToolUseFailure` | HTTP, 5초 | 도구의 끝을 기록한다. 터미널에서 허용한 도구 승인을 닫는다 |
| `PermissionRequest` | HTTP, 5초 | 도구 승인을 물은 것이 메인인지 서브에이전트인지 맞춘다. 판정하지 않는다 |
| `SubagentStart`, `SubagentStop` | HTTP, 5초 | 서브에이전트를 기록한다 |
| `Stop` | HTTP, 5초 | 보고 없이 끝난 턴이면 `{ decision: "block", reason }`으로 한 번 되묻는다. 서브에이전트의 것과 백그라운드 작업이 도는 동안의 것은 건너뛴다 |
| `StopFailure` | HTTP, 5초 | `rate_limit`이면 `waiting_limit`, 나머지는 `needs_check` |

| 코드 | 상황 |
|---|---|
| 400 | JSON이 아니거나 그 이벤트에 필요한 항목이 없음 |
| 401 | 토큰이 틀림. 본문을 받는 사이에 폐기한 것도 |
| 404 | 처리하지 않는 이벤트 |
| 413 | 8 MiB를 넘음 |

마지막으로 받아들인 bridge의 창에서 온 hook만 세션과 실행의 상태를 바꾼다. 다른 창의 것은 실행을 비워 기록만 한다. 명령 hook의 기록은 `.run/<workId>/session-hook.log`에 있다.

### 세션을 열 때 묻기 (`GET /hooks/launch`)

`hook` 토큰을 쓴다. 200 `{ workspace, sessionId, model, maxSubagents, state, agent, free }`. `sessionId`는 이어서 열 세션이나 `null`, `state`는 업무의 상태, `agent`는 지금 버전에 `agent` 단계가 있는지, `free`는 이 세션까지 넣어 더 열 수 있는 수다. 열 수 없으면 409 `{ error, reason }`이고 `reason`은 `open`(이미 열려 있음), `limit`(`maxOpenSessions`를 채움)이다.

### 토큰 사용량 (`POST /hooks/usage`)

`hook` 토큰과 창 헤더를 쓴다. 본문은 OTLP/HTTP의 JSON 로그이고 4 MiB까지다. `claude_code.api_request` 이벤트에서 토큰 수, 모델, `query_source`, 서브에이전트의 이름, 요청 id, 시각만 저장한다.

| 답 | 상황 | 보내는 쪽 |
|---|---|---|
| 200 `{}` | 모두 셌다. 같은 요청 id는 다시 와도 한 번만 센다 | |
| 200 `{ partialSuccess: { rejectedLogRecords, errorMessage } }` | 읽지 못한 기록이 있다 | 다시 보내지 않는다 |
| 400, 413 | 묶음을 읽을 수 없거나 너무 크다. 그 업무의 진행 중이거나 막 끝난 실행을 `partial`로 표시한다 | 버린다 |
| 503 | 저장하지 못했다 | 다시 보낸다 |

- 요청의 시각에 그 업무가 하던 `agent` 단계에 붙인다. 60초 안에 끝난 단계도 된다. 없으면 실행 없이 저장한다.
- `query_source`가 `repl_main_thread`나 `main`이면 메인, `subagent`나 `agent:`로 시작하면 서브에이전트, 나머지는 `other`다.
- 창마다 `event.sequence`가 이어지는지 본다. 빠진 번호가 있으면 `runs.usage_partial`을 1로 한다.

## IPC: Hub와 Runner

원본은 `packages/protocol/src/runner.ts`(규격), `apps/hub/src/runner/client.ts`(Hub 쪽), `apps/runner/src/server.ts`와 `main.ts`(Runner 쪽)다.

Windows named pipe 위의 HTTP/1.1이며 본문은 JSON(UTF-8)이다. 규격 번호는 `RUNNER_PROTOCOL` = 1이다.

| 항목 | 값 |
|---|---|
| 주소 | `runnerPipe(dataDir)`: `\\.\pipe\hub-runner-<해시>`. 해시는 데이터 폴더의 절대 경로를 소문자로 바꾸고 끝의 `\`를 뗀 글의 sha256 앞 16자리다 |
| 인증 | 모든 요청에 `Authorization: Bearer <토큰>`. 토큰은 `runnerTokenPath(dataDir)`(`<데이터 폴더>/runner/token`)에서 요청마다 읽고 앞뒤 공백을 뗀다 |
| 작업 폴더 | `jobDir(dataDir, jobId)`: `<데이터 폴더>/runner/jobs/<jobId>`. `jobId`는 `jobIdSchema`(영문, 숫자, `-`, 1~64자)이며 아니면 예외 |

| 요청 | 본문 | 200 응답 | `RunnerClient` |
|---|---|---|---|
| `GET /v1/health` | 없음 | `{ protocol, pid, running }` (`runnerHealthSchema`) | `health()` |
| `POST /v1/jobs/start` | `JobSpec` (`jobSpecSchema`. `command`는 1개 이상, `timeoutSec`와 `maxOutputBytes`는 양의 정수) | `{}` | `start(spec)` |
| `POST /v1/jobs/query` | `{ jobId }` | `JobReport` (`jobReportSchema`) | `query(jobId)` |
| `POST /v1/jobs/kill` | `{ jobId }` | `{}` | `kill(jobId)` |
| `POST /v1/shutdown` | 없음 | `{}`를 답한 뒤 Runner가 코드 0으로 끝난다 | 없음 |

- 200이 아닌 응답의 본문은 `{ "error": "이유" }`(`runnerErrorSchema`)다.
- 주소는 글자 그대로 비교한다. `shutdown`은 도는 작업이 없을 때만 받아들이며, 되찾은 작업도 도는 작업으로 센다. 저장하지 못해 메모리에만 있는 결과는 먼저 다시 저장해 보고, 그래도 남으면 거절한다. 받아들인 뒤에는 새 작업을 시작하지 않는다.
- 응답에 모르는 키가 있으면 버리고 받는다. `exited`의 `outputTail`은 `OUTPUT_TAIL_CHARS`(8000)자까지로 정한 값이며, `RunnerClient`는 길이를 검사하지 않는다.
- `new RunnerClient({ dataDir, timeoutMs? })`. `timeoutMs`(기본값 5000)는 연결부터 본문을 다 받을 때까지 전체에 건다. 요청마다 새 연결을 쓴다.

Runner의 실패 응답은 아래 순서로 검사한다.

| 코드 | 상황 | `error` |
|---|---|---|
| 401 | 토큰이 없거나 틀림. 다른 모든 검사보다 먼저 본다 | `토큰이 맞지 않습니다` |
| 503 | 시작하면서 남은 작업을 찾는 중이거나, `shutdown`을 받아들인 뒤 | `Runner가 아직 준비되지 않았습니다`, `Runner가 끝나는 중입니다` |
| 404 | 위 표에 없는 주소나 메서드 | `모르는 요청입니다` |
| 413 | 본문이 1 MiB를 넘음. `Content-Length`가 아니라 받은 바이트를 센다 | `본문이 1 MiB를 넘습니다` |
| 400 | 본문이 JSON이 아니거나 규격과 다름 | `본문이 JSON이 아닙니다`, `본문이 규격과 다릅니다: <항목 이름>`. 받은 값은 적지 않는다 |
| 409 | 도는 작업이나 끝내 저장하지 못한 결과가 있는데 `shutdown`을 요청 | `도는 작업이 <수>개 있습니다`, `저장하지 못한 작업 결과가 <수>개 있습니다. 데이터 폴더에 쓸 수 있는지 확인하세요` |
| 500 | `start`, `query`가 예외를 던짐. `unknown`으로 답하지 않는다. `runner.log`에도 남기며 같은 오류는 10분에 한 번만 적는다 | `Jobs`의 이유 그대로. 예상하지 못한 오류는 메시지에 환경 변수의 값이 들어갈 수 있어 종류만 적는다: `예상하지 못한 오류 [<이름> <코드>]` |

HTTP로 읽을 수 없는 요청은 Node가 직접 400으로 답하고 연결을 닫으며, 이때는 본문이 없다. 요청한 쪽이 본문을 다 보내기 전에 끊으면 답하지 않고 `runner.log`에도 남기지 않는다.

`RunnerClient`는 아래에서 거부한다. 메시지에는 토큰을 담지 않는다(Runner가 보낸 이유에 든 토큰은 `***`로 바꾼다).

| 상황 | 오류 메시지 |
|---|---|
| 토큰 파일이 없거나 읽을 수 없음, 비어 있음 | `Runner 토큰을 읽을 수 없습니다: ...`, `Runner 토큰이 비어 있습니다` |
| pipe에 연결할 수 없음, 응답이 도중에 끊김, 응답이 1 MiB를 넘음, 토큰에 헤더로 쓸 수 없는 글자가 있음 | `Runner와 통신할 수 없습니다: <원인>` |
| 제한 시간 안에 응답을 다 받지 못함 | `Runner가 <timeoutMs> ms 안에 답하지 않았습니다` |
| 200이 아닌 응답 | `Runner가 요청을 거부했습니다: <이유>`. 이유는 1000자까지이며, 본문을 읽을 수 없으면 `응답 코드 <번호>` |
| 200인데 JSON이 아니거나 규격과 다름 | `Runner의 응답을 읽을 수 없습니다: <경로>` |

### Runner 프로세스

`node apps/runner/src/main.ts <데이터 폴더>`. 폴더가 없으면 만든다. 상대 경로는 현재 폴더 기준이다.

1. pipe를 연다. 이미 열려 있으면 아무 파일도 건드리지 않고 끝난다.
2. 토큰을 준비한다. `runner/token`이 없거나, 비었거나, 형식(소문자 16진수 64자)이 틀리면 무작위 32바이트로 새로 만든다. 임시 파일에 쓰고 이름을 바꾼다. 있는데 읽을 수 없으면 새로 만들지 않고 실패한다.
3. `Jobs.recover()`를 기다린다. 그동안의 요청은 503이다.
4. stdout에 `Runner가 준비됐습니다: <데이터 폴더>` 한 줄을 출력하고 요청에 답한다. stdout에는 이 밖에 아무것도 쓰지 않는다.

| 상황 | 처리 |
|---|---|
| 같은 데이터 폴더의 Runner가 있음 | stderr에 `Runner를 시작할 수 없습니다: 이 데이터 폴더의 Runner가 이미 떠 있습니다: <폴더>`, 종료 코드 1 |
| 토큰을 준비할 수 없거나 `recover`가 실패 | stderr와 `runner/runner.log`에 이유, 종료 코드 1 |
| 데이터 폴더를 주지 않았거나 인자가 둘 이상 | stderr에 사용법, 종료 코드 1 |
| 준비된 뒤의 처리하지 못한 오류 | `runner.log`에 종류와 위치를 남기고 계속한다. 메시지는 적지 않는다 |

`startServer({ dataDir, jobs }): Promise<{ close() }>`가 1~3을 하고, 실패하면 pipe를 닫고 거부한다. `shutdown`을 받아들이면 스스로 닫히고, 남은 일이 없는 프로세스는 끝난다. `close()`는 도는 작업을 끝내지 않는다.

### pipe와 토큰 파일의 접근 권한

요청을 막는 것은 pipe의 권한이 아니라 **토큰**이다. 이 PC에서 잰 결과는 아래와 같다(Windows 11 10.0.26100, Node 24.15.0, libuv 1.51.0, 2026-12-26).

| 대상 | 잰 결과 |
|---|---|
| pipe의 DACL (`GetSecurityInfo`) | `(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;<만든 계정>)(A;;FR;;;WD)(A;;FR;;;AN)`. LocalSystem, 관리자, 만든 계정은 모든 권한, Everyone과 익명 계정은 읽기다. Windows의 기본값이며 Node는 더하거나 빼지 않는다 |
| 원격 접속 | 막지 않는다. 같은 PC에서 `\\localhost\pipe\...`와 `\\<PC 이름>\pipe\...`(파일 공유 경로)로 읽기와 쓰기 모두 열렸다. 다른 PC에서는 시험하지 않았다. 파일 공유가 방화벽에서 열려 있고 위 계정으로 인증하면 닿을 수 있다고 보아야 한다 |
| 토큰 파일 | 데이터 폴더의 권한을 그대로 물려받는다(`icacls`에서 모두 `(I)`). Runner는 권한을 바꾸지 않는다 |

- 위 권한대로면 다른 계정은 읽기로만 연결할 수 있어 요청을 보내지 못한다(다른 계정으로 시험하지는 않았다). 관리자와 같은 계정의 프로그램은 요청을 보낼 수 있고 토큰 파일도 읽을 수 있으므로 막지 못한다.
- pipe 이름은 데이터 폴더의 경로로 정해져 누구나 짐작할 수 있다. Runner가 꺼져 있는 동안 다른 프로그램이 같은 이름의 pipe를 먼저 열면, Hub가 보내는 토큰과 작업 내용(`JobSpec`, 환경 변수의 값 포함)을 받고 거짓 결과를 답할 수 있다. 그동안 진짜 Runner는 뜨지 못한다. Hub는 상대가 진짜 Runner인지 확인하지 않는다. 사용자가 1명인 PC라 지금은 막지 않는다(자체 결정).
- 토큰을 지키는 것은 데이터 폴더의 권한이다. 이 PC에서 `C:\` 바로 아래에 만든 폴더는 `Users`의 읽기와 `Authenticated Users`의 수정 권한을 물려받아, PC의 다른 계정도 토큰을 읽을 수 있다. 다른 계정이 있는 PC에서는 데이터 폴더의 권한을 줄여야 한다. 이를 해 주는 스크립트는 아직 없다.

## Runner의 명령 만들기 (`@hub/runner`)

원본은 `apps/runner/src/command.ts`다. 프로세스를 띄우지 않는 함수이며 `Jobs`(아래)가 부른다.

| 함수 | 결과 |
|---|---|
| `childEnv(base, extra)` | 프로그램에 줄 환경 변수 |
| `resolveProgram(name, env)` | 프로그램의 절대 경로. 못 찾으면 `undefined` |
| `buildLaunch(command, env)` | `{ file, args, verbatim }` 또는 `{ problem }`(이유). `verbatim`은 `spawn`의 `windowsVerbatimArguments` 값이다 |

- `childEnv`는 `base`에서 `PATH`, `PATHEXT`, `SystemRoot`, `SystemDrive`, `windir`, `COMSPEC`, `TEMP`, `TMP`, `USERPROFILE`, `USERNAME`, `HOMEDRIVE`, `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`, `ProgramData`, `ProgramFiles`, `ProgramFiles(x86)`, `NUMBER_OF_PROCESSORS`, `PROCESSOR_ARCHITECTURE`만 넘기고, `NoDefaultCurrentDirectoryInExePath=1`을 늘 더한 뒤 `extra`를 모두 더한다. 그래서 배치 파일이 작업 폴더의 파일을 실행하려면 `.\이름`으로 적어야 한다. 이름은 대소문자를 가리지 않으며 같은 이름은 `extra`가 이긴다.
- 이름에 `\`, `/`, `:`가 있으면 드라이브 문자나 `\\`로 시작하는 절대 경로일 때만 받는다. 드라이브 문자 뒤에 `:`이 더 있으면 받지 않는다(`echo.cmd::$DATA` 같은 스트림 표기). 없으면 `PATH`의 절대 경로 항목을 순서대로 본다. 빈 항목, 상대 경로, 현재 폴더는 보지 않고, 항목을 감싼 큰따옴표는 벗긴다.
- 이름에 확장자가 있으면 그 이름만 찾는다. 없으면 폴더마다 `PATHEXT`(없으면 `.COM;.EXE;.BAT;.CMD`) 순서로 붙여 본다. 폴더와 폴더를 가리키는 링크는 고르지 않는다.
- 있는지는 `lstat`으로 본다. 링크 모양의 항목은 `stat`이 실패해도 있는 것으로 본다. Microsoft Store 연결용 `python.exe`만 있으면 그것이 골라지며, 실패는 실행해야 드러난다.
- `.cmd`, `.bat`은 `<SystemRoot>\System32\cmd.exe /d /v:off /s /c "<명령>"`으로 실행한다. `<명령>`은 경로와 인자를 하나씩 큰따옴표로 감싸(끝의 `\`는 두 배) 공백으로 이은 것이고 `verbatim`은 `true`다. 그 밖의 프로그램은 인자 배열을 그대로 넘기며 `verbatim`은 `false`다.
- `problem`이 되는 경우: 프로그램을 찾지 못함, `.cmd`, `.bat`의 경로나 인자에 `"`, `%`, 줄바꿈, NUL이 있음, `.cmd`, `.bat`인데 `SystemRoot`가 없음.

`.cmd`, `.bat`의 알려진 한계:

- `cmd.exe`의 명령줄은 약 8191자까지다. 넘어도 `buildLaunch`는 거부하지 않으며, 실행하면 배치 파일이 돌지 않고 0이 아닌 코드로 끝난다.
- 위의 인용은 배치 파일이 인자를 받는 데까지만 지킨다. 배치 파일이 `%1`, `%~1`을 따옴표 없이 쓰거나 스스로 `setlocal enabledelayedexpansion`을 하면 인자의 글이 명령으로 해석될 수 있다.

## Runner의 작업 실행 (`@hub/runner`)

원본은 `apps/runner/src/jobs.ts`(실행), `store.ts`(파일), `processes.ts`(종료, 프로세스 조회), `recovery.ts`(다시 떴을 때)다. 동작은 [functional-spec.md](functional-spec.md)의 "스크립트 실행", 다시 떴을 때의 절차와 근거는 [process-spec.md](process-spec.md)의 "Runner가 죽었다가 다시 떴을 때"에 있다.

| 함수 | 약속 |
|---|---|
| `new Jobs({ dataDir, baseEnv? })` | `baseEnv`(기본값 `process.env`)는 `childEnv`로 걸러 프로그램에 넘긴다 |
| `recover(): Promise<void>` | 이전 Runner가 결과 없이 남긴 작업을 찾는다. 다른 함수보다 먼저 한 번 부른다. 부르기 전에 Runner가 pipe를 차지하고 있어야 한다. 그러지 않으면 아직 도는 다른 Runner의 작업을 남은 것으로 보고 끝낼 수 있다. `startServer`가 이 순서를 지킨다. 거부하면 요청에 답하면 안 된다: `프로세스 목록을 조회할 수 없습니다: <이유>`, `작업 폴더를`, `작업 결과를`, `작업 기록을` `읽을 수 없습니다 [코드]: <경로>` |
| `start(spec): void` | 도는 중이거나 끝난 작업이면 아무 일도 하지 않는다. `작업 폴더에 기록할 수 없습니다 [코드]: <폴더>`나 규격에 맞지 않는 `jobId`, `query`와 같은 읽기 오류로 예외가 나면 아무것도 실행하지 않은 것이며 다시 부를 수 있다. 이전 `result.json`, `output.log`를 지우지 못한 때도 같다 |
| `query(jobId): JobReport` | 도는 중이거나, 되찾은 작업의 프로그램이 남아 있으면 `running`. 끝났으면 `result.json`으로 답한다. `result.json`이 없거나 내용이 규격에 맞는 `exited`가 아니면 `unknown`. 있는데 읽을 수 없으면(다른 프로그램이 잠금 등) `작업 결과를 읽을 수 없습니다 [코드]: <경로>`로 예외 |
| `kill(jobId): void` | 종료를 요청하고 바로 돌아온다. 끝났는지는 `query`로 본다 |
| `running(): number` | 끝나지 않은 작업의 수. 되찾은 작업도 센다 |
| `saveUnsaved(): number` | 저장하지 못해 메모리에만 있는 결과를 다시 저장하고, 그래도 남은 수를 돌려준다. `shutdown`이 부른다 |
| `killTree(pid): Promise<void>` | `taskkill /PID <pid> /T /F`. 실패하면 거부하며 오류의 `code`가 taskkill의 종료 코드다. 128로 거부해도 본체는 끝났을 수 있다 |
| `findDescendants(roots): Promise<Map<Root, RunningProcess[]>>` | `Root`는 `{ pid, from, to, childrenUntil? }`이며 끝난 프로세스여도 된다. `from`~`to`는 그 프로세스가 시작했을 시각의 범위(ms)이고, 끝난 프로세스면 `childrenUntil`부터 생긴 직접 자식은 뺀다. 부르는 프로세스 자신은 넣지 않는다. root마다 남은 자신과 후손을 `{ pid, startedAt }`으로 위에서부터 돌려준다. 조회하지 못하면 거부한다 |
| `isAlive(pid): boolean` | 그 pid의 프로세스가 지금 있는지. 확인할 권한이 없으면 `true` |

작업 폴더 `<데이터 폴더>/runner/jobs/<jobId>/`의 파일:

| 파일 | 내용 |
|---|---|
| `job.json` | `{ command, cwd, env, timeoutSec, pid?, launchedAt?, startedAt?, lost? }`. `env`는 `JobSpec.env`의 이름만 담은 배열이다. `pid`와 `launchedAt`(띄우기 직전), `startedAt`(직후, ms)은 프로그램을 띄운 뒤에 더한다. `lost: true`는 다시 뜬 Runner가 남은 프로그램이 없음을 확인한 것이며 다시 찾지 않는다 |
| `output.log` | stdout과 stderr의 바이트 그대로. `maxOutputBytes`까지만 쓴다. 띄우지 못한 작업이면 비어 있다 |
| `result.json` | `exited`인 `JobReport`. 끝난 작업에만 있다 |

- `job.json`과 `result.json`은 같은 폴더의 `<이름>.tmp`에 쓰고 디스크에 내린 뒤 이름을 바꾼다.
- `outputTail`은 `output.log`의 끝 24,003바이트만 읽어 만든다. UTF-8로 읽고, 맞지 않으면 UTF-8과 `euc-kr` 중 읽지 못한 글자가 적은 쪽을 쓴다(같으면 UTF-8). 앞뒤에서 잘린 글자는 빼고 서로게이트 쌍을 나누지 않는다. 이유가 있으면(실패, 종료 코드 9009) 마지막 줄에 붙이며 그것까지 8000자 이하다.
- 종료 코드가 `null`이고 두 표시가 모두 `false`면 `kill`했거나 `outputTail`의 이유로 실패한 것이다.
- `<데이터 폴더>/runner/runner.log`에는 결과를 저장하지 못한 일과, `taskkill`이 실패한 일(작업마다 첫 번째와 12번째마다), 다시 뜬 Runner가 남은 프로그램을 찾거나 끝내지 못한 일을 `<시각> <내용>` 한 줄로 더한다. 환경 변수의 값은 적지 않는다.
- `euc-kr`로 읽을 때의 한계: 완성형 2,350자에 없는 한글(`똠`, `펲` 등)은 깨진다. `output.log`에는 원래 바이트가 있다.

## DB (`@hub/hub`)

SQLite 파일 하나를 쓴다. 원본은 `apps/hub/src/db/`다.

| 함수 | 동작 |
|---|---|
| `openDb(file)` | DB를 열고 아래 "설정과 스크립트의 근거"의 pragma를 건다. 파일이 없으면 만들고, 폴더가 없으면 오류다. WAL 전환이 5초 안에 되지 않으면 `SQLITE_BUSY` 오류다 |
| `migrate(db, dir?, now?)` | `dir`(기본값 `db/migrations`)의 `.sql`을 이름순으로 적용하고 새로 적용한 파일 이름을 돌려준다. `now`(기본값 현재 시각)가 `applied_at`이 된다 |
| `appendEvent(db, { type, workId?, runId?, payload? }, now)` | 이벤트 1건을 넣고 `seq`를 돌려준다. `payload`는 JSON 문자열로 저장한다 |
| `eventsAfter(db, seq, limit = 1000)` | `seq`보다 큰 이벤트를 순서대로 돌려준다. 행의 키는 컬럼 이름 그대로다(`work_id`, `run_id`, `created_at`, `payload`는 문자열) |
| `visibleEventsAfter(db, seq, limit)` | 위와 같은 행을 한 건씩 읽는다. 영구 삭제한 업무의 `payload`는 `null`이다. 도는 동안 같은 연결로 쓸 수 없다 |
| `lastSeq(db)` | 마지막 이벤트 번호. 없으면 0 |

### lease와 상태 전이

동작과 전이 표는 [process-spec.md](process-spec.md)에 있다. `Ctx`는 `{ db, lease, clock, onCommit? }`(`onCommit`은 `writeTx`가 커밋한 뒤 부른다), `Lease`는 `{ holder, epoch }`다.

거절은 `NotFound`(대상이 없음)와 `Refused`(지금 상태에서 할 수 없음)를 던지고(`errors.ts`), 둘의 `message`는 사용자에게 보여 줄 수 있다. 아래 표의 `Error`는 내부 오류다. `ForbiddenTransition`은 `Refused`를 상속한다.

| 함수 | 결과와 오류 |
|---|---|
| `acquireLease(db, holder, ttlMs, now)` | `Lease`, 다른 holder의 lease가 유효하면 `null` |
| `renewLease(db, lease, ttlMs, now)` | 잃었으면 `LeaseLostError` |
| `leaseHeld(db, now)` | 만료 전인 lease가 있는지. `leases` 테이블이 없으면 `false`. 쓰지 않는다 |
| `releaseLease(db, lease, now)` | 내 lease면 바로 만료시킨다. 다른 holder가 가져갔으면 아무것도 하지 않는다 |
| `writeTx(ctx, fn)` | `fn`의 반환값. lease를 잃었으면 `LeaseLostError`. `fn`이 async 함수면 부르지 않고 `TypeError`, promise를 돌려주면 되돌리고 `TypeError` |
| `assertLease(ctx)` | 쓰지 않고 확인만 한다. 잃었으면 `LeaseLostError` |
| `transition(ctx, kind, id, to, why?)` | `kind`는 `run`, `step`, `work`, `message`, `approval`, `effect`(`id`는 `effects.key`), `session`(`id`는 업무 id). 허용하지 않는 전이는 `ForbiddenTransition`, 대상이 없거나 `writeTx` 밖이면 `Error` |

`transition`은 `<kind>.status` 이벤트(`payload`: `{ id, from, to, reason, data }`)를 남긴다.

### 설정과 운영 폴더의 경로 (`config.ts`)

`loadSettings(root)`는 `<root>/config/settings.yaml`을 읽는다. 적지 않은 키는 기본값이다. 파일이 없거나, 모르는 키나 틀린 값이 있으면 파일과 키, 이유를 모두 적은 `Refused`를 던진다. 저장소의 `config/settings.yaml`은 기본값과 설명을 적은 예시이며 운영 폴더로 복사해 쓴다. 키와 근거는 아래 "설정과 스크립트의 근거"에 있다.

`hubPaths(root)`는 `{ db, artifacts, versions, works, run, dataDir, jobs }`를 절대 경로로 돌려준다. `dataDir`은 `<root>/data`, `db`는 `data/hub.db`, `artifacts`와 `versions`는 `data/` 아래, `works`는 `<root>/works`, `run`은 `<root>/.run`(업무 토큰과 세션의 설정, 기록), `jobs`는 `dataDir`에서 `@hub/protocol`의 `jobDir`로 만든 `data/runner/jobs`다. 이 경로들은 설정으로 바꿀 수 없다. 작업 공간은 운영 폴더 밖이라 여기에 없고 설정의 `workspaceRoot`다.

### 로그인 (`auth/`)

규칙은 [functional-spec.md](functional-spec.md)의 "로그인"에 있다.

| 함수 | 결과와 오류 |
|---|---|
| `hashPassword(password)` | `$argon2id$v=19$m=65536,t=3,p=4$<salt>$<hash>` |
| `verifyPassword(password, hash)` | 맞는지. 해시를 읽을 수 없으면 `Error` |
| `totpCode(secret, step)` | 6자리 코드. `step`은 초를 30으로 나눈 몫 |
| `matchTotp(secret, code, nowMs, lastStep)` | 맞는 코드의 칸(앞뒤 1칸, `lastStep`보다 뒤), 없으면 `undefined` |
| `newEnrolment(name)` | `{ otpauthUrl, secret }`(base32). 저장하지 않는다 |
| `new Auth(ctx).createUser(name, password, secret, code, signal?)`, `resetUser(...)` | 저장하면 끝. 이름, 비밀번호, 코드가 맞지 않으면 `Refused`, 다시 정할 사용자가 없으면 `NotFound`, 저장하기 전에 `signal`이 취소되면 그 이유를 던진다 |
| `Auth.checkName(name, 'create' \| 'reset')` | 저장할 수 없는 이름이면 `Refused`나 `NotFound` |
| `Auth.login({ name, password, code, ip })` | `{ ok: true, cookie, expiresAt }` 또는 `{ ok: false, reason: 'invalid' \| 'limited', retryAfterSec? }` |
| `Auth.check(cookie)` | `{ userId, name, sessionId, expiresAt }` 또는 `undefined` |
| `Auth.logout(sessionId)` | 그 세션을 끊는다 |
| `Auth.deleteEnded()` | 기한이 지났거나 끊은 세션의 행을 지운다. 이벤트는 남는다 |

명령 `node apps/hub/src/auth/create-user.ts <운영 폴더> [--reset]`의 종료 코드는 성공 0, 거절 1, 인자가 틀리면 2, 취소 130이다. 비밀번호는 인자나 표준 입력의 파이프로 받지 않고, 틀린 인자를 다시 출력하지 않는다.

### 업무 관리와 산출물 사본

기능 설명은 [functional-spec.md](functional-spec.md)에 있다.

| 함수 | 결과와 오류 |
|---|---|
| `new Works(ctx, { works, versions, workspaces, jobs }, artifacts, commit?)` | `workspaces`는 `<workId>/` 폴더를 담는 폴더. `jobs`는 Runner의 작업 폴더들이 든 `<데이터 폴더>/runner/jobs`이며 영구 삭제만 쓴다. `commit(dir, message, exclude)`은 promise를 돌려주는 커밋 단계이며 기본값은 git, 테스트가 바꿔 넣는다 |
| `create(yaml, files)` | `{ workId, version: 1 }`. `InvalidDefinition`(`problems`), 쓴 적 있는 ID면 `Refused` |
| `update(workId, baseVersion, yaml, files)` | 새 버전 번호. `VersionConflict`, `InvalidDefinition` |
| `revert(workId, version, baseVersion)` | 새 버전 번호. 없는 버전이면 `NotFound`, 버전 폴더가 바뀌었으면 `Refused` |
| `activate(workId)` | `Problem[]`. 비어 있으면 `active`로 바꿨다 |
| `setStatus(workId, to)` | `to`는 `active`, `paused`, `archived`, `trashed`. `active`의 검사 실패는 `InvalidDefinition` |
| `restore(workId)` | 휴지통의 업무는 지우기 전 상태로, 보관한 업무는 검사를 거쳐 `active`로. 그 밖에는 `Refused` |
| `resume(workId)` | 일시정지한 업무를 켠다. 아니면 `Refused` |
| `setPriority(workId, priority)` | 이벤트 `works.priority` |
| `list()`, `summary(workId)` | 영구 삭제하지 않은 업무의 요약(`Work`). 휴지통 포함 |
| `versions(workId)`, `read(workId, version)` | 버전 목록, 저장한 그대로의 `{ yaml, files }`. 정의를 해석하지 않는다. 없는 버전은 `NotFound`, 폴더가 바뀌었으면 `Refused` |
| `validate(yaml, files)` | `{ problems, activation }`. 저장하지 않는다 |
| `copyOf(workId, id, name)` | 현재 버전에서 `id`, `name`만 바꾼 `{ yaml, files }` |
| `waitingFor(workId)` | `work_done`으로 이 업무를 기다리는, 휴지통에 없는 업무 |
| `projects()`, `createProject({ id, name })` | 있는 id면 `Refused`. `create`, `update`, `revert`는 등록하지 않은 프로젝트면 `Refused`이고 `validate`는 `problems`(`project`)로 알린다 |
| `definitionIdProblem(yaml, workId)`, `assertNotPurged(workId)`, `assertPurgeable(workId)` | API가 쓰는 검사. 첫째는 문제 목록 |
| `purge(workId)` | promise. `{ remaining: { path, reason }[] }`. 비어 있으면 모두 지웠다. 휴지통에 없거나 스크립트가 아직 돌 수 있으면 `Refused`이고 아무것도 지우지 않는다. 지우는 사이에 lease를 잃으면 `LeaseLostError` |
| `purgeExpired()` | promise. 휴지통에서 30일이 지난 업무와 파일이 남은 업무를 지운다. 거절된 업무는 건너뛴다. 다른 오류는 모두 본 뒤 던진다(여러 건이면 `AggregateError`) |
| `reconcile()` | promise. 업무 폴더를 현재 버전과 맞추고 커밋한다. Hub가 뜰 때 한 번 부른다. 죽은 git이 남긴 잠금은 30초가 지났으면 지우고 다시 한다. 그래도 커밋에 실패하면 업무 없는 `works.git_failed`를 남긴다. 거부되지 않는다 |
| `stop()` | promise. 하던 영구 삭제와 커밋이 끝나면 풀린다. git의 잠금이 오래되기를 기다리던 커밋은 바로 그만두고 `works.git_failed`를 남긴다. 도는 `purgeExpired`는 다음 업무로 넘어가지 않는다. 거부되지 않는다 |
| `settled()` | promise. 뒤에서 하던 `works/` 복사와 커밋이, 기다리는 동안 더해진 것까지 끝나면 풀린다. 거부되지 않는다 |
| `versionDir(workId, version)` | 버전 폴더의 절대 경로 |
| `new ArtifactStore(dir)` | `put(src)` → `{ sha256, size, path }`(파일을 1 MiB씩 읽으므로 2 GiB가 넘어도 된다), `verify(sha256)` → 사본이 있고 내용이 같은지, `remove(sha256)`, `pathOf(sha256)` |
| `resolveInside(base, rel)` | `base` 안의 절대 경로. 밖, 특수 이름, 밖을 가리키는 링크면 `Error` |

`purge`를 뺀 모든 함수는 영구 삭제한 업무를 `NotFound`로 거부한다. 없는 업무도 `NotFound`다. `update`는 보관하거나 삭제한 업무면, `setStatus`는 허용하지 않는 전이, 진행 중인 실행이 있는 업무의 보관, 기다리는 업무가 있는 업무의 휴지통이면 `Refused`다. 업무 `id`는 100자까지다. `@hub/protocol`의 `waitsFor(yaml, workId)`, `renameDefinition(yaml, id, name)`이 정의를 읽고 바꾼다. 이벤트는 `works.created`, `works.updated`(`{ version }`), `works.purged`, `works.copy_failed`(`{ message }`, 업무 폴더 쓰기 실패), `works.git_failed`(`{ message }`), `works.purge_failed`(`{ path, message }`, 스크립트가 아직 돌 수 있으면 `path`는 그 작업 폴더. 업무마다 같은 `path`와 `message`는 한 번만)다. `create`, `update`, `revert`는 DB와 버전 폴더까지 저장하고 돌아오며 `works/` 복사와 커밋은 기다리지 않는다.

### 실행 엔진

처리 순서는 [process-spec.md](process-spec.md)의 "실행 흐름"에 있다.

`new Engine({ ctx, works, artifacts, runner, transport, workspaceRoot, interpreters?, limits?, onRunError?, stopMs? })`. `workspaceRoot`는 `Works`의 `workspaces`와 같은 폴더여야 한다. `interpreters`를 넘기면 아래 기본값을 모두 대신한다. `limits`는 `{ maxActiveSessions, ackTimeoutSec }`(기본값 2, 120)이다. `onRunError(id, error)`는 실행(남은 작업을 정리하던 중이면 작업) 하나를 진행하지 못할 때마다 바로 불리고, 있으면 `tick`은 그 오류로 거부하지 않는다. `stopMs`(기본값 5000)는 멈추라고 한 일을 기다리는 상한이다.

| 함수 | 결과와 오류 |
|---|---|
| `startRun(workId, { request?, requestId })` | 실행 id. 같은 `requestId`로 다시 부르면 처음 만든 실행 id. 없는 업무면 `NotFound`, 활성 업무가 아니거나 `requestId`를 다른 업무나 `request`에 썼으면 `Refused`, 저장한 정의를 읽을 수 없으면 `InvalidDefinition` |
| `tick()` | 할 일이 없고 시작한 입력 복사도 끝날 때까지 진행한다. 그 전에 다시 부르면 바로 한 번 더 보고 같은 promise를 돌려준다. 진행하지 못한 실행이 있으면 `onRunError`가 없을 때 그 오류(여러 건이면 `AggregateError`). 이 버전이 다룰 수 없는 정의, 단계, 상태는 오류가 아니라 `needs_check`가 된다. lease를 잃었으면 `LeaseLostError` |
| `stop()` | 하던 복사를 멈추고 진행 중인 `tick`을 끝낸다. `stopMs`까지만 기다린다. 그 뒤의 `tick`은 아무것도 시작하지 않는다. 끝나지 않아 두고 가는 일을 `{ runId, doing }[]`로 돌려준다(`doing`은 단계의 종류, `입력 복사`, `준비나 정리`). 모두 끝났으면 빈 배열이다. 거부되지 않는다 |
| `cancelRun(runId, reason)` | 없는 실행이면 `NotFound`, 끝난 실행이면 `ForbiddenTransition`, lease를 잃었으면 `LeaseLostError`. Runner에 닿지 못한 것은 오류가 아니다 |
| `resolveStep(stepId, 'succeeded' \| 'failed')` | `Promise<void>`. `needs_check`가 아니거나, 산출물이 없거나, 승인 단계나 저장을 시도하지 않은 `action` 단계를 `succeeded`로 확정하면 `Refused`. 없는 단계면 `NotFound`. 성공으로 확정하다 산출물을 읽거나 보관하지 못하면(파일이 잠김, 디스크 부족 등) 이유가 든 `StoreError`(`Refused`를 상속)이며 단계와 실행은 그대로여서 고친 뒤 다시 확정할 수 있다. `failed`는 정의를 읽을 수 없어도 되고, `succeeded`는 읽을 수 없으면 그 이유가 든 `Refused`. 작업이 있는 단계의 `succeeded`는 Runner의 답이 `running`이나 `exited`이거나 연결 오류여도 `Refused`. lease를 잃었으면 `LeaseLostError` |
| `resumeRun(runId)` | 없음. `needs_check`나 `waiting_limit`인 실행을 멈춘 자리에서 다시 진행하게 한다. 다른 상태이거나, 지시를 만든 기록이 없는 `agent` 단계면 `Refused`. 없는 실행이면 `NotFound` |
| `decide(approvalId, { verdict, reason?, artifactHash, by, via: 'web' })` | `{ applied, state }`. `state`는 `approved`, `changes_requested`, `rejected`, `invalidated`. 받을 수 없는 판정이면 한국어 이유가 든 `Refused`, 없는 승인이면 `NotFound`. 규칙은 [process-spec.md](process-spec.md)의 "`approval` 단계" |
| `artifactHash([{ name, sha256 }])` | 이름순으로 정렬한 JSON의 sha256(`approvals/approvals.ts`) |
| `effectKey({ runId, stepKey, target, sha256 })` | 외부 반영의 고유 키. 네 값의 JSON 배열(`effects/publish.ts`) |
| `nextVersionName(existing, name)` | `existing`에 없는 이름. `name`이 없으면 그대로 |
| `publishFile(ctx, { runId, stepId, stepKey, target, dir, name, sha256, source })` | `{ state: 'done', path }` 또는 `{ state: 'failed' \| 'needs_check', reason }`. 승인은 확인하지 않는다. 단계와 실행이 `running`일 때만 저장한다. lease를 잃었으면 `LeaseLostError` |
| `instruct(workId, { text, requestId })` | 사용자의 지시. 끝나지 않은 실행이 있으면 메모로 넣고 `{ messageId }`, 없으면 새 실행을 만들고 `{ runId }`. 같은 `requestId`면 처음의 답. 활성 업무가 아니거나, `agent` 단계가 없거나, 다른 지시에 쓴 `requestId`면 `Refused` |
| `ack(workId, messageId)` | `ToolResult`. 아래 "지시와 보고" |
| `completeStep(workId, { runId, stepId, outputs, summary })` | `ToolResult` |
| `failStep(workId, { runId, stepId, reason })` | `ToolResult` |
| `reply(workId, { messageId, text })` | `ToolResult`. 같은 메시지에 같은 답이 또 오면 하나만 남긴다 |
| `askDecision(workId, { callId, runId, stepId, question, options })` | `ToolResult`. 같은 `callId`면 질문은 하나다 |
| `answerDecision(approvalId, answer, { user })` | `{ applied, state }`. 받을 수 없는 답이면 `Refused` |
| `turnEnded(workId)`, `turnFailed(workId, error)` | 턴의 끝. 앞의 것은 되물을 글이 있으면 `{ ask }`, 없으면 `{}`. 서브에이전트의 것과 백그라운드 작업이 남은 `Stop`은 부르는 쪽이 거른다 |
| `toolsBlocked(workId)` | 세션이 bridge 도구 외의 도구를 쓰면 안 되는 이유. 없으면 `undefined`. `ack`하지 않은 `cancel`이 있을 때다 |
| `resend(messageId)` | 없음. 다시 보낼 수 없으면 이유가 든 `Refused`, 없는 메시지면 `NotFound` |
| `sessionChanged(workId)` | 없음. 실행 상태만 맞춘다. 모르는 업무면 아무것도 하지 않는다 |
| `readySteps(def, latest)`, `rewind(def, latest, retryStep)` | 시작할 수 있는 단계, 새 시도가 필요한 단계의 id. `latest`는 단계마다 가장 최근 시도 |

| 이벤트 | `payload` |
|---|---|
| `runs.created` | `{ version }` |
| `runs.prepared` | `{ inputs: [{ id, path, files: [{ path, size, sha256 }], skipped }] }` |
| `runs.rewound` | `{ retryStep, steps }` |
| `approvals.created` | `{ id, stepId, artifactHash }` |
| `approval.status` | `{ id, from, to, reason }`. 상태 전이 이벤트 |
| `effects.planned` | `{ key, path }`. 저장할 경로를 정하거나 바꿀 때마다 |
| `effect.status` | `{ id, from, to, reason }`. 상태 전이 이벤트. `id`는 `effects.key` |
| `jobs.status` | `{ id, state, exitCode }`. `state`는 `running`, `exited`, `unknown`이며 `running`에는 `exitCode`가 없다. `unknown` 뒤의 `running`은 다시 시작한 것이 아니라 다시 지켜보는 것이다 |
| `runner.unreachable` | `{ jobId, message }`. 연결이 끊긴 동안 작업마다 한 번 |
| `runner.reachable` | `{ jobId }`. 끊겼던 작업의 연결이 돌아왔을 때. 시작 요청이 받아들여져 돌아온 것이면 `jobs.status`(`running`)도 함께 남긴다 |
| `messages.send_failed` | `{ id, message }`. `transport.send`가 실패했을 때 |
| `messages.replied` | `{ id, messageId }`. 세션이 `reply`로 답했을 때. 내용은 넣지 않는다 |
| `messages.report_asked` | `{ id, stepId }`. 보고 없이 끝난 턴에 되물었을 때 |
| `approvals.created`(질문, 도구 승인) | `{ id, stepId, kind }`. `kind`는 `decision`, `tool` |
| `approvals.updated` | `{ id }`. 도구 승인을 누가 물었는지 뒤늦게 알았을 때 |
| `approvals.send_failed` | `{ id }`. 도구 승인의 판정을 세션에 보내지 못했을 때 |
| `session.status` | `{ id, from, to, reason }`. 상태 전이 이벤트. `id`는 업무 id |
| `sessions.channel_missing` | `{ id }`. 확인 메시지에 기한 안에 `ack`가 없을 때. `id`는 메시지 |
| `sessions.window_missing` | `{}`. hook에 창 id가 없을 때. 업무마다 한 번 |
| `sessions.usage_unchecked` | `{ reason }`. 사용량이 빠졌을 수 있을 때. `window`(창 id가 없음), `sequence`(이벤트 번호가 없음), `unreadable`(읽을 수 없음). 업무와 이유마다 한 번 |
| `tools.started`, `tools.ended`, `subagents.started`, `subagents.ended` | `{ id }`. `tool_calls`, `subagent_runs`의 id. 내용은 넣지 않는다 |
| `works.token_failed` | `{ message }`. Hub가 뜰 때 업무 토큰을 준비하지 못했을 때 |

### 지시와 보고

`agent` 단계 하나에 지시 메시지 1건을 보낸다. 원본은 `apps/hub/src/engine/steps/agent.ts`, 상태의 흐름은 [process-spec.md](process-spec.md)의 "`agent` 단계"에 있다.

`transport.send(workId, { messageId, kind, runId?, stepId?, body })`로 나간다. `stepId`는 `steps.id`라 다시 할 때마다 다르고, `messageId`는 메시지마다 새로 만든다. 지시(`instruction`)의 `body`는 한국어 글이며 아래를 담는다. 값이 없는 항목은 뺀다.

| 항목 | 내용 |
|---|---|
| 식별 | `run_id`, `step_id`, 실행 폴더와 그 안의 `in`, `templates`의 절대 경로 |
| 목표 | 단계의 `goal` |
| 이번 실행의 요청 | `startRun`의 `request` |
| 사용자의 수정 요청 | 이 단계를 `onReject.retryStep`으로 둔 승인 단계의 아직 열린 수정 요청(`approvals.reason`). 줄이지 않는다(받을 때 10,000자까지). 승인 단계 여러 곳의 요청이 열려 있으면 `[승인 단계 id]`를 붙여 모두 적는다 |
| 지난 실패 | `steps.feedback`. 10,000자까지. 넘으면 가운데를 뺀다 |
| 만들 산출물 | `out/<output>`의 절대 경로. `output`이 없으면 "없음" |
| 지난 시도의 파일 | `in/previous/<output>`의 절대 경로. 완료로 받은 산출물의 사본인지, 실패한 시도가 남긴 파일(완료로 받은 것이 아님)인지 제목에 적는다. 둘 다 없으면 뺀다 |
| 앞 단계의 결과 | 산출물이 보관된 성공한 단계마다 id와 `out/`의 절대 경로 |
| 업무 지침 | 실행이 시작할 때 버전의 `instructions.md` 전체 |
| 보고 | 끝나면 `complete_step`, 할 수 없으면 `fail_step`. 외부에 반영하지 않는다 |

다른 종류의 메시지: `continue`의 본문은 [process-spec.md](process-spec.md)의 "이어서 진행"에 있다. `cancel`, `note`, `answer`, `nudge`, `probe`는 `ack`만 받으면 `done`이 되고, 세션은 앞의 일을 계속한다(`cancel`은 멈춘다).

`ack`, `reply`, `askDecision`, `completeStep`, `failStep`은 `ToolResult`를 돌려준다. `{ ok: true }` 또는 `{ ok: false, error }`이고 `error`는 한국어 이유다. 잘못된 요청이나, 이 버전이 정의나 메시지 상태를 읽을 수 없는 경우에는 예외를 던지지 않으며, 거부하면 아무것도 바뀌지 않는다. lease를 잃었으면 `LeaseLostError`를 던진다. 글자가 아닌 id, 빠진 인자 같은 형식 오류의 이유는 항상 "요청의 형식이 맞지 않습니다"다. 실행이 끝났으면 이유는 "이미 끝난 실행입니다 (상태)"다. `workId`는 호출하는 쪽이 토큰으로 확인한 업무여야 한다.

| 요청 | 받는다 | 거부한다 |
|---|---|---|
| `ack` | `sent`, `unconfirmed`. 이미 `acked`, `done`이면 쓰지 않고 `ok` | 모르는 id, 다른 업무의 메시지, `cancelled`(끝난 실행), `queued`, 형식 오류 |
| `completeStep` | 진행 중인 최근 시도이고 `output` 파일이 비어 있지 않을 때. 이미 성공한 단계면 쓰지 않고 `ok` | 모르는 단계, 다른 업무의 단계, 지난 시도, 끝난 실행, 아직 보내지 않은 지시, 산출물이 없거나 비었거나 보관할 수 없음, 형식 오류 |
| `failStep` | 진행 중인 최근 시도. 이미 실패한 단계면 쓰지 않고 `ok` | 위와 같음(산출물은 보지 않는다). 성공한 단계 |

- 진행 중이란 단계가 `running`이고 실행이 `running`이나 `waiting_session`인 것이다. 한도나 확인으로 멈춘(`waiting_limit`, `needs_check`) 단계의 늦은 보고도 받는다. 질문의 답을 기다리는(`waiting_input`) 동안의 보고는 거부한다.
- 완료하면 `steps.result`에 `{ summary, reportedOutputs, artifact }`를 저장한다. `reportedOutputs`는 보고에 적힌 `outputs`를 기록만 한 것이다. 받을지는 정의의 `output`으로 정하고 `outputs`의 경로는 읽지 않는다. `artifact`는 실제로 받은 산출물 `{ name, sha256 }`이며 `output`이 없는 단계에는 없다.
- 실패하면 `steps.result`에 `{ reason }`을 저장하고, 되돌아간 단계의 `feedback`에도 넣는다. 이벤트의 이유는 정해진 글(`세션이 할 수 없다고 보고했습니다`)이다. 이벤트는 영구 삭제로도 지울 수 없기 때문이다.
- `reason`과 `summary`는 10,000자, `outputs`는 100개와 항목마다 1,000자까지 저장한다. 넘으면 뒤를 자르고 끝에 `[N자 생략]`, `[N개 생략]`을 적으며, 이 표시도 한도에 든다. 글자 수는 JavaScript 문자열 길이(UTF-16)다.

### 스크립트 규격

`script`와 `check` 단계의 `run` 파일이 지켜야 하는 약속이다.

| 항목 | 값 |
|---|---|
| 명령 | `[...interpreters[확장자], <버전 폴더>/scripts/<run>]`. 확장자는 대소문자를 구분하지 않는다. 다른 인자는 없다 |
| 작업 폴더 | 실행 폴더 `<workspaceRoot>/<workId>/runs/<runId>/` |
| `HUB_IN` | 입력 사본. `<HUB_IN>/<입력 id>/` |
| `HUB_OUT` | 산출물을 쓰는 폴더. 단계의 `output`은 이 폴더 기준이며, 이 실행의 앞 단계가 만든 파일도 여기에 있다 |
| `HUB_TEMPLATES` | 양식 사본. 양식이 없으면 빈 폴더 |
| 성공 | 종료 코드 0. `output`이 있으면 비어 있지 않은 파일도 있어야 한다 |
| 실패 | 그 밖의 종료 코드, `timeoutSec` 초과, 출력이 `maxOutputBytes`를 넘음(종료 코드가 0이어도) |

- `JobSpec.env`에는 위 세 변수만 넣는다. 경로는 모두 절대 경로다.
- 단계를 시작하기 전에 `output` 파일을 지운다. 다른 파일은 지난 시도의 것이 남아 있을 수 있다.
- `.ps1`은 스크립트를 중단시키는 오류나 `exit <번호>`가 있어야 0이 아닌 코드로 끝난다. 첫 줄에 `$ErrorActionPreference = 'Stop'`을 두는 것이 안전하다.

### 마이그레이션

- 파일 하나와 그 `schema_migrations(name, sha256, applied_at)` 행이 한 트랜잭션이다. 도중에 실패하면 그 파일은 흔적이 남지 않고, 앞 파일은 적용된 채 남는다.
- 파일에 `BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`로 시작하는 문장이 있으면 그 파일은 실행하지 않고 거부한다(오류에 파일 이름과 단어를 적는다). 트리거의 `BEGIN ... END`와 주석, 문자열, 따옴표 이름 속의 단어는 받는다. 실행 뒤 트랜잭션이 끝나 있어도 적용 기록을 남기지 않는다.
- `sha256`은 `CRLF`를 `LF`로 바꾼 내용으로 계산한다. 적용한 파일의 내용이 다르면 `이미 적용한 마이그레이션 파일이 바뀌었습니다: <이름>` 오류다.
- 적용 기록에는 있고 폴더에는 없는 파일은 오류가 아니다. 직전 버전의 Hub가 새 DB에서 동작해야 한다.
- 새 파일은 추가만 한다. `DROP`, `RENAME`을 쓰지 않는다(자동 테스트가 검사한다).

### 테이블 (`0001_init.sql`)

id는 앱이 만드는 `TEXT`, 시각은 epoch 밀리초 `INTEGER`, JSON은 `TEXT` 컬럼이다. 상태와 종류 컬럼에는 `CHECK`가 없다. 외래 키는 따라 지우지 않는다(`ON DELETE CASCADE` 없음). 토큰과 세션 비밀값은 해시만 저장한다. `users.totp_secret`은 코드를 검증할 때 원문이 필요해 원문으로 둔다.

| 테이블 | 컬럼 | 키와 참조 |
|---|---|---|
| `projects` | id, name, folders, origin_url, base_branch, merge_policy, config | 기본키 id |
| `works` | id, project_id, type, lifetime, name, status, trashed_at, trashed_from, purged_at, files_removed_at(영구 삭제한 파일을 모두 지운 시각. 비어 있으면 `purgeExpired`가 다시 지운다), restart_required(0), automation_level(`L2`), priority(0), data_policy, current_version | 기본키 id. `project_id`에는 외래 키가 없다(아래 설명) |
| `work_versions` | work_id, version, definition, files_hash, approved_at | (work_id, version). → works |
| `work_tokens` | token_hash, work_id, kind, issued_at, revoked_at | 기본키 token_hash. → works |
| `sessions` | work_id, session_id, status(`SessionState`), model, context_used, last_seen_at(10초에 한 번까지만 적는다), instance_id(bridge 프로세스), window_id(마지막으로 받아들인 창), ready_at(확인 메시지에 `ack`가 온 시각), ended_at(`SessionEnd`를 받은 시각). `model`과 `context_used`는 아직 쓰지 않는다 | 기본키 work_id(업무당 1행). → works |
| `runs` | id, work_id, version, trigger_kind, request, status, created_at(대기 순서), started_at, ended_at, request_id(실행 시작 요청의 id), usage_partial(0. 1이면 받지 못한 사용량이 있을 수 있다) | request_id 고유. (work_id, created_at) 색인, 끝나지 않은 실행의 work_id 색인. → works |
| `steps` | id, run_id, step_key, kind, status, attempt(1), result, feedback(지난 실패. 수정 요청은 `approvals.reason`), started_at, ended_at | (run_id, step_key, attempt) 고유. → runs |
| `jobs` | id, step_id, command, state, exit_code, log_path, started_at, ended_at | step_id, state 색인. → steps |
| `artifacts` | id, run_id, step_id, kind, path, sha256, version(1) | step_id 색인. → runs, steps |
| `approvals` | id, work_id, run_id, step_id, kind, request_id, payload, artifact_hash, state, reason, decided_by, decided_via, decided_at, sent_at(도구 승인의 판정을 세션에 보낸 시각), created_at. `state`는 `ApprovalState`. `kind`가 `step`이면 `payload`는 `{ shown: [{ name, sha256, path?, damaged? }] }`(`damaged`는 이유 글), `decision`이면 질문과 선택지(답은 `reason`), `tool`이면 도구 이름, 설명, 가린 입력, 물은 세션과 출처 | step_id, (work_id, kind, request_id), 대기 중인 것의 (work_id, kind) 색인. → works, runs, steps(run_id, step_id는 비울 수 있음) |
| `effects` | key, run_id, action, target, state, result, planned_path, updated_at | key 고유. 감사 기록이라 외래 키 없음. `state`는 `EffectState`, `target`은 `targets`의 이름, `planned_path`는 저장할(저장한) 전체 경로, `result`는 `{ sha256, path?, found?, foundAt?, reason?, confirmedBy? }`(`found`는 `matched`, `differs`, `missing`, `unreachable`) |
| `messages` | id, work_id, run_id, step_id, kind(`MessageKind`), direction(`out`, `in`), body, state, sent_at, session_key(보낼 때 열려 있던 세션), nudged_at, request_id(사용자 지시의 `Idempotency-Key`), reply_to(답한 메시지), next_run_id(메모를 넘겨받은 실행), created_at | request_id 고유. run_id, step_id, state, reply_to 색인. → works, runs, steps, messages(work_id 외에는 비울 수 있음) |
| `tool_calls` | id, work_id, run_id, step_id, agent_id, tool_use_id, name, input, output, status(`running`, `done`, `failed`, `denied`, `unfinished`), started_at, ended_at. 입력과 출력은 가리고 64 KB까지. 30일 뒤 지운다 | (work_id, tool_use_id) 고유. 도는 것의 work_id, started_at 색인. → works, runs, steps |
| `subagent_runs` | id, work_id, run_id, agent_id, agent_type, status(`running`, `done`, `unfinished`), started_at, ended_at. 30일 뒤 지운다 | (work_id, agent_id), started_at 색인. → works, runs |
| `usage` | id, work_id, run_id, step_id, source(받은 `query_source` 그대로), agent_name, model, input, output, cache_read, cache_creation, request_id, at. 업무를 영구 삭제해도 남긴다 | request_id 고유. run_id 색인. → works, runs, steps |
| `usage_windows` | work_id, window_id, accepted(업무를 맡은 적이 있는 창이면 1), last_seq, last_at. 창마다 마지막으로 받은 이벤트 번호 | (work_id, window_id). → works |
| `leases` | name, holder, epoch, expires_at | 기본키 name(이름당 1행) |
| `events` | seq(자동 증가), type, work_id, run_id, payload, created_at | 추가만 한다. (run_id, seq), (work_id, type) 색인 |
| `users` | id, name, password_hash, created_at, totp_secret, totp_last_step(0) | name 고유 |
| `auth_sessions` | id, user_id, secret_hash, created_at, expires_at, revoked_at | secret_hash 고유. → users |

`works.project_id`에는 외래 키가 없다. 등록된 프로젝트인지는 업무를 저장할 때 `Works`가 확인한다.

`events`의 수정, 삭제, `INSERT OR REPLACE`를 통한 교체는 DB 트리거가 `RAISE(ABORT)`로 거부한다.

## 설정과 스크립트의 근거

모두 `apps/hub/src/db/open.ts`의 `openDb`가 거는 SQLite 설정과 재시도다. `journal_mode`는 DB 파일에 남고 나머지는 연결에만 적용된다. 되돌리려면 해당 줄을 지운다(`journal_mode`는 `PRAGMA journal_mode = DELETE`도 실행해야 한다). 확인 날짜는 모두 2026-12-25다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `journal_mode = WAL` | 쓰는 중에도 읽을 수 있어야 한다. DB 옆에 `-wal`, `-shm` 파일이 생기므로 DB를 복사할 때 함께 다뤄야 한다 | https://www.sqlite.org/pragma.html#pragma_journal_mode | WAL은 롤백 저널 대신 쓰기 전 로그로 트랜잭션을 구현하며, 한 번 켜면 DB를 다시 열어도 유지된다. |
| `synchronous = FULL` (자체 결정) | 외부 반영을 기록한 커밋이 정전으로 사라지면 같은 동작을 다시 할 수 있다. 부작용은 커밋마다 디스크 동기화가 한 번 더 드는 것이다 | https://www.sqlite.org/pragma.html#pragma_synchronous , https://github.com/WiseLibs/better-sqlite3/blob/master/docs/compilation.md | WAL에서 `NORMAL`은 정전 때 커밋이 되돌아갈 수 있고 `FULL`은 지속성이 있다. better-sqlite3는 WAL 기본값을 `NORMAL`(1)로 빌드한다. |
| `foreign_keys = ON` | 없는 실행의 단계 같은 행을 막는다. better-sqlite3가 기본으로 켜지만 빌드 설정에 기대지 않는다 | https://www.sqlite.org/foreignkeys.html#fk_enable | 외래 키 검사는 연결마다 켜야 하며 앞으로의 기본값을 가정하지 말라고 한다. |
| `busy_timeout = 5000` | WAL 전환 뒤의 읽기와 쓰기가 잠겨 있을 때 바로 실패하지 않고 5초까지 기다린다. WAL 전환에는 적용하지 않는다(아래 행). 값은 자체 결정 | https://www.sqlite.org/pragma.html#pragma_busy_timeout | 잠겨 있을 때 기다리는 시간을 밀리초로 정한다. |
| WAL 전환 재시도: `SQLITE_BUSY`면 10 ms 간격으로 모두 5초까지, 그동안 `busy_timeout = 0` (자체 결정) | 두 프로세스가 새 DB 파일을 동시에 열면 `busy_timeout`이 있어도 한쪽이 바로 `SQLITE_BUSY`를 받는다(시험에서 재시도 전 40회 중 14회, 재시도 뒤 100회 중 0회). 5초가 지나면 연결을 닫고 오류를 그대로 던진다 | https://www.sqlite.org/c3ref/busy_handler.html | 교착이 생길 수 있다고 판단하면 busy handler를 부르지 않고 `SQLITE_BUSY`를 돌려준다. |

아래는 테스트에만 쓰는 설정이다(`apps/hub/test/fakes.ts`의 `setupHub`). 임시 폴더의 DB 연결에만 적용되고 운영 DB는 바꾸지 않는다. 되돌리려면 해당 줄을 지운다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `synchronous = OFF` | 쓰기마다 Hub를 꺼 보는 시험이 디스크 동기화를 기다리지 않게 한다. 없으면 이 시험이 두 배 넘게 걸린다. 부작용은 정전을 시험하지 못하는 것이다 | https://www.sqlite.org/pragma.html#pragma_synchronous | 데이터를 운영체제에 넘긴 뒤 동기화하지 않고 진행한다. 프로그램이 죽어도 데이터는 안전하지만, 운영체제가 죽거나 정전되면 DB가 손상될 수 있다. |

아래는 실제 프로세스로 하는 시험에만 쓰는 설정이다(`apps/hub/test/hub-process.ts`, `processes.ts`, `e2e-*.test.ts`). 임시 폴더만 쓰고 PC 설정은 바꾸지 않는다. 되돌리려면 해당 값을 고친다. 확인 날짜는 2026-12-26이다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `hub-process.ts`의 `leaseMs: 1000` (자체 결정) | 강제 종료한 Hub의 lease가 끝나기를 새 Hub가 짧게 기다린다. 두 Hub를 동시에 띄우지 않으므로 짧아도 빼앗기지 않는다. `e2e-server.test.ts`는 운영 값(15초)으로 시험한다 | 공식 문서에 없음 | 자체 결정한 값이다 |
| Hub와 Runner를 `child.kill('SIGKILL')`로 끝냄 | 정리할 틈 없이 죽은 것을 흉내 낸다 | https://nodejs.org/docs/latest-v24.x/api/child_process.html#subprocesskillsignal | Windows에는 POSIX 신호가 없어 `SIGKILL`, `SIGTERM` 등은 프로세스를 강제로 바로 끝낸다. |
| 자식의 `stdio`에 `ipc`를 넣고, 시험용 Hub는 `disconnect`에서 끝남 | 시험이 실행과 승인을 요청한다. 시험이 먼저 죽어도 Hub가 남지 않는다. Runner와 `main.ts`는 이 연결을 쓰지 않는다 | https://nodejs.org/docs/latest-v24.x/api/child_process.html#optionsstdio | `ipc`는 부모와 자식이 메시지를 주고받는 통로를 만들고, 자식이 Node.js면 `process.send()`와 `message`, `disconnect` 이벤트를 쓸 수 있다. |

시험에서 Ctrl+C는 `node --import data:...`로 메시지를 신호 이벤트로 바꾸는 코드를 먼저 읽게 해서 흉내 낸다(`e2e-server-start.test.ts`). 위의 이유로 다른 프로세스가 신호를 보내면 정리 없이 꺼지기 때문이다. 실제 터미널의 Ctrl+C는 시험하지 못한다. 근거: https://nodejs.org/docs/latest-v24.x/api/cli.html#--importmodule (시작할 때 진입점보다 먼저 모듈을 읽는다), https://nodejs.org/docs/latest-v24.x/api/process.html#signal-events .

아래는 Hub 프로세스의 설정이다(`apps/hub/src/hub.ts`, `loop.ts`, `main.ts`). 만드는 파일은 `<운영 폴더>/data/`와 `works/`뿐이고 레지스트리, 작업 스케줄러, 권한은 바꾸지 않는다. 되돌리려면 해당 값을 고친다. 확인 날짜는 2026-12-26이다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| lease 15초, 5초마다 갱신, 기다릴 때 0.5초마다 확인 (자체 결정) | 갱신을 두 번 놓쳐도 잃지 않는다. 부작용은 강제로 끈 뒤 새 Hub가 최대 15초 기다리는 것이다 | 공식 문서에 없음 | 자체 결정한 값이다 |
| `tick` 1초마다, 정리 1시간마다, 같은 오류는 10분에 한 번 기록 (자체 결정) | 스크립트의 끝과 제한 시간을 1초 안에 알아낸다. 휴지통은 늦어도 1시간이면 된다. 되풀이되는 오류가 기록을 채우지 않는다. 부작용은 그 10분 동안 같은 오류가 몇 번 났는지 알 수 없는 것이다 | 공식 문서에 없음 | 자체 결정한 값이다 |
| `127.0.0.1`에만 열고 `EADDRINUSE`, `EACCES`에 이유를 알림 | 다른 기기는 Caddy(1-6)를 거쳐서만 들어온다. 없으면 오류의 위치만 나와 무엇을 고칠지 알 수 없다. 부작용은 없다 | https://nodejs.org/docs/latest-v24.x/api/net.html#serverlisten , https://nodejs.org/docs/latest-v24.x/api/net.html#serverlistenport-host-backlog-callback | 다른 서버가 이미 듣고 있으면 `EADDRINUSE`다. 포트 0이면 빈 포트를 고르고 `server.address().port`로 알 수 있다. |
| `SIGINT`, `SIGTERM`, `SIGHUP`, `SIGBREAK`에서 닫음 | 다음 Hub가 lease를 기다리지 않는다. 부작용은 Ctrl+C 뒤에 끝날 때까지 몇 초 걸릴 수 있는 것이다. 다른 프로세스가 정상 종료를 요청하는 IPC는 1-6에서 만든다 | https://nodejs.org/docs/latest-v24.x/api/process.html#signal-events | Ctrl+C는 모든 운영체제에서 `SIGINT`, Ctrl+Break는 `SIGBREAK`, 창을 닫으면 `SIGHUP`이며 Windows는 약 10초 뒤 프로세스를 끝낸다. Windows에서 다른 프로세스가 보내는 신호는 바로 강제 종료다. |
| 닫는 시간의 한도 10초 (자체 결정) | 갱신을 멈춘 lease가 끝나 새 Hub가 뜨기 전에 끝난다. 창을 닫았을 때 Windows가 주는 시간과도 비슷하다. 부작용은 오래 걸리는 git 커밋이 끊길 수 있는 것이며, 다음에 뜰 때 `reconcile()`이 다시 한다 | https://nodejs.org/docs/latest-v24.x/api/process.html#signal-events | `SIGHUP` 뒤 약 10초가 지나면 Windows가 Node를 끝낸다. |
| 마지막 줄을 다 쓴 뒤에 `process.exit` | 이유가 잘리지 않는다. 스스로 끝나기를 기다리지 않는 것은 멈춘 읽기나 끊긴 요청이 프로세스를 붙잡을 수 있기 때문이다 | https://nodejs.org/docs/latest-v24.x/api/process.html#processexitcode | `process.exit()`는 남은 비동기 작업을 기다리지 않고 끝내므로 표준 출력에 쓰던 내용이 잘릴 수 있다. |

아래는 `<운영 폴더>/config/settings.yaml`의 설정이다(`apps/hub/src/config.ts`). Hub는 읽기만 하고 파일, 레지스트리, 권한을 바꾸지 않는다. 되돌리려면 그 키를 지워 기본값으로 둔다. `limits`는 그 아래 표에 있다. 확인 날짜는 2026-12-26이다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `hub.port: 47801` (자체 결정) | Caddy가 연결할 포트다. 0단계에서 쓴 47800과 겹치지 않게 골랐다. 0이면 빈 포트를 쓰며 시험용이다. 부작용은 다른 프로그램이 이 포트를 쓰면 바꿔야 하는 것이다 | 공식 문서에 없음 | 자체 결정한 값이다 |
| `web.origins: [http://localhost:47801]` | 이 주소로 연 화면의 요청만 받는다. 브라우저가 보내는 모양과 글자 그대로 비교하므로 소문자로 적고 끝의 `/`, 경로, 기본 포트를 빼야 하며, 다르면 거절한다. 공인 IP나 포트가 바뀌면 고쳐야 하고, 안 고치면 모든 요청이 403이다 | https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Origin | `Origin`은 방식, 이름, 포트만 담고 경로는 없다. 브라우저는 같은 출처의 `GET`, `HEAD`에는 보내지 않고 `POST`, `PUT`, `PATCH`, `DELETE`에는 보낸다. 격리된 화면 등에서는 `null`이다. |
| `workspaceRoot: C:/work/hub-workspaces` (자체 결정, ARCHITECTURE.md 8장) | 업무의 작업 공간이다. 드라이브나 공유 이름이 있는 절대 경로여야 한다. 링크를 푼 경로가 운영 폴더의 안이거나 운영 폴더를 품으면 거절한다. 안이면 업무가 운영 파일을 건드릴 수 있고, 품으면 운영 폴더와 이름이 같은 업무를 지울 때 함께 지워진다. 부작용은 바꿔도 이전 폴더의 파일을 옮겨 주지 않는 것이다 | 공식 문서에 없음 | 자체 결정한 값이다. `apps/hub/test/config.test.ts`가 검사한다 |
| 파일이 없거나 모르는 키가 있으면 거절 (자체 결정) | 운영 폴더나 키를 잘못 적었는데 기본값으로 뜨면 정상으로 보인다. 부작용은 처음에 파일을 복사해야 하는 것이다 | 공식 문서에 없음 | 자체 결정한 동작이다 |

아래는 HTTP 서버의 설정이다(`apps/hub/src/api/server.ts`, `boundary.ts`). 이 프로세스에만 적용되고 PC 설정은 바꾸지 않는다. 되돌리려면 해당 줄을 지운다. 확인 날짜는 2026-12-26이다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `apps/hub`의 의존성 `fastify: 5.12.10`(버전 고정) | 경계의 동작이 버전에 따라 달라지지 않게 한다. 부작용은 보안 수정도 직접 올려야 하는 것이다. 되돌리려면 지우고 `pnpm install` | https://pnpm.io/cli/add | `--save-exact`는 범위 대신 정확한 버전을 적는다. |
| `removeContentTypeParser('text/plain')` | 다른 사이트의 양식은 `text/plain`으로 JSON 모양의 본문을 보낼 수 있다. 없애면 415로 거절한다 | https://fastify.dev/docs/latest/Reference/ContentTypeParser/ | 기본으로 `application/json`과 `text/plain`을 읽고, 해석기가 없는 종류는 `FST_ERR_CTP_INVALID_MEDIA_TYPE` 오류다. 기본 해석기는 지울 수 있다. |
| `bodyLimit: 1048576`(1 MiB) | 큰 본문이 메모리를 채우지 않게 한다. Fastify의 기본값과 같지만 기준을 적어 둔다. 부작용은 업무 정의와 파일을 합쳐 1 MiB를 넘게 보낼 수 없는 것이다 | https://fastify.dev/docs/latest/Reference/Server/#bodylimit | 받을 본문의 최대 크기이며 기본값은 1 MiB다. 넘으면 `FST_ERR_CTP_BODY_TOO_LARGE`다. |
| `requestTimeout: 60000` (값은 자체 결정) | 끝나지 않는 요청이 연결을 붙잡지 않게 한다. Fastify의 기본값은 제한이 없는 것이다. 부작용은 60초 안에 다 보내지 못하는 느린 요청이 끊기는 것이다 | https://fastify.dev/docs/latest/Reference/Server/#requesttimeout | 요청 전체를 받는 시간이고 기본값 0은 제한 없음이다. 앞에 프록시가 없으면 0이 아닌 값을 권한다. |
| `http.requireHostHeader: false` | Host가 없는 요청도 표가 403으로 거절해 답의 모양과 헤더가 같다. 켜 두면 Node가 본문 없는 400을 보낸다. 받아들이는 요청이 늘지는 않는다 | https://nodejs.org/docs/latest-v24.x/api/http.html#httpcreateserveroptions-requestlistener | 기본값 `true`는 Host가 없는 HTTP/1.1 요청에 400으로 답하게 한다. |
| Host와 Origin을 `rawHeaders`에서 셈 | 두 번 온 Host를 알아낸다. 앞의 프로그램과 Hub가 서로 다른 값을 보면 검사를 피할 수 있다 | https://nodejs.org/docs/latest-v24.x/api/http.html#messageheaders , https://nodejs.org/docs/latest-v24.x/api/http.html#messagerawheaders | `headers`에서는 두 번째 `host`를 버리고, `rawHeaders`에는 받은 그대로 합치지 않고 남긴다. |
| `app.server`의 `checkContinue`, `checkExpectation`을 보통 요청으로 넘김 | 처리하지 않으면 Node가 표를 거치지 않고 `100 Continue`나 본문 없는 417을 보낸다. 로그인하지 않은 쪽이 본문을 보내게 된다. 받아들이는 요청이 늘지는 않는다 | https://nodejs.org/docs/latest-v24.x/api/http.html#event-checkcontinue , https://nodejs.org/docs/latest-v24.x/api/http.html#event-checkexpectation | 듣는 함수가 없으면 Node가 스스로 `100 Continue`나 417을 보낸다. 함수가 있으면 `request` 이벤트는 나오지 않으며, 계속 받으려면 `writeContinue()`를 부른다. |
| `/internal/*`에서 `X-Forwarded-*`, `Forwarded`, `Sec-Fetch-Site`가 있으면 거절 (자체 결정) | Caddy가 `/internal`을 잘못 넘겨도 밖에서 열리지 않고, 브라우저의 화면도 부르지 못한다. Caddy는 Host를 그대로 넘기므로 Host 검사만으로는 구분할 수 없다. 부작용은 이 헤더를 붙이는 도구로는 상태를 확인할 수 없는 것이다 | https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#defaults , https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Forwarded , https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-Fetch-Site | Caddy는 넘기는 요청에 `X-Forwarded-For`, `-Proto`, `-Host`를 붙인다. `Forwarded`는 중간 프록시가 원래 요청 정보를 적는 헤더다. `Sec-Fetch-Site`는 브라우저가 붙이며 화면의 스크립트가 바꿀 수 없다. |
| `frameworkErrors`와 `clientErrorHandler` | 읽을 수 없는 주소와 HTTP도 같은 표를 거치고 같은 모양으로 답한다. 없으면 Fastify가 받은 주소를 답에 옮긴다. HTTP 오류에는 받은 내용이 붙어 있어 기록하지 않는다 | https://fastify.dev/docs/latest/Reference/Server/#frameworkerrors , https://nodejs.org/docs/latest-v24.x/api/http.html#event-clienterror | 라우터의 오류를 처리하는 함수를 바꿀 수 있다. `clientError`의 오류 객체에는 받은 요청이 `rawPacket`으로 들어 있다. |
| 로그의 `req`, `res`, `err` 직렬화를 바꿈 | 기본값은 질의가 든 주소를 남긴다. 오류에 붙은 값에도 요청의 내용이 있을 수 있어 `stack`만 남긴다. 부작용은 로그만으로 보낸 내용을 알 수 없는 것이다 | https://fastify.dev/docs/latest/Reference/Logging/ | 기록은 기본으로 꺼져 있다. `serializers`로 남길 내용을 바꿀 수 있고, 헤더를 남기면 인증 정보가 드러날 수 있다고 경고한다. |
| `X-Forwarded-For`는 `127.0.0.1`에서 온 것의 마지막 값만 쓰고 Fastify의 `trustProxy`는 켜지 않음 | 로그인 시도를 실제 IP로 센다. Caddy를 거치지 않은 요청이 IP를 꾸며 제한을 피하지 못한다. 부작용은 이 PC의 프로그램은 꾸밀 수 있는 것이다 | https://caddyserver.com/docs/caddyfile/directives/reverse_proxy | 기본으로 클라이언트가 보낸 `X-Forwarded-For`는 무시하고 새로 적으며, HTTP로 넘길 때 `Host`는 그대로 넘긴다. |
| 쿠키 `__Host-hub`의 `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age` | 스크립트가 읽지 못하고, 다른 사이트의 요청에 붙지 않고, 다른 주소가 덮어쓰지 못한다. `Max-Age`는 휴대폰의 시계가 틀려도 맞다. 부작용은 HTTPS가 아니면 `localhost`에서만 로그인되는 것이다 | https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie | `__Host-`로 시작하면 `Secure`, `Path=/`가 있고 `Domain`이 없어야 받는다. `localhost`는 HTTPS 조건에서 빠진다. `Max-Age`는 만료까지의 초다. |
| `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` | 응답을 다른 종류로 해석해 실행하거나, 로그인해야 볼 수 있는 내용을 기기에 남기지 않게 한다. 부작용은 같은 내용도 매번 다시 받는 것이다 | https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/X-Content-Type-Options , https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cache-Control | `nosniff`는 브라우저가 내용을 보고 종류를 짐작하지 않게 한다. `no-store`는 어떤 캐시에도 저장하지 않게 한다. |

아래는 API의 설정이다(`apps/hub/src/api/runs.ts`, `packages/protocol`). PC 설정은 바꾸지 않는다. 되돌리려면 해당 줄을 고친다. 확인 날짜는 2026-12-26이다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| 산출물의 `Content-Disposition: attachment`와 `filename`, `filename*` | 열지 않고 내려받게 한다. 한글 이름은 `filename*`에 담고, `filename`에는 영문, 숫자, `._-`만 남겨 이름으로 헤더를 바꾸지 못하게 한다. 부작용은 `filename*`을 모르는 프로그램에는 한글이 `_`로 보이는 것이다 | https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Disposition | `attachment`는 내려받게 한다. `filename*`은 RFC 5987 인코딩으로 ASCII 밖의 글자를 담고, 둘 다 있으면 `filename*`을 먼저 쓴다. |
| 산출물의 `Content-Type: application/octet-stream`, `Content-Security-Policy: sandbox` | 산출물은 세션과 스크립트가 만든 것이다. 브라우저가 화면으로 열어도 스크립트가 돌지 않고 Hub의 출처를 쓰지 못한다. 부작용은 그림이나 글도 바로 보이지 않고 내려받는 것이다 | https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox | 값을 생략하면 모든 제한이 걸려 스크립트, 양식 제출, 팝업이 막히고 출처가 불투명해진다. |
| snapshot과 실행 상세를 `db.transaction(...).deferred()`로 읽음 | 여러 표를 한 시점의 것으로 읽고 `seq`와 어긋나지 않게 한다. 쓰기 잠금은 잡지 않는다 | https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md , https://www.sqlite.org/lang_transaction.html | `.deferred()`는 `BEGIN DEFERRED`다. 처음 읽을 때 읽기 트랜잭션이 시작되고, 그동안 다른 연결의 커밋은 보이지 않는다. |
| snapshot의 실행과 승인 500개, 실행 상세의 이벤트 200개 (자체 결정) | 답의 크기에 한도를 둔다. 부작용은 그보다 앞의 것을 이 주소로는 볼 수 없는 것이다 | 공식 문서에 없음 | 자체 결정한 값이다 |
| 업무 id 100자, 실행 지시 10000자, `Idempotency-Key` 100자 (자체 결정) | 업무 id는 폴더 이름과 주소에 쓰고, 지시는 줄이지 않고 세션에 보낸다 | 공식 문서에 없음 | 자체 결정한 값이다 |
| `@hub/protocol`의 `exports`에 `./api` | 화면이 Node 모듈을 쓰는 다른 파일 없이 API 규격만 가져온다. 부작용은 없다 | https://nodejs.org/docs/latest-v24.x/api/packages.html#subpath-exports | `exports`에 하위 경로를 적으면 적은 경로만 가져올 수 있다. |

아래는 실시간 이벤트와 서버를 닫을 때의 설정이다(`apps/hub/src/api/events.ts`, `server.ts`). 이 프로세스에만 적용되고 PC 설정은 바꾸지 않는다. 되돌리려면 해당 줄을 고친다. 확인 날짜는 2026-12-26이다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `apps/hub`의 의존성 `ws: 8.23.4`(버전 고정)와 개발용 `@types/ws` | Node에는 WebSocket 서버가 없다. 버전에 따라 경계의 동작이 달라지지 않게 고정한다. 부작용은 보안 수정도 직접 올려야 하는 것이다. 되돌리려면 지우고 `pnpm install` | https://pnpm.io/cli/add | `--save-exact`는 범위 대신 정확한 버전을 적는다. |
| `noServer: true`와 `app.server`의 `upgrade` 이벤트 | HTTP와 같은 표로 먼저 확인하고 통과한 것만 연결한다. 부작용은 `Upgrade` 헤더가 있는 모든 요청이 보통 요청 대신 여기로 오는 것이며, `/ws`가 아니면 404로 답한다 | https://github.com/websockets/ws/blob/8.23.4/doc/ws.md , https://nodejs.org/docs/latest-v24.x/api/http.html#event-upgrade_1 | `noServer`면 `handleUpgrade`를 직접 부른다. Node는 `upgrade`를 듣는 함수가 있으면 `request` 대신 그 함수를 부르고, 그 뒤의 통신은 소켓으로 직접 한다. |
| 연결을 확인하는 동안 소켓에 `error` 처리를 둠 | 없으면 요청 도중 끊은 연결 하나로 Hub가 꺼진다. 직접 시험: 처리를 빼면 `apps/hub/test/api-events.test.ts`의 "요청하다 끊은 연결"이 처리하지 못한 오류로 끝난다 | https://github.com/websockets/ws/blob/8.23.4/README.md#client-authentication | 예제가 확인하기 전에 소켓에 `error` 처리를 붙인다. |
| `wsClientError`에서 직접 답함 | ws가 스스로 보내는 답은 우리 모양과 헤더가 아니다 | https://github.com/websockets/ws/blob/8.23.4/doc/ws.md#event-wsclienterror | 연결되기 전의 오류에 나오며, 듣는 쪽이 소켓을 닫고 필요하면 HTTP로 답해야 한다. |
| `perMessageDeflate: false` | 압축은 연결마다 메모리와 계산을 더 쓴다. 기본값과 같지만 기준을 적어 둔다. 부작용은 보내는 양이 줄지 않는 것이다 | https://github.com/websockets/ws/blob/8.23.4/doc/ws.md | 서버에서는 기본으로 꺼져 있다. |
| `maxPayload: 1024` (값은 자체 결정) | 화면은 보낼 것이 없다. 기본값이면 메시지 하나로 100 MiB를 쓰게 할 수 있다 | https://github.com/websockets/ws/blob/8.23.4/doc/ws.md | 메시지의 최대 크기이고 기본값은 100 MiB다. |
| `closeTimeout: 2000` (값은 자체 결정) | 로그아웃한 연결과 읽지 않는 연결을 오래 두지 않고, Hub를 닫을 때 기다리지 않는다. 부작용은 아주 느린 기기가 닫기 코드를 받지 못할 수 있는 것이다 | https://github.com/websockets/ws/blob/8.23.4/doc/ws.md | 닫기를 알린 뒤 기다리는 시간이고 기본값은 30초다. 지나면 강제로 끊는다. |
| 보낼 것이 1 MiB 쌓이면 멈추고 소켓의 `drain`에서 이어 감 (값은 자체 결정) | 읽지 않는 기기 때문에 Hub의 메모리가 늘지 않게 한다 | https://github.com/websockets/ws/blob/8.23.4/doc/ws.md , https://nodejs.org/docs/latest-v24.x/api/stream.html#event-drain | `bufferedAmount`는 아직 나가지 않은 바이트 수다. `drain`은 다시 써도 될 때 나온다. |
| 200건마다 `setImmediate`로 넘기고 연결을 돌아가며 보냄, 20개까지 연결, 10,000건까지 다시 보냄 (자체 결정) | 많이 밀린 기기 하나가 다른 일과 다른 기기를 막지 않는다. 사용자가 1명이라 기기마다 창을 여러 개 열어도 20개면 남고, 모두 멈춰도 쌓이는 것은 20 MiB쯤이다. 10,000건보다 밀렸으면 snapshot 하나를 읽는 것이 빠르다. 부작용은 21번째 창이 연결되지 않는 것이다 | https://nodejs.org/docs/latest-v24.x/api/timers.html#setimmediatecallback-args | 함수 안에서 다시 예약한 것은 다음 차례에 돌아, 그사이 다른 입출력을 처리한다. |
| 30초마다 ping과 로그인 확인 (자체 결정) | 끊긴 것을 모르는 연결과 기한이 지난 로그인을 정리한다. 부작용은 1분 안에 1 MiB를 받지 못하는 느린 기기가 끊겼다가 다시 이어받는 것이다 | https://www.rfc-editor.org/rfc/rfc6455.txt (5.5.2, 5.5.3) | ping을 받으면 가능한 한 빨리 pong으로 답해야 한다. 연결이 살아 있는지 확인하는 데 쓸 수 있다. |
| 닫기 코드 4401(값은 자체 결정), 1001, 1011 | 화면이 다시 연결할지 로그인할지 구분한다 | https://www.rfc-editor.org/rfc/rfc6455.txt (7.4.1, 7.4.2) | 1001은 서버가 내려감, 1009는 너무 큰 메시지, 1011은 서버의 예상하지 못한 오류다. 4000~4999는 응용 프로그램이 정해 쓴다. |
| 서버를 닫을 때 `onClose`가 아니라 `preClose`에서 연결을 끊음 | `onClose`는 모든 연결이 끝난 뒤에 불려, 열린 WebSocket이 있으면 서버가 닫히지 않는다 | https://fastify.dev/docs/latest/Reference/Hooks/#preclose | `preClose`는 서버가 듣기를 멈추기 전에 부르며, WebSocket처럼 닫기를 막는 것을 정리하는 데 쓴다. |
| 서버를 닫기 시작하고 2초 뒤에 남은 모든 연결을 끊음 (값은 자체 결정) | 로그인하지 않은 쪽도 요청을 다 보내지 않는 것만으로 Hub가 닫히지 못하게 할 수 있다. `closeAllConnections()`는 WebSocket으로 바꾼 연결을 빼놓으므로 연결을 직접 센다. 부작용은 2초보다 오래 걸리는 내려받기가 끊기는 것이다 | https://nodejs.org/docs/latest-v24.x/api/http.html#servercloseallconnections | `close()`는 요청 중이 아닌 연결만 닫는다. `closeAllConnections()`는 요청 중인 연결도 닫지만 WebSocket처럼 다른 프로토콜로 바꾼 소켓은 없애지 않는다. |
| 이벤트를 `iterate()`로 한 건씩 읽음 | 큰 이벤트 200건을 한꺼번에 메모리에 올리지 않고, 가득 차면 바로 그만둔다 | https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md | 행을 하나씩 돌려주며, 예제가 도중에 `break`로 그만둔다. |

아래는 `limits`의 기본값이다(`apps/hub/src/config.ts`, `engine/engine.ts`). 설정 파일의 `limits`로 바꾸고, `Engine`에는 `limits`로 넘긴다. PC 설정은 바꾸지 않는다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `maxActiveSessions: 2` (자체 결정, ARCHITECTURE.md 7장) | 여러 업무가 구독 한도를 한꺼번에 쓰지 않게 한다. 부작용은 나머지 업무의 `agent` 단계가 기다리는 것이다 | 공식 문서에 없음 | 자체 결정한 값이다 |
| `stopMs` 5000, 입력 복사 동시에 2건 (`engine.ts`, 자체 결정) | 하던 파일 읽기는 취소할 수 없어, 끊긴 네트워크 드라이브의 읽기를 끝없이 기다리지 않게 한다. Runner 요청의 제한 시간과 같다. 2건은 파일 작업의 스레드 4개 중 절반을 남긴 것이다. 부작용: 5초보다 오래 걸리는 읽기 하나는 Hub가 닫힌 뒤에도 끝날 때까지 돈다. 확인 날짜 2026-12-26 | https://nodejs.org/docs/latest-v24.x/api/cli.html#uv_threadpool_sizesize | `fs` API(파일 감시와 동기 함수 제외), `crypto`의 비동기 계산 등은 libuv의 스레드 풀을 함께 쓴다. 하나가 오래 걸리면 다른 것이 느려지며, 기본 크기는 4다 |
| `ackTimeoutSec: 120` (자체 결정, ARCHITECTURE.md 7장) | 채널은 수신 확인을 주지 않으므로 전달되지 않은 지시를 알아낼 시간이 필요하다. 세션이 바빠 늦은 `ack`는 `unconfirmed`가 된 뒤에도 받는다 | 공식 문서에 없음 | 자체 결정한 값이다 |
| `maxOpenSessions: 6` (자체 결정, ARCHITECTURE.md 7장) | 열린 세션은 놀고 있어도 메모리를 쓴다. 채우면 `/hooks/launch`가 거절해 창이 열리지 않는다. 이미 열린 세션은 끊지 않는다 | 공식 문서에 없음 | 자체 결정한 값이다 |
| `maxSubagentsPerWork: 2` (자체 결정, ARCHITECTURE.md 7장) | 세션 하나가 구독 한도를 한꺼번에 쓰지 않게 한다. 세션을 열 때 `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`로 넘기므로 바꾸면 세션을 다시 열어야 한다. 확인 날짜 2026-12-27 | https://code.claude.com/docs/en/env-vars | 동시에 도는 서브에이전트의 수를 제한한다 |
| `sessions.model: opus` (자체 결정) | 세션을 열 때 `--model`로 넘긴다. 바꾸면 세션을 다시 열어야 한다. 확인 날짜 2026-12-27 | https://code.claude.com/docs/en/cli-reference#cli-flags | `--model`은 이 세션의 모델을 정한다 |

아래는 Claude 세션의 설정이다. 원본은 `scripts/start-work.ps1`, `apps/bridge/src/start-work.ts`, `launch.ts`다. 세션을 열 때마다 `.run/<workId>/settings.json`과 `prompt.md`를 새로 쓰고 나머지는 인자와 환경 변수로 넘기므로, 따로 적지 않은 것은 코드의 그 줄을 고치고 세션을 다시 열면 되돌아간다. 레지스트리와 작업 스케줄러는 바꾸지 않는다. 확인 날짜는 모두 2026-12-27이다.

| 내용 | 이유, 없을 때, 부작용 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `scripts/start-work.ps1`이 `node`로 `start-work.ts`를 실행 (자체 결정) | 긴 인자와 환경을 손으로 맞추지 않는다. 없으면 세션이 업무와 이어지지 않는다. 한글이 있어 UTF-8(BOM)으로 저장한다. 창은 `/exit`로 끝낸다 | 공식 문서에 없음 | 자체 결정 |
| `--session-id`(새 UUID), `--resume`, `--name` | Hub가 아는 세션으로 열고 이어 간다. 없으면 새 대화로 열려 앞의 일을 모른다. 부작용: 저장된 대화가 없으면 이어서 열 수 없어 `-New`가 필요하다 | https://code.claude.com/docs/en/cli-reference#cli-flags | `--session-id`는 정한 UUID로 대화를 시작하고 `--resume`은 id로 이어서 연다. `--name`은 목록과 터미널 제목에 보인다 |
| `--permission-mode auto` | 확인 창을 줄인다. `bypassPermissions`는 쓰지 않는다. 부작용: 그래도 확인 창이 뜰 수 있고 사용자가 답한다 | https://code.claude.com/docs/en/cli-reference#cli-flags | 시작할 때의 권한 방식을 정한다 |
| `--setting-sources project,local` | 개인 설정과 동기화된 플러그인이 섞이지 않고 토큰도 준다. 부작용: 개인 설정의 권한 규칙과 플러그인이 적용되지 않는다 | https://code.claude.com/docs/en/cli-reference#cli-flags , https://code.claude.com/docs/en/plugins/loading | 읽을 설정의 출처를 고른다. `user`를 빼면 동기화된 플러그인을 읽지 않는다 |
| `--tools`(위의 11개), `--no-chrome` | 필요한 내장 도구만 준다. 없으면 도구 설명이 토큰을 쓰고 외부로 나가는 도구가 열린다. 부작용: 적지 않은 도구는 서브에이전트도 쓰지 못한다 | https://code.claude.com/docs/en/cli-reference#cli-flags , https://code.claude.com/docs/en/tools-reference#web-fetch-subagent | `--tools`는 내장 도구를 제한한다. `web-fetch` 서브에이전트를 쓰는 세션의 메인에는 `WebFetch`가 없다 |
| `--system-prompt-snapshot off` | 이어서 연 세션도 지금의 공통 지침을 쓴다. 없으면 처음 열 때의 지침이 남는다. 부작용: 지침이 바뀌면 캐시를 다시 만든다 | https://code.claude.com/docs/en/cli-reference#cli-flags | `off`면 요청마다 시스템 프롬프트를 다시 만든다 |
| `--append-system-prompt-file`(`config/common-prompt.md`의 사본) | 모든 업무에 같은 보고 규칙을 준다. 없으면 `ack`와 보고를 하지 않는다 | https://code.claude.com/docs/en/cli-reference#cli-flags | 파일의 글을 기본 시스템 프롬프트 뒤에 붙인다 |
| `--agents`(`config/subagents/*.md`) | 사용자 폴더에 설치하지 않고 이 세션에만 `work-*`를 준다. 없으면 맡길 서브에이전트가 없다. 부작용: 명령이 길어진다 | https://code.claude.com/docs/en/sub-agents | JSON으로 준 서브에이전트는 그 세션에만 있고 프로젝트와 사용자의 것보다 우선한다 |
| `--channels plugin:hub-bridge@hub-local` | Hub의 지시를 받는다. 없으면 지시가 버려진다. 부작용: 아래 관리 정책이 필요하다 | https://code.claude.com/docs/en/channels#security , https://code.claude.com/docs/en/channels-reference#notification-format | 세션마다 `--channels`로 적어야 채널이 열린다. 채널로 읽지 않은 서버의 알림은 오류 없이 버려지고 수신 확인도 없다 |
| `C:\Program Files\ClaudeCode\managed-settings.json`의 `channelsEnabled: true`, `allowedChannelPlugins`(`hub-bridge@hub-local`)와 `HKLM\SOFTWARE\Policies\Claude`의 `disableWslSessions` = `false`. `scripts/channel-policy.ps1`이 관리자 권한으로 쓴다 | 직접 만든 채널을 경고 없이 쓴다. 없으면 `no_channel`이 된다. 뒤의 값은 관리 설정이 있으면 데스크톱 앱의 WSL 세션이 막히는 것을 푼다. 부작용: 허용 목록이 기본 목록을 대신해 다른 채널 플러그인은 막힌다. `-Remove`로 되돌리며, 이때 `disableWslSessions`는 누가 적었든 `false`면 지우고 빈 `ClaudeCode` 폴더가 남는다. 64비트 PowerShell에서 실행한다 | https://code.claude.com/docs/en/channels#restrict-which-channel-plugins-can-run , https://code.claude.com/docs/en/managed-settings , https://code.claude.com/docs/en/admin-setup#wsl-sessions-in-claude-code-desktop | 허용 목록은 `channelsEnabled`가 참일 때 기본 목록을 대신하고, 목록에 없는 플러그인은 세션은 열리지만 채널이 등록되지 않는다. 관리 설정은 다른 모든 설정보다 앞선다. WSL 세션은 레지스트리 값으로 허용한다 |
| 플러그인 `hub-bridge@hub-local`을 `--scope local`로 설치 | 이 작업 폴더에서만 bridge가 뜬다. 없으면 도구와 채널이 없다. 되돌리기: 작업 폴더에서 `claude plugin uninstall hub-bridge@hub-local --scope local`, 모두 지울 때는 `claude plugin marketplace remove hub-local` | https://code.claude.com/docs/en/plugins/cli-reference#plugin-install , https://code.claude.com/docs/en/plugins/loading#in-place-and-copied-plugins | `local`은 `.claude/settings.local.json`에 적는다. 로컬 경로로 더한 marketplace의 상대 경로 플러그인은 복사하지 않고 그 자리에서 읽는다. marketplace는 사용자 설정에 적힌다 |
| `.mcp.json`의 `env`에 `HUB_HOOK_TOKEN`을 `${HUB_HOOK_TOKEN}`으로 적음 | bridge가 이 창의 hook 토큰을 해시로 알려, 토큰이 바뀐 창이 정상으로 보이지 않게 한다. 파일에는 변수 이름만 있다. 없으면 bridge가 이유를 쓰고 끝난다. 부작용: bridge 프로세스의 환경 변수에 토큰이 있다. 세션의 Bash도 이미 볼 수 있는 값이다. 되돌리기: 그 줄을 지우면 세션이 연결되지 않는다 | https://code.claude.com/docs/en/mcp , https://code.claude.com/docs/en/plugins/loading (2026-12-27 확인) | `${이름}`은 환경 변수의 값으로 바뀌고, 없는 변수면 경고하고 글자 그대로 둔다. 로컬 경로로 더한 marketplace의 플러그인을 고치면 다음 세션부터 적용된다 |
| `.mcp.json`의 `alwaysLoad: true`, `boot.mjs`가 `HUB_BRIDGE_ENTRY`를 읽음 | 보고 도구를 찾지 않고 바로 쓴다. 세션은 열 때의 bridge를 끝까지 쓴다(자체 결정). 없으면 배포로 파일이 바뀔 때 bridge가 달라진다 | https://code.claude.com/docs/en/mcp#exempt-a-server-from-deferral | `alwaysLoad`가 참이면 그 서버의 도구는 미루지 않고 처음부터 문맥에 넣는다 |
| `permissions.allow`의 `mcp__plugin_hub-bridge_bridge__*` | 보고할 때마다 묻지 않는다. 부작용: bridge 도구는 확인 없이 실행된다 | https://code.claude.com/docs/en/mcp , https://code.claude.com/docs/en/permissions | 플러그인의 도구 이름은 `mcp__plugin_<플러그인>_<서버>__<도구>`다. `*`로 서버의 도구를 모두 가리킨다 |
| `permissions.deny`의 경로: 운영 폴더, 작업 폴더의 `.claude`, `~/.claude`의 설정과 로그인, `~/.ssh`, `.env`, 키 파일 | 토큰과 비밀값을 읽거나 설정을 고치지 못하게 한다. 부작용: 작업 폴더의 `.env`도 읽지 못한다. 한계: `grep -r`이나 파일을 직접 여는 프로그램은 막지 못한다 | https://code.claude.com/docs/en/permissions | 거부가 가장 먼저 적용된다. `//`는 절대 경로이고 `C:\`는 `/c/`다. Bash에서는 알아보는 파일 명령만 막는다 |
| `permissions.deny`의 도구: `Bash(git push *)`, `AskUserQuestion`, 게시와 예약과 알림 도구, Chrome과 Claude Platform의 MCP 도구, `web-fetch`를 뺀 내장 서브에이전트 | 외부 반영은 Hub만 하고, 질문은 `request_decision`으로만 하고, 업무용 서브에이전트만 쓴다. 직접 시험: 막기 전에는 내장 `claude-code-guide`가 스스로 돌아 약 1만 4,700토큰을 썼다. 한계: 다른 모양의 push 명령은 막지 못할 수 있다 | https://code.claude.com/docs/en/permissions , https://code.claude.com/docs/en/sub-agents#disable-specific-subagents | `Agent(이름)`을 거부하면 그 서브에이전트를 쓰지 않는다. `web-fetch`를 거부하면 메인이 `WebFetch`를 직접 쓴다 |
| `enabledPlugins`의 `claude-platform@builtin: false` | 도구를 거부해도 내장 플러그인의 안내문이 문맥에 들어온다. 되돌리기: 그 키를 지우고 다시 연다 | https://code.claude.com/docs/en/settings-reference#enabledplugins , https://code.claude.com/docs/en/changelog | `enabledPlugins`는 플러그인을 하나씩 켜고 끈다. 2.1.349에서 내장 Claude Platform 플러그인이 생겼다. `@builtin` id는 공식 문서에 없음. 직접 시험(2026-12-27): 끈 뒤 안내문이 없어졌다. Claude Code를 올리면 `/mcp`로 다시 본다 |
| `disableClaudeAiConnectors`, `disableBundledSkills`, `enableArtifact: false`, `crossSessionInbound: refuse` | 외부로 나가는 길과 토큰을 줄이고, 다른 세션의 메시지가 지시로 들어오지 않게 한다. 부작용: 그 기능을 쓰지 못한다 | https://code.claude.com/docs/en/settings-reference#disableclaudeaiconnectors (같은 문서의 `#disablebundledskills`, `#enableartifact`, `#crosssessioninbound`) | 차례로 claude.ai의 MCP 연결, 내장 skill, Artifact 도구를 끄고, 다른 세션의 메시지를 거절한다 |
| `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`, `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=0`, `CLAUDE_CODE_FORK_SUBAGENT=0` | 서브에이전트가 다시 맡기지 못하게 하고, 메인과 같은 도구(bridge 포함)를 받는 fork를 막는다 | https://code.claude.com/docs/en/env-vars | 깊이 1이면 겹쳐 띄우지 않는다. 뒤의 두 값은 0이면 꺼진다 |
| HTTP hook 8개(5초), 헤더 2개, `allowedEnvVars` 2개 | Hub가 세션의 일을 안다. 토큰은 설정 파일에 변수 이름으로만 적는다. 부작용: Hub가 멈추면 도구마다 최대 5초 기다린다. Hub가 꺼져 있으면 취소도 도구를 막지 못한다 | https://code.claude.com/docs/en/hooks | `allowedEnvVars`에 있는 변수만 헤더에서 바뀌고 나머지는 빈 값이 된다. 2xx가 아닌 답과 연결 실패는 막지 않는 오류다 |
| 명령 hook `SessionStart`, `SessionEnd`(15초) | `SessionStart`는 HTTP를 받지 않고, 창을 닫을 때의 기본 제한이 짧다. 스크립트는 4초 안에 스스로 끝난다(자체 결정). 부작용: Node를 잠깐 띄운다 | https://code.claude.com/docs/en/hooks#sessionstart , https://code.claude.com/docs/en/hooks#sessionend | `SessionStart`는 `command`와 `mcp_tool`만 받는다. `SessionEnd`는 모두 합쳐 1.5초이며 hook의 `timeout`으로 60초까지 늘린다 |
| `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_LOGS_EXPORTER=otlp`, `OTEL_METRICS_EXPORTER=none`, `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | 토큰 사용량을 이 PC의 Hub에만 보낸다. 없으면 실행의 `usage`가 `null`이다. 창을 닫으면 사라진다. 부작용: 물려받은 `OTEL_*`를 지우므로 다른 수집기로는 가지 않는다 | https://code.claude.com/docs/en/monitoring-usage , https://opentelemetry.io/docs/specs/otlp/ | `claude_code.api_request` 이벤트에 요청마다 토큰 수, 모델, `query_source`가 있고 지시문은 기본으로 빠진다. OTLP는 503이면 다시 보내고 400이면 버린다 |
| 있으면 열지 않는 환경 변수 20개: `ANTHROPIC_API_KEY` 등 로그인과 서버를 바꾸는 14개, `CLAUDE_CONFIG_DIR`, `DISABLE_TELEMETRY` 등 기능 플래그를 끄는 5개(`start-work.ts`의 `BLOCKED`) | API로 과금되거나, 거부 규칙이 다른 폴더를 보거나, 채널이 꺼지는 것을 막는다. 값이 0이어도 막는다(자체 결정). 부작용: 사용자가 지워야 열린다 | https://code.claude.com/docs/en/env-vars#features-that-need-feature-flag-fetching | `ANTHROPIC_API_KEY`가 있으면 구독보다 먼저 쓴다. 기능 플래그 조회를 끄면 Channels를 쓸 수 없다. `DISABLE_TELEMETRY`는 0이어도 끈 것으로 본다 |
| 나머지 `CLAUDE_*`, `ANTHROPIC_*`, `OTEL_*`, `HUB_*`는 물려주지 않음 (`cleanEnv`, `CLAUDE_CODE_GIT_BASH_PATH`는 남김, 자체 결정) | 어느 창에서 열어도 같다. 없으면 다른 세션의 id나 모델 설정이 섞인다 | https://code.claude.com/docs/en/env-vars | `CLAUDE_CODE_GIT_BASH_PATH`는 Git Bash의 위치를 정한다 |
| 명령 길이 32,767자까지 | 넘으면 Windows가 실행하지 못한다. 넘으면 열지 않고 `config/subagents`를 줄이라고 알린다 | https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-createprocessw | 명령줄은 끝의 NUL까지 32,767자가 한도다 |
| `-All`은 `cmd.exe`의 `start`로 창을 띄움 | 세션마다 콘솔 창이 필요하다. 되돌리려면 창을 닫는다 | https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/start | 새 창에서 실행하며 따옴표로 감싼 첫 인자는 창 제목이다 |
| `.run`의 권한: 물려받은 것을 끊고 Hub의 계정, SYSTEM, 관리자만 (`session/protect.ts`, `icacls`) | 토큰을 다른 일반 계정이 읽지 못하게 한다. 없으면 상위 폴더의 권한을 물려받는다. 되돌리기: `icacls <운영 폴더>\.run /reset /T`. Hub를 다시 켜면 또 바뀐다. 부작용: Hub의 계정을 바꾸면 관리자가 풀어야 한다. 실패하면 기록만 남기고 뜬다 | https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/icacls | `/inheritance:r`은 물려받은 권한만 지우고 `/grant:r`은 준 권한을 바꾼다. `/reset`은 물려받은 기본값으로 되돌린다 |

아래는 연결과 기록의 값이다(`apps/bridge/src/hub-link.ts`, `apps/hub/src/session/channel.ts`, `hooks.ts`, `records.ts`, `usage.ts`). 모두 코드의 상수이고 자체 결정이며 PC 설정을 바꾸지 않는다. 되돌리려면 그 상수를 고친다. 공식 문서에 없음.

| 내용 | 이유, 부작용 |
|---|---|
| 도구 요청을 60초 보관하고 같은 id로 다시 보냄 | Hub를 다시 켜는 동안의 보고를 잃지 않는다. Hub는 id로 한 번만 처리한다. 부작용: 그동안 도구가 기다린다 |
| ping 10초, 두 번 답이 없으면 끊음 | 창을 강제로 닫거나 PC가 절전에 들어간 것을 30초 안에 안다 |
| Hub가 뜬 뒤 10초는 앞의 bridge 자리를 비워 둠 | 다시 켠 Hub에 다른 창이 먼저 붙지 않는다. 부작용: 그동안 새 창을 열면 이미 열려 있다고 나온다 |
| 확인 메시지를 5분마다 다시 보냄 (`no_channel`인 동안) | 늦게라도 채널이 되면 이어진다. 부작용: 그때마다 짧은 턴을 쓴다 |
| 30분 조용하면 한 번 물음 | 멈춘 세션을 안다. 부작용: 짧은 턴을 쓴다 |
| hook 본문 8 MiB, 사용량 4 MiB, 저장 64 KB, 기록 30일 | 큰 출력이 메모리와 DB를 채우지 않는다. 부작용: 긴 출력은 가운데가 빠진다 |

아래는 `script`, `check` 단계의 기본값이다(`packages/protocol/src/definition.ts`). 단계에 값을 적으면 그 값을 쓴다. 명령에만 적용되고 PC 설정은 바꾸지 않는다. 되돌리려면 코드의 기본값이나 단계의 값을 고친다. `JobSpec`으로 넘기며, 지키는 것은 Runner의 `Jobs`다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `timeoutSec: 600` (자체 결정) | 멈춘 스크립트가 업무를 끝없이 막지 않게 한다. 자료 수집, 검사, 문서 변환은 10분이면 끝난다고 보고 정했다. 부작용은 더 오래 걸리는 정상 작업도 실패하는 것이며, 그런 단계에는 값을 적는다 | 공식 문서에 없음 | 자체 결정한 값이다 |
| `maxOutputBytes: 10485760`(10 MiB) (자체 결정) | 되풀이해 출력하는 스크립트가 로그로 디스크를 채우지 않게 한다. 사람이 읽을 로그에는 넉넉한 크기로 정했다. 넘으면 결과를 믿지 않고 단계의 실패로 둔다. 부작용은 출력이 많은 정상 작업도 실패하는 것이며, 그런 단계에는 값을 적거나 출력을 파일로 쓴다 | 공식 문서에 없음 | 자체 결정한 값이다 |

보고의 한도(`apps/hub/src/engine/steps/agent.ts`의 `MAX_TEXT` 10,000, `MAX_OUTPUTS` 100, `MAX_OUTPUT_NAME` 1,000, 자체 결정)는 긴 보고가 DB와 다음 지시를 키워 토큰을 쓰는 것을 막는다. 부작용은 뒤쪽 내용이 빠지는 것이다. 공식 문서에 없음. 되돌리려면 값을 고친다.

아래는 스크립트 실행 명령의 기본값이다(`apps/hub/src/engine/steps/job.ts`의 `DEFAULT_INTERPRETERS`). 명령에만 적용되고 PC 설정은 바꾸지 않는다. 되돌리려면 해당 줄을 지우거나 `interpreters`로 다른 값을 넘긴다. 확인 날짜는 2026-12-25다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `.py`: `python -X utf8` | 한글 파일과 출력을 PC의 코드 페이지와 관계없이 UTF-8로 다룬다. PATH의 `python`을 쓰므로 Python이 설치돼 있어야 한다 | https://docs.python.org/3/using/cmdline.html#cmdoption-X | `-X utf8`은 Python의 UTF-8 모드를 켠다. |
| `.ps1`: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File` | 사용자 프로필에 따라 결과가 달라지지 않고, PC의 실행 정책이 등록한 스크립트를 막지 않게 한다. 부작용은 이 프로세스에서 실행 정책 검사가 꺼지는 것이며, 등록한 파일만 실행하므로 받아들인다. `-File`은 뒤에 경로가 오므로 마지막에 둔다 | https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_powershell_exe?view=powershell-5.1 | `-NoProfile`은 프로필을 읽지 않는다. `-ExecutionPolicy`는 그 세션에만 적용되고 레지스트리의 정책은 바꾸지 않는다. 스크립트가 `exit`로 끝나면 그 번호가 종료 코드가 되고, 스크립트를 중단시키는 오류는 1이다. |
| 한글이 든 `.ps1`은 UTF-8 BOM으로 저장 (사용자가 지킬 것, Hub는 고치거나 검사하지 않음) | BOM이 없으면 `powershell.exe`(5.1)가 한글을 잘못 읽어 스크립트가 틀리게 동작하거나 구문 오류가 난다. 확인 날짜 2026-12-26 | https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_character_encoding?view=powershell-5.1 | ASCII가 아닌 글자를 쓰는 스크립트는 BOM이 있는 UTF-8로 저장하라고 한다. 없으면 Windows PowerShell이 ANSI 코드 페이지로 잘못 해석한다. |
| `.mjs`: `process.execPath` | Hub와 같은 Node로 실행해 PATH의 다른 버전을 쓰지 않는다 | https://nodejs.org/docs/latest-v24.x/api/process.html#processexecpath | Node 프로세스를 시작한 실행 파일의 절대 경로다. |

아래는 Hub와 Runner의 IPC 설정이다. PC 설정, 레지스트리, 작업 스케줄러, 권한은 바꾸지 않는다. Runner가 `<데이터 폴더>/runner/`에 `token`과 `runner.log`를 만들며, 되돌리려면 Runner를 끄고 그 폴더를 지운다. 값은 `packages/protocol/src/runner.ts`, `apps/hub/src/runner/client.ts`, `apps/runner/src/server.ts`, `main.ts`에서 고친다. 확인 날짜는 2026-12-26이다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| 포트 대신 Windows named pipe 위의 HTTP (`socketPath`, 자체 결정) | 네트워크 포트를 열지 않고 다른 프로그램과 포트가 겹치지 않는다. 부작용은 Windows 전용이 되는 것이다 | https://nodejs.org/docs/latest-v24.x/api/net.html#identifying-paths-for-ipc-connections , https://nodejs.org/docs/latest-v24.x/api/http.html#httprequestoptions-callback | Windows의 IPC 경로는 `\\.\pipe\` 아래여야 하며, pipe는 만든 프로세스가 끝나면 없어진다. `http.request`의 `socketPath`로 연결한다. |
| pipe 이름: 데이터 폴더 경로의 해시 16자리 (자체 결정) | 데이터 폴더가 다른 시험 환경과 운영 환경이 같은 Runner에 닿지 않게 한다. 링크처럼 같은 폴더를 다르게 적은 경로는 다른 이름이 된다 | 공식 문서에 없음 | 자체 결정한 값이다. `packages/protocol/test/runner.test.ts`로 시험한다 |
| `<데이터 폴더>/runner/token`의 토큰 (자체 결정) | pipe 이름은 비밀이 아니므로 파일을 읽을 수 있는 쪽만 요청하게 한다. 같은 Windows 계정의 프로그램은 막지 못한다. 파일이 이미 있으면 그대로 써서, Runner가 다시 떠도 Hub의 요청이 거부되지 않는다 | https://learn.microsoft.com/en-us/windows/win32/fileio/file-security-and-access-rights , https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptorandombytessize-callback | 보안 설명자를 주지 않고 만든 파일의 접근 목록은 상위 폴더에서 물려받는다. `randomBytes`는 암호에 쓸 수 있는 무작위 바이트를 만든다. |
| pipe의 권한은 Windows의 기본값 그대로 | Node의 `listen`에는 pipe의 권한을 줄이거나 원격 접속을 거절하는 설정이 없다(늘리는 `readableAll`, `writableAll`은 쓰지 않는다). 부작용은 원격 접속을 pipe에서 막지 못하는 것이며 토큰으로 막는다 | https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights , https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createnamedpipea , https://nodejs.org/docs/latest-v24.x/api/net.html#serverlistenoptions-callback , https://github.com/nodejs/node/blob/v24.15.0/deps/uv/src/win/pipe.c | 보안 설명자가 `NULL`이면 LocalSystem, 관리자, 만든 사람에게 모든 권한을, Everyone과 익명 계정에 읽기 권한을 준다. `PIPE_REJECT_REMOTE_CLIENTS`를 주지 않으면 원격 접속도 이 권한으로 검사해 받는다. libuv의 원본은 보안 설명자에 `NULL`을 넘기고 그 플래그를 주지 않는다. `readableAll`, `writableAll`은 모든 사용자에게 읽기, 쓰기를 열며 기본값은 `false`다. |
| pipe를 열지 못하면 끝냄 (Runner를 하나만 띄우는 장치) | 두 번째 Runner가 첫 번째의 작업을 남은 것으로 보고 끝내지 않게 한다. 잠금 파일과 달리 강제 종료돼도 남지 않는다 | https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-createnamedpipea | `FILE_FLAG_FIRST_PIPE_INSTANCE`로 만들면 같은 이름의 두 번째 pipe는 만들지 못한다. libuv가 이 플래그를 쓰며 Node에서는 `EADDRINUSE`가 된다(직접 시험). |
| 토큰은 sha256끼리 `timingSafeEqual`로 비교 | 걸린 시간으로 토큰을 짐작하지 못하게 한다. 길이가 다르면 예외가 나므로 해시로 길이를 맞춘다 | https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptotimingsafeequala-b | 비밀값 비교에 알맞은, 시간이 일정한 비교다. 길이가 다르면 오류를 던진다. |
| 본문은 1 MiB까지 (`MAX_BODY_BYTES`, 자체 결정) | 큰 본문이 Runner의 메모리를 채우지 않게 한다. 넘으면 바로 답하고 나머지는 버린다. 부작용은 큰 환경 변수나 인자를 넘길 수 없는 것이다 | https://nodejs.org/docs/latest-v24.x/api/http.html#serverrequesttimeout | 요청 전체를 받는 시간의 기본 제한은 5분이며, 지나면 408로 답하고 연결을 닫는다. 끝나지 않는 본문은 이것으로 끊긴다. |
| 같은 오류는 10분(`SAME_FAILURE_MS`)에 한 번만 `runner.log`에 적고, 최근 100가지(`MAX_FAILURES`)까지 기억 (자체 결정) | Hub가 tick마다 다시 물어도 기록이 커지지 않으면서, 오류가 아직 이어지는지 알 수 있게 한다. 부작용은 100가지가 넘는 오류가 번갈아 나면 10분 안에도 다시 적는 것이다 | 공식 문서에 없음 | 자체 결정한 값이다 |
| 본문을 받다가 난 오류는 `req.complete`가 `false`면 적지 않음 | 요청한 쪽이 끊은 것(Hub의 강제 종료, 제한 시간)을 Runner의 문제로 적지 않는다 | https://nodejs.org/docs/latest-v24.x/api/http.html#messagecomplete | 메시지를 온전히 받아 해석했을 때만 `true`다. 다 받기 전에 연결이 끊겼는지 아는 데 쓴다. |
| 준비된 뒤에는 `uncaughtException`에도 끝내지 않음 (자체 결정) | Runner가 끝나면 도는 스크립트가 함께 죽는다. 공식 문서는 계속 실행하는 것을 권하지 않지만, 도는 작업을 잃는 쪽이 더 나쁘다고 보았다. 부작용은 상태가 어긋난 채 돌 수 있는 것이며 `runner.log`로 알 수 있다 | https://nodejs.org/docs/latest-v24.x/api/process.html#event-uncaughtexception , https://nodejs.org/docs/latest-v24.x/api/process.html#event-unhandledrejection | 처리기를 두면 기본 동작(오류를 출력하고 코드 1로 종료)을 대신한다. 처리하지 않은 rejection도 이 이벤트가 된다. 이 이벤트 뒤에 평소처럼 계속하는 것은 안전하지 않다고 경고한다. |
| `shutdown`의 답을 보낸 뒤 `closeAllConnections` | 요청을 다 보내지 않은 연결이 Runner의 종료를 붙잡지 않게 한다. 부작용은 그 연결이 답 없이 끊기는 것이다 | https://nodejs.org/docs/latest-v24.x/api/http.html#servercloseallconnections | 요청을 보내는 중이거나 답을 기다리는 연결까지 모두 닫는다. `server.close` 뒤에 부르도록 안내한다. |
| `http.request`의 `agent: false` (요청마다 새 연결) | 기본 agent는 연결을 열어 두고 다시 쓰므로, 서버가 놀던 연결을 닫은 직후의 요청이 `EPIPE`로 실패해 멀쩡한 Runner를 거부한 것처럼 된다. 부작용은 요청마다 pipe를 새로 여는 것이다 | https://nodejs.org/docs/latest-v24.x/api/http.html#httpglobalagent , https://nodejs.org/docs/latest-v24.x/api/http.html#httprequestoptions-callback | 기본으로 쓰는 `http.globalAgent`는 keep-alive와 5초 제한이 켜져 있다. `agent: false`면 기본값의 새 `Agent`를 쓴다. |
| `timeoutMs: 5000` (자체 결정) | 응답 없는 Runner가 엔진의 tick을 붙잡지 않게 한다. 로컬 요청이라 5초면 충분하다고 보았다. 부작용은 PC가 매우 느릴 때 거부되고 다음 tick에 다시 묻는 것이다 | https://nodejs.org/docs/latest-v24.x/api/globals.html#static-method-abortsignaltimeoutdelay , https://nodejs.org/docs/latest-v24.x/api/http.html#httprequestoptions-callback | `AbortSignal.timeout`은 정한 시간 뒤에 중단되는 신호를 만든다. `http.request`의 `signal`이 중단되면 요청을 `destroy`한 것처럼 동작한다. |
| 응답 크기 1 MiB (자체 결정) | 잘못된 서버의 응답이 Hub의 메모리를 차지하지 않게 한다. 정상 응답에서 가장 큰 `outputTail`(8000자)보다 훨씬 크다 | 공식 문서에 없음 | 자체 결정한 값이다 |

아래는 Runner의 명령 만들기(`apps/runner/src/command.ts`)다. 명령을 만들 뿐 PC 설정, 레지스트리, 파일은 바꾸지 않는다. 되돌리려면 해당 줄을 고친다. 확인 날짜는 2026-12-26이다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `.cmd`, `.bat`은 `cmd.exe`를 직접 띄워 실행 (`shell: true`를 쓰지 않음) | 그냥 `spawn`하면 `EINVAL`이고(직접 시험: Node 24.15.0), `shell: true`는 인자를 셸 문자열로 합친다 | https://nodejs.org/docs/latest-v24.x/api/child_process.html#spawning-bat-and-cmd-files-on-windows , https://nodejs.org/en/blog/vulnerability/april-2024-security-releases-2 | `.cmd`, `.bat`은 그 자체로 실행 파일이 아니므로 `cmd.exe`의 인자로 띄울 수 있다. 2024년 4월 보안 수정부터 `shell` 없이 `spawn`에 넘기면 `EINVAL`이다. |
| `cmd.exe /d /v:off /s /c`와 명령 전체를 감싼 따옴표 | `/s`로 바깥 따옴표만 벗겨져 안의 인자별 따옴표가 남는다. `/d`는 레지스트리의 AutoRun 명령이 섞여 실행되지 않게 한다. `/v:off`는 레지스트리에서 지연 확장을 켠 PC에서 인자의 `!...!`가 값으로 바뀌어 명령이 실행되는 것을 막는다(직접 시험: `/v:on`이면 `%*`를 넘기는 배치 파일에서 인자에 적은 명령이 실행됐다) | https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/cmd | `/s`는 `/c` 뒤 글의 첫 따옴표와 마지막 따옴표만 벗긴다. `/d`는 AutoRun 명령을 끄고 `/v:off`는 지연 환경 변수 확장을 끈다. `&`, 파이프, 괄호 같은 특수 문자는 따옴표로 감싸야 한다. |
| `windowsVerbatimArguments: true` | Node가 따옴표를 다시 붙이면 위의 명령줄이 달라진다 | https://nodejs.org/docs/latest-v24.x/api/child_process.html#child_processspawncommand-args-options | 켜면 Windows에서 인자에 따옴표나 이스케이프를 더하지 않는다. |
| `.cmd`, `.bat`에서 `"`, `%`, 줄바꿈, NUL 거부 (자체 결정) | 따옴표로 감싸도 `"` 뒤의 `&` 명령이 실행되고 `%PATHEXT%`가 값으로 바뀐다(직접 시험: Windows 11, 2026-12-25). 부작용은 이런 인자를 `.cmd`에 줄 수 없는 것이다 | 공식 문서에 없음 (https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/cmd 는 `%이름%`이 값으로 바뀐다고만 적는다) | 직접 시험한 결과가 근거다. 그대로 전달되는 문자는 `apps/runner/test/command.test.ts`가 검사한다 |
| 프로그램은 `PATH`의 절대 경로에서만 찾음 (자체 결정) | 작업 폴더에는 Claude가 만든 파일이 있어 가짜 `python.exe`가 실행될 수 있다. 부작용은 상대 경로로 적은 명령이 실패하는 것이다 | 공식 문서에 없음 | 자체 결정한 값이다 |
| 있는지를 `lstat`으로 확인 | Store 연결용 `python.exe`를 없는 것으로 보고 뒤쪽 폴더의 다른 프로그램을 고르지 않는다 | https://nodejs.org/docs/latest-v24.x/api/fs.html#fslstatpath-options-callback (Store 연결용 파일은 공식 문서에 없음) | 링크면 가리키는 파일이 아니라 링크 자체의 정보를 준다. 직접 시험: 이 PC의 `%LOCALAPPDATA%\Microsoft\WindowsApps\python.exe`는 `lstat`에 링크로 나오고 `stat`은 `EACCES`다. |
| 환경 변수는 정해진 이름만 넘김 (자체 결정) | Runner의 토큰이나 API 키가 스크립트로 새지 않게 한다. 부작용은 다른 변수가 필요한 스크립트가 실패하는 것이며 이름을 더한다 | https://nodejs.org/docs/latest-v24.x/api/child_process.html#child_processspawncommand-args-options | Windows의 환경 변수 이름은 대소문자를 구분하지 않고, `env`에 대소문자만 다른 키가 있으면 사전 순서의 첫 항목만 넘어간다. |
| `NoDefaultCurrentDirectoryInExePath=1`을 스크립트의 환경 변수에 넣음 | 없으면 배치 파일이 이름만 적은 `python`을 `PATH`보다 작업 폴더에서 먼저 찾아, 작업 폴더의 `python.cmd`가 실행된다(직접 시험). 이 프로세스와 그 자식에만 적용되고 PC 설정은 바꾸지 않는다. 부작용은 작업 폴더의 파일을 실행하려면 `.\이름`으로 적어야 하는 것이다 | https://learn.microsoft.com/en-us/windows/win32/api/processenv/nf-processenv-needcurrentdirectoryforexepathw | `cmd.exe`는 이 함수로 현재 폴더를 검색할지 정한다. 이름에 `\`가 없으면 변수의 값이 아니라 있는지를 보며, 있으면 `PATH`만 검색한다. |
| 긴 명령줄은 거부하지 않고 실행에 맡김 (자체 결정) | 넘으면 0이 아닌 코드로 끝나 실패로 드러난다(직접 시험: Windows 11, 인자 8000자는 실행되고 8300자는 실행되지 않고 종료 코드 1) | https://learn.microsoft.com/en-us/troubleshoot/windows-client/shell-experience/command-line-string-limitation | 명령 프롬프트에서 쓸 수 있는 글은 8191자까지이며 배치 파일 처리에도 적용된다. |

아래는 Runner의 작업 실행(`apps/runner/src/jobs.ts`, `store.ts`, `processes.ts`)이다. `<데이터 폴더>/runner/` 아래에만 파일을 만들고 레지스트리, 작업 스케줄러, 권한은 바꾸지 않는다. 되돌리려면 해당 값을 고치고, 만든 파일은 작업 폴더나 `runner.log`를 지운다. 확인 날짜는 2026-12-26이다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `spawn`의 `windowsHide: true`, `stdio: ['ignore', 'pipe', 'pipe']`, `detached`는 쓰지 않음 | 콘솔 창을 띄우지 않고, 입력을 기다리며 멈추지 않게 하고, 출력을 한도까지 직접 센다. `detached`면 콘솔 창이 따로 생기고 Runner가 죽어도 프로그램이 남는다. 부작용은 Runner가 죽으면 직접 띄운 프로그램도 끝나는 것이다(직접 시험: 2026-12-25) | https://nodejs.org/docs/latest-v24.x/api/child_process.html#child_processspawncommand-args-options | `windowsHide`는 Windows의 콘솔 창을 숨긴다. Windows에서 `detached`면 부모가 끝나도 자식이 계속 돌 수 있고 콘솔 창을 따로 가진다. |
| 출력을 받는 대로 동기로 `output.log`에 씀 (자체 결정) | 메모리에 쌓지 않고, 쓰지 못한 것을 바로 안다. 부작용은 디스크가 느리면 그동안 Runner의 다른 일도 기다리는 것이다 | https://nodejs.org/docs/latest-v24.x/api/child_process.html#child-process | pipe의 용량은 제한돼 있어, 출력을 읽지 않으면 자식 프로세스는 pipe가 빌 때까지 기다린다. |
| `exit` 뒤 2초 안에 `close`가 없으면 끝냄 (`CLOSE_WAIT_MS`, 값은 자체 결정) | 본체가 띄운 프로그램이 출력을 물려받아 붙잡고 있으면 `close`가 오지 않아 작업이 영원히 `running`이 된다. 부작용은 그 프로그램의 이후 출력을 잃는 것이다 | https://nodejs.org/docs/latest-v24.x/api/child_process.html#event-exit , https://nodejs.org/docs/latest-v24.x/api/child_process.html#event-close | `exit` 때는 stdio가 아직 열려 있을 수 있다. 여러 프로세스가 같은 stdio를 나눠 쓸 수 있어, `close`는 프로세스가 끝나고 stdio도 닫힌 뒤에 온다. |
| `<SystemRoot>\System32\taskkill.exe /PID <pid> /T /F` | 스크립트가 띄운 프로그램까지 끝낸다. 절대 경로로 불러 `PATH`의 다른 프로그램이 실행되지 않게 한다. 부작용은 저장할 틈 없이 끝나는 것이다. 되돌릴 수 없다 | https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/taskkill | `/pid`는 끝낼 프로세스를 정하고, `/f`는 강제로 끝내며, `/t`는 그 프로세스와 그것이 띄운 자식까지 끝낸다. |
| `taskkill`을 부르기 직전에 `process.kill(pid, 0)`으로 확인. 이미 없으면 부르지 않고 종료 코드를 남기고, 불렀으면 `null` | 강제로 끝난 프로세스의 종료 코드도 1이고 `taskkill`의 답으로는 스스로 끝났는지 알 수 없다. 부작용은 확인한 뒤 `taskkill`이 끝내기 전에 스스로 끝난 프로그램도 `null`이 되는 것이다 | https://nodejs.org/docs/latest-v24.x/api/process.html#processkillpid-signal (taskkill의 종료 코드는 공식 문서에 없음) | 신호 0은 프로세스가 있는지 시험하는 데 쓸 수 있고, pid가 없으면 오류를 던진다. 직접 시험(Windows 11, 2026-12-26): `taskkill /T`는 없는 pid면 128이지만, 본체를 끝냈어도 짧게 사는 자식이 그 사이 사라지면 128이다. `apps/runner/test/jobs.test.ts`가 두 경우를 검사한다 |
| 종료 재시도 5초(`KILL_RETRY_MS`), `taskkill` 한 번의 제한 10초 (자체 결정) | 한 번 실패했다고 프로그램을 남겨 두지 않고, 멈춘 `taskkill`이 결과를 붙잡지 않게 한다 | https://nodejs.org/docs/latest-v24.x/api/child_process.html#child_processexeccommand-options-callback | `timeout`이 0보다 크면, 자식이 그 시간(ms)보다 오래 돌 때 부모가 `killSignal`을 보낸다. `execFile`도 같은 옵션을 받는다. |
| 타이머는 한 번에 2,147,483,647 ms까지, 더 길면 나눠 기다림 (`MAX_TIMER_MS`) | 넘겨서 부르면 1 ms 뒤에 울려 작업이 곧바로 시간 초과가 된다 | https://nodejs.org/docs/latest-v24.x/api/timers.html#settimeoutcallback-delay-args | `delay`가 2147483647보다 크거나 1보다 작으면 1로 바꾼다. |
| `job.json`, `result.json`은 임시 파일, `fsync`, 이름 바꾸기 순서로 저장. 이름 바꾸기와 두 파일의 읽기는 `EPERM`, `EACCES`, `EBUSY`면 20 ms 간격으로 5번 다시 함(자체 결정) | 도중에 꺼져도 일부만 써진 파일이 보이지 않는다. 다른 프로그램이 파일을 잠깐 열고 있어도 멀쩡한 작업을 실패로 만들지 않는다. 만드는 파일은 작업 폴더 안에만 있으며 폴더를 지우면 되돌아간다. 부작용은 다시 하는 동안 최대 약 0.1초 멈추는 것이다 | https://nodejs.org/docs/latest-v24.x/api/fs.html#fsfsyncfd-callback , https://nodejs.org/docs/latest-v24.x/api/fs.html#fsrenameoldpath-newpath-callback | `fsync`는 연 파일의 데이터를 저장 장치에 내리도록 요청한다. `rename`은 이미 있는 파일을 덮어쓰고, 그 자리에 폴더가 있으면 오류다. |
| 출력은 UTF-8로 읽고, 맞지 않으면 UTF-8과 `euc-kr` 중 덜 깨지는 쪽을 씀 | PowerShell 5.1은 한글을 CP949로 출력한다(직접 시험). CP949는 글자의 시작을 바이트만으로 알 수 없어, 중간부터 읽을 때는 두 자리로 읽어 한글이 많은 쪽을 쓴다(자체 결정). 잘못된 바이트 하나 때문에 UTF-8 출력 전체가 깨지지 않게 둘을 비교한다. 부작용은 다른 인코딩의 출력이 깨져 보이는 것이다 | https://nodejs.org/docs/latest-v24.x/api/util.html#new-textdecoderencoding-options , https://nodejs.org/docs/latest-v24.x/api/util.html#textdecoderdecodeinput-options , https://encoding.spec.whatwg.org/ | `fatal`이면 잘못된 바이트에서 `TypeError`를 던지고, `stream: true`면 끝에서 잘린 글자를 내보내지 않고 보관한다. 표준의 `euc-kr`는 CP949 전체다. 직접 시험(Node 24.15.0): 완성형에 없는 `똠`(8C 63)은 읽지 못했고, 읽지 못한 바이트 일부는 U+FFFD가 아니라 제어 문자(U+0080~U+009F)가 되어 함께 센다 |
| 종료 코드 9009에 설명을 덧붙임 | Microsoft Store 연결용 `python.exe`는 설치 안내를 `Python `까지만 출력해 이유를 알 수 없다. 부작용은 스스로 9009로 끝나는 프로그램에도 설명이 붙는 것이다 | 공식 문서에 없음 | 직접 시험(Windows 11, 2026-12-26): Python이 없는 연결용 `python.exe`는 stderr에 `Python `만 쓰고 9009로 끝난다 |
