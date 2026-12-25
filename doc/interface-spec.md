# 인터페이스 정의서

최종 수정일: 2026-12-25
변경 요약: 새 문서. 업무 정의(`work.yaml`) 형식과 검증, `@hub/protocol`의 내부 인터페이스를 적었다.

지금 구현된 것은 `packages/protocol`(`@hub/protocol`)뿐이다. API, WebSocket, bridge 도구, hook, IPC는 아직 없다.

## 업무 정의 (work.yaml)

- `parseDefinition(yamlText)`: 성공하면 `{ ok: true, value }`, 실패하면 `{ ok: false, problems: [{ path, message }] }`. 예외를 던지지 않는다. `path`는 `steps.2.onFail.retryStep` 형식이고 YAML 문법 오류는 `path`가 빈 문자열이다.
- 모르는 키는 오류다. `__proto__` 키도 버리지 않고 오류로 돌려준다.
- YAML 경고(알 수 없는 태그 등)도 오류로 돌려주며 화면이나 stderr에 출력하지 않는다.
- `activationProblems(def)`: 정의는 맞지만 아직 실행할 수 없는 기능의 목록. 비어 있어야 활성화할 수 있다.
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

- 기본값: `timeoutSec` 600, `maxOutputBytes` 10485760(10 MiB), `idempotent` false, `onFail.max` 1
- `action` 값: `file.publish`, `git.merge`, `email.send`, `http.request`, `self.deploy`, `notify`
- `command`는 프로젝트에 등록한 명령의 이름이다. 명령 문자열은 쓸 수 없다.
- `run`, `output`, `show`, `artifact`는 상대 경로다. 절대 경로, `..`, 빈 조각, 점이나 공백으로 끝나는 조각은 거부한다.
- 같은 네 값에 제어 문자와 `: * ? < > | "`는 쓸 수 없다. 조각의 첫 점 앞이 Windows 장치 이름(`CON`, `PRN`, `AUX`, `NUL`, `COM1`~`COM9`, `LPT1`~`LPT9`, 위 첨자 `¹²³`)이면 확장자가 있어도 거부한다. 대소문자는 가리지 않는다.
- `inputs`, `targets`, `folder` 트리거의 절대 경로는 드라이브(`C:/`)나 공유 이름(`//서버/공유`)으로 시작해야 한다. `/x`는 거부한다.
- `output: commit`은 파일 산출물이 아니다.

### 단계 사이의 검증

- 단계 `id`와 파일 산출물 이름은 겹치지 않는다. 산출물 이름은 대소문자와 `/`, `\`를 구분하지 않고 비교한다.
- `show`와 `artifact`가 산출물을 가리킬 때는 `output`에 적은 글자 그대로 적어야 한다(대소문자, 구분자 포함).
- `needs`는 있는 단계만 가리키고 순환하지 않는다.
- `retryStep`은 자신이나 선행 단계(`needs`를 따라 거슬러 올라간 단계)다.
- `show`는 선행 단계의 산출물, 선행 단계의 id, `diff`, `review`만 쓸 수 있다.
- `action`의 `target`은 `targets`에 있어야 한다. `artifact`는 선행 단계가 만들고, 선행 승인 단계의 `show`에 있어야 한다.
- `local_only` 업무에는 `agent`, `collab` 단계를 쓸 수 없다.

### 아직 실행할 수 없는 기능 (`activationProblems`)

`manual` 이외의 트리거, `workspace`, `collab` 단계, `command`를 쓰는 `check` 단계, `by: mergePolicy` 승인, `file.publish` 이외의 `action`

## 내부 인터페이스 (`@hub/protocol`)

타입 정의만 있고 구현은 아직 없다. 원본은 `packages/protocol/src/ports.ts`, `states.ts`다.

| 인터페이스 | 메서드 | 약속 |
|---|---|---|
| `Clock` | `now(): number` | 엔진이 시각을 받는 곳 |
| `JobRunner` | `start(spec)`, `query(jobId)`, `kill(jobId)` | `start`는 같은 `jobId`로 두 번 불러도 한 번만 실행. `command`는 인자 배열 |
| `SessionTransport` | `send(workId, msg)`, `status(workId)` | `status`는 `offline`, `connected` |

상태 이름: `RunStatus`, `StepStatus`, `WorkStatus`, `MessageState`
