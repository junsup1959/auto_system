# 기능 정의서

최종 수정일: 2026-12-26
변경 요약: Hub를 띄우고 끄는 기능을 더했다. 앞서 실시간 이벤트, 화면이 쓸 HTTP API, 업무 복제, 삭제 영향 확인, 로그인과 사용자 만들기 명령을 더했다.

지금은 업무를 실행하고 API를 여는 Hub 프로세스(`apps/hub`), PC에서 사용자를 만드는 명령, 스크립트를 실행하는 Runner 프로세스(`apps/runner`)가 있고 화면은 없다. 주소와 요청, 응답은 [interface-spec.md](interface-spec.md)의 "API"에 있다. 사용자인지는 HTTP 요청에서 한 번 확인하며, 업무 관리와 실행의 함수는 다시 확인하지 않는다.

## Hub 띄우고 끄기

원본은 `apps/hub/src/main.ts`, `hub.ts`, `loop.ts`다. 순서는 [process-spec.md](process-spec.md)의 "Hub의 시작과 종료", 명령과 출력은 [interface-spec.md](interface-spec.md)의 "Hub 프로세스"에 있다.

| 항목 | 내용 |
|---|---|
| 목적 | 운영 폴더 하나의 업무를 계속 진행하고, 로그인한 사용자의 요청을 받는다 |
| 입력 | 운영 폴더. 그 안의 `config/settings.yaml` |
| 처리 | 1초마다, 그리고 사용자가 무엇을 바꾼 직후에 엔진이 다음 일을 한다. 뜰 때와 1시간마다 끝난 로그인과 휴지통에서 30일이 지난 업무를 지운다. 막혀서 못 지운 업무는 다음 시간에 다시 한다. 뜰 때 업무 폴더를 현재 버전과 맞춘다 |
| 출력 | 준비됐다는 안내와 주소, 요청과 오류의 기록 |
| 예외 | 설정이 틀리거나 포트를 열 수 없으면 고칠 곳을 알리고 끝난다. 다른 Hub가 있으면 요청을 받지 않고 기다린다. Runner가 없어도 뜨고 준비 상태에서 알린다. 다른 Hub가 이어받았으면 503으로 답하다가 끝난다 |
| 권한 | 이 PC에서만 열린다. PC에서 명령을 실행할 수 있는 사람이 띄운다 |

아직 없는 것: 자동으로 띄우기와 다시 띄우기, 기록을 파일로 남기기, 다른 프로세스가 끄기를 요청하는 방법, 세션과의 연결. 세션은 모두 연결되지 않은 것으로 보아 `agent` 단계는 기다린다.

## 로그인

원본은 `apps/hub/src/auth/`다. `POST /api/auth/login`, `/api/auth/logout`이 부르고, `GET /api/me`가 로그인한 사용자를 알려 준다. 명령의 사용법은 [user-manual.md](user-manual.md)에 있다.

### 사용자 만들기와 비밀번호 다시 정하기

| 항목 | 내용 |
|---|---|
| 목적 | 첫 사용자를 만들고, 비밀번호나 인증 앱을 잃었을 때 다시 정한다 |
| 권한 | PC에서 명령으로만. Hub가 운영 폴더의 lease를 가지고 있지 않을 때만 |
| 입력 | 사용자 이름(앞뒤 공백과 제어 문자 없이 1~100자), 비밀번호(12~1024자, 화면에 보이지 않게 두 번), 인증 앱의 6자리 코드 |
| 처리 | 20바이트 비밀값을 만들어 터미널에 한 번 보여 주고, 코드가 맞으면 저장한다. 그 코드의 시간 칸은 쓴 것으로 적는다. 다시 정하면 그 사용자의 모든 로그인을 끊는다 |
| 출력 | `auth.user_created` 또는 `auth.user_reset` 이벤트(`name`) |
| 예외 | 틀린 코드, 너무 짧거나 긴 비밀번호, 만들 때 이미 있는 이름, 다시 정할 때 없는 이름, 취소(Ctrl+C. 코드를 넣은 뒤 저장하기 직전까지)는 아무것도 저장하지 않는다 |

### 로그인, 세션, 로그아웃

| 항목 | 내용 |
|---|---|
| 입력 | 이름, 비밀번호, 6자리 코드, 접속한 IP |
| 처리 | 비밀번호는 Argon2id, 코드는 TOTP(30초, 6자리, SHA-1, 앞뒤 1칸)로 확인한다. 한 번 받은 시간 칸과 그 앞의 코드는 받지 않는다. 코드를 쓴 것과 세션을 만드는 것은 한 트랜잭션이라, 같은 코드로 동시에 두 번 보내도 세션은 하나다 |
| 출력 | 쿠키 값(32바이트 무작위)과 만료 시각(14일, 늘어나지 않음). DB에는 쿠키 값의 sha256만 둔다 |
| 실패 | 이름, 비밀번호, 코드 중 무엇이 틀렸는지 알리지 않고 모두 `invalid`다. 없는 이름도 같은 Argon2 계산을 한 번 한다 |
| 로그아웃 | 그 세션만 끊는다. 그 세션으로 열린 실시간 연결도 바로 끊는다. `check`는 만료됐거나, 로그아웃했거나, 비밀번호를 다시 정한 세션을 받지 않는다 |

### 시도 제한

| 항목 | 내용 |
|---|---|
| 제한 | 15분 안의 실패가 IP마다 5번, 이름마다 20번이면 계산 없이 `limited`와 풀릴 때까지의 초를 돌려준다. 없는 이름도 똑같이 센다. 이름은 코드 포인트로 101자까지 구분한다 |
| IP를 세는 단위 | IPv6는 앞 64비트(/64)다. 한 기기가 그 안의 주소를 마음대로 바꿀 수 있기 때문이다. zone id(`%...`)와 표기 방식(`::`, 대문자)은 무시한다. IPv4를 담은 주소(`::ffff:a.b.c.d`)는 그 IPv4로 센다. 주소로 읽을 수 없는 글자는 그대로 센다. 이벤트에는 전체 주소를 남긴다 |
| 세는 때 | 계산을 기다리기 전에 센다. 성공하면 그 IP의 횟수를 지우고, 이름의 횟수에서는 그 시도만 뺀다 |
| 계산 | 한 번에 하나만 한다. 계산 중이거나 기다리는 시도가 20개면 그다음은 `limited`(1초)다. 이때는 횟수에 넣지 않는다 |
| 보관 | 메모리에만 둔다. Hub를 다시 켜면 풀린다. 계산을 받아 준 시도만 세므로 15분에 쌓이는 양에 한도가 있다 |
| 이벤트 | 성공은 `auth.logged_in`(`ip`, `name`, `sessionId`), 로그아웃은 `auth.logged_out`, 실패는 `auth.login_failed`(`ip`, `name`). 실패는 어디서 오든 15분에 100건까지만 하나씩 남기고, 넘으면 `auth.login_failed_many`(`limit`)를 15분에 한 번만 남긴다. 로그인하지 않은 쪽이 IPv6 주소와 이름을 바꿔 가며 지울 수 없는 이벤트를 끝없이 늘리지 못하게 하기 위해서다. 제한과 답은 그대로다. 막힌 시도는 누가 보내든 15분에 한 번만 `auth.login_limited`(`ip`, `name`)를 남긴다. 실패와 막힘의 `name`은 그런 사용자가 있을 때만 남긴다. 이름 칸에 잘못 넣은 비밀번호가 지울 수 없는 기록에 남지 않게 하기 위해서다. 답은 이름이 있든 없든 같다 |
| 이미 로그인한 기기 | 제한은 새 로그인에만 걸린다. 다만 다른 곳에서 내 이름으로 계속 틀리면 새 로그인이 막힌다 |

## 업무 관리

원본은 `apps/hub/src/works/`다.

### 저장 (만들기, 고치기, 되돌리기)

| 항목 | 내용 |
|---|---|
| 목적 | 업무 정의를 버전으로 남긴다. 저장한 버전은 고치지 않는다 |
| 입력 | `work.yaml` 본문, 파일 목록(`instructions.md`, `scripts/**`, `templates/**`, UTF-8 글자). 고치기와 되돌리기는 바탕 버전도 받는다 |
| 처리 | 정의를 검증하고 버전 폴더 `data/versions/<workId>/<version>/`, DB, `works/<workId>/`(git 커밋) 순서로 저장한다. 되돌리기는 옛 버전의 내용을 새 버전으로 저장한다 |
| 출력 | 버전 번호. 새 업무는 `draft`다 |

거부하는 경우(아무것도 저장하지 않는다):

- 해석하거나 검증할 수 없는 정의, 위 목록 밖의 파일, `.git`이 들어간 경로, 대소문자만 다른 파일 이름, Windows 폴더 이름으로 쓸 수 없는 ID: `InvalidDefinition`
- 만들 때 이미 쓴 적 있는 ID(영구 삭제한 업무 포함)
- 고칠 때 업무 ID를 바꾼 경우, 보관하거나 휴지통에 있는 업무
- 바탕 버전이 현재 버전이 아닌 경우: `VersionConflict`
- 되돌릴 버전 폴더의 내용이 저장한 뒤 바뀐 경우
- `active`, `paused` 업무를 고치거나 되돌린 결과가 아래 "활성화"의 검사를 통과하지 못하는 경우: `InvalidDefinition`. 초안은 검사 없이 저장한다
- 이전 정의나 새 정의가 `workspace.kind: git`인데 `project`를 바꾼 경우: `InvalidDefinition`(`project`)
- 파일 이름이 다른 파일의 폴더 이름이거나 대소문자만 다른 폴더 이름이 있는 경우, UTF-8로 저장할 수 없는 글자(짝 없는 서로게이트)가 있는 경우: `InvalidDefinition`
- `data/versions/<workId>`가 링크나 junction인 경우

저장할 때 함께 바뀌는 값:

- 단계(승인 규칙 포함), 대상, `scripts/`의 내용이 바뀌면 `automation_level`을 `L2`로 되돌린다. 이름, 트리거, 지침, 양식만 바꾸면 그대로다.
- `type`이나 `dataPolicy`가 바뀌면 `restart_required`를 켠다. 이 값을 끄는 기능은 아직 없다.
- 이전 버전 폴더가 없거나 바뀌었거나 검증을 통과하지 않으면 바뀐 것으로 보고 `L2`로 되돌린 뒤 저장한다.

`works/<workId>/`는 버전 폴더의 사본이다. 저장이나 영구 삭제 때마다 영구 삭제하지 않은 모든 업무의 폴더를 현재 버전과 비교해 다르면 다시 쓴 뒤 커밋한다. 이 일은 저장이 돌아온 뒤에 하며, 기다리는 저장이 여러 번이면 마지막 내용을 한 번에 커밋한다. 쓰지 못한 업무는 `works.copy_failed`를 남기고 그 업무 폴더만 커밋에서 뺀다. git 커밋 실패는 `works.git_failed`다.

### 상태 변경

| 기능 | 조건과 처리 |
|---|---|
| 활성화(`activate`, `active`로 변경) | 현재 버전이 아직 실행할 수 없는 기능을 쓰거나, `script`, `check` 단계의 `run` 파일이 그 버전의 `scripts/`에 없으면(`steps.N.run`) 상태를 바꾸지 않는다. 초안, 일시정지, 보관에서 켤 때 모두 같다 |
| 일시정지 | `active`에서만 |
| 보관 | `succeeded`, `failed`, `cancelled`가 아닌 실행이 있으면 거부한다 |
| 휴지통 | 초안이나 보관에서만. `work_done`으로 이 업무를 기다리는(휴지통에 없는) 업무가 있으면 거부한다. 같은 트랜잭션에서 업무 토큰을 모두 폐기한다 |
| 복원 | 휴지통의 업무는 지우기 전 상태(`draft` 또는 `archived`)로 돌아간다. 검증 없이 활성화되지 않는다. 보관한 업무는 활성화의 검사를 거쳐 `active`가 된다 |
| 복제 | 현재 버전에서 `id`, `name`만 바꿔 새 초안을 만든다 |
| 삭제 전 영향 | 끝나지 않은 실행 수, 남는 외부 반영 기록 수, 기다리는 업무 |
| 우선순위 | 정수. 영구 삭제하지 않은 업무면 바꾼다 |
| 영구 삭제 | 휴지통에서만. 저장한 정의, 메시지 본문, 산출물 경로와 파일, 실행 요청, 단계 결과와 의견, 스크립트의 출력과 기록(작업 폴더), 로그 경로를 지운다. 스크립트가 아직 돌 수 있으면 아무것도 지우지 않고 거절한다. 지우지 못한 파일은 경로와 이유를 돌려준다. 승인 기록(`approvals`), 이벤트, 외부 반영 기록은 감사 기록으로 남기므로 그 안의 내용은 남는다. `works/`의 git 이력에도 남는다. 순서는 [process-spec.md](process-spec.md) 참고 |

휴지통에 넣은 지 30일이 된 업무의 영구 삭제와 남은 파일의 정리는 `purgeExpired`가 한다. Hub가 뜰 때와 1시간마다 부른다.

영구 삭제한 업무는 다시 영구 삭제(남은 파일 정리) 말고는 모든 기능이 거부한다. API에서는 지우지 못한 파일이 남은 동안만 다시 영구 삭제할 수 있다.

아직 없는 것: 병합되지 않은 커밋의 확인, 공동 목표의 영향.

### 프로젝트

API로 `id`와 이름을 등록한다. `Works`는 등록되지 않은 프로젝트를 가리키는 업무를 만들거나 고치거나 되돌리지 않는다. 저장과 같은 트랜잭션에서 확인한다. 오타로 프로젝트가 늘지 않게 하기 위해서다.

## 화면이 읽는 것

| 기능 | 내용 |
|---|---|
| 첫 화면 상태 | 프로젝트, 업무, 끝나지 않은 실행과 업무마다 마지막 실행, 대기 중인 승인, 마지막 이벤트 번호를 한 시점의 것으로 준다 |
| 실행 상세 | 단계, 작업, 산출물, 승인과 보여 준 것, 메시지 상태, 마지막 이벤트 200개 |
| 산출물 내려받기 | 사본의 해시를 확인한 파일만 내려받기로 보낸다. 바뀌었거나 없으면 내용을 보내지 않는다. 확인한 뒤 사본을 바꿔치거나 지워도 안전하지만, 보내는 동안 다른 프로그램이 같은 파일에 덮어쓰는 것은 알아내지 못한다 |
| 실시간 이벤트 | 새 이벤트를 커밋한 뒤 바로 보낸다. 끊겼다가 다시 연결하면 놓친 것부터 순서대로 보낸다. 10,000건보다 많이 놓쳤거나 DB를 되돌렸으면 첫 화면 상태를 다시 읽으라고 알린다. 연결은 20개까지다 |

영구 삭제한 업무의 것은 위의 어디에도 나오지 않는다. 다만 실시간 이벤트는 번호가 비지 않게 이름, id, 시각을 보내고 내용은 비운다.

## 업무 실행

`Engine`이 활성 업무를 실행한다. 지금은 `script`, `check`, `agent`, `approval` 단계와 `action` 단계의 `file.publish`를 진행한다. `agent`를 실제 세션과 잇는 구현은 아직 없다. 처리 순서와 예외는 [process-spec.md](process-spec.md)의 "실행 흐름", 함수와 스크립트 규격은 [interface-spec.md](interface-spec.md), 호출 순서는 [interface-diagram.md](interface-diagram.md)에 있다.

| 기능 | 내용 |
|---|---|
| 실행 | 활성 업무만. 업무마다 1건씩 진행하고 나머지는 만든 순서대로 기다린다. 시작 요청에는 요청 id가 있어, 같은 요청을 다시 보내도 실행은 하나다. 같은 id를 다른 업무나 요청 글에 쓰면 거절한다 |
| 이어 가기 | Hub가 어느 때 꺼져도 다시 띄우면 저장된 상태에서 이어 간다. 이미 끝난 스크립트, 보낸 지시, 저장한 파일은 되풀이하지 않는다. 결과를 알 수 없으면 `needs_check`나 `unconfirmed`로 두고 사용자에게 맡긴다. 자리마다의 처리는 [process-spec.md](process-spec.md)의 "강제 종료와 이어 가기" |
| 재시도 | 단계의 `onFail`대로 `max`번까지. 지정이 없으면 바로 실패한다 |
| 지시 | `agent` 단계의 목표, 요청, 열려 있는 수정 요청, 지난 실패, 지침, 앞 단계 결과를 업무의 세션에 한 번 보낸다. 세션이 없으면 연결될 때까지 기다린다. 동시에 일하는 업무는 기본 2개다 |
| 보고 | 자기 업무의 진행 중인 단계만 완료나 실패로 보고할 수 있다. 완료는 정의한 산출물이 있어야 한다. 같은 보고가 두 번 와도 결과가 같다 |
| 재전송 | 제한 시간(기본 120초) 안에 수신 확인이 없는 지시를 사용자가 다시 보낸다. 자동으로 보내지 않는다 |
| 취소 | 끝나지 않은 실행. 실행 중인 스크립트를 죽이고 늦게 온 결과는 반영하지 않는다. 결과를 모른다고 했던 스크립트도 실제로 돌고 있으면 죽인다 |
| 확정 | 결과를 알 수 없는 단계(`needs_check`)를 사용자가 성공이나 실패로 정한다. 성공은 산출물이 있어야 한다. 스크립트가 아직 돌거나, 결과가 확인됐거나, Runner에 물을 수 없으면 성공으로 확정할 수 없다. 실패로 확정하면 아직 도는 스크립트를 죽인다. 승인 단계는 성공으로 확정할 수 없다. 저장 단계는 저장을 시도한 기록이 있어야 성공으로 확정할 수 있다. 정의를 읽을 수 없으면 실패로만 확정할 수 있다 |
| 다룰 수 없는 실행 | 이 버전이 모르는 정의, 단계, 상태를 만난 실행은 멈추고 이유와 함께 `needs_check`로 둔다. 취소는 항상 할 수 있다 |
| 이어서 진행 | `needs_check`인 실행을 사용자가 멈춘 자리에서 다시 진행하게 한다(`resumeRun`). 결과를 정하지 않으며, 여전히 알 수 없으면 다시 `needs_check`가 된다 |

## 스크립트 실행

원본은 `apps/runner/src/jobs.ts`의 `Jobs`다. Runner 프로세스가 pipe로 받은 요청마다 부른다. 토큰을 아는 쪽만 요청할 수 있다. 요청과 응답은 [interface-spec.md](interface-spec.md)의 "IPC", 함수와 작업 폴더의 파일은 같은 문서의 "Runner의 작업 실행"에 있다.

| 항목 | 내용 |
|---|---|
| 목적 | 등록한 스크립트를 한 번만 실행하고, 끝난 방식과 출력을 파일로 남긴다 |
| 입력 | `JobSpec`: 작업 id, 명령(인자 배열), 작업 폴더, 환경 변수, 제한 시간(초), 출력 한도(바이트) |
| 처리 | 기록을 저장하고, 프로그램을 띄우고, pid와 시작 시각을 기록에 더하고, 끝나면 결과를 저장한다. stdout과 stderr는 받은 순서대로 한 파일에 바로 쓴다. 무엇을 실행할지는 판단하지 않는다 |
| 출력 | `running`, `exited`(종료 코드, 시간 초과, 출력 초과, 출력의 끝 8000자, 로그 경로), `unknown` 중 하나 |
| 중복 | 도는 중이거나 끝난 작업을 다시 시작해도 아무 일도 하지 않는다. 결과를 알 수 없는(`unknown`) 작업은 이전 결과와 출력을 지우고 다시 실행한다 |
| 제한 시간 | 지나면 후손까지 끝내고 `timedOut: true`다. PC가 절전이던 시간도 들어간다 |
| 출력 한도 | 넘은 바이트는 버리고 후손까지 끝내며 `outputExceeded: true`다. 정확히 한도만큼이면 정상이다 |
| 종료 요청 | 후손까지 끝낸다. 듣지 않으면 5초마다 다시 하면서 처음과 12번째마다 `runner.log`에 남기고, 실제로 끝나기 전에는 `running`이다. 모르는 작업과 끝난 작업에는 아무 일도 하지 않는다 |
| 종료 코드 | 제한 시간, 출력 한도, 종료 요청으로 끝냈으면 `null`이다. 끝내기 직전에 프로그램이 이미 없으면 끝내지 않고 그 종료 코드를 남긴다. `taskkill`을 한 번이라도 불렀으면 `null`이다 |
| 남은 프로그램 | 본체가 끝난 뒤 본체가 띄운 프로그램이 출력을 붙잡고 있으면 2초 뒤 연결을 닫고 끝낸다. 그 프로그램은 끄지 않으며 그 뒤의 출력은 남지 않는다 |
| 예외 | 작업 폴더나 기록을 만들 수 없으면 예외이고 실행하지 않은 것이다. 그 밖에는 모두 `exited`, `exitCode: null`이며 `outputTail`에 이유가 있다: 프로그램을 찾거나 띄울 수 없음, 작업 폴더가 없음, pid를 기록할 수 없음, 출력을 읽거나 기록할 수 없음(디스크가 가득 참 등). 뒤의 두 경우는 프로그램을 끝낸다 |
| 프로그램이 없음 | 종료 코드가 9009면 그대로 남기고, 보통 프로그램이 설치돼 있지 않다는 뜻임을 `outputTail`에 덧붙인다 |
| 결과를 읽을 수 없음 | 다른 프로그램이 `result.json`을 잠그고 있으면 잠깐 다시 해 보고, 그래도 안 되면 조회와 시작이 모두 예외다. `unknown`으로 답하지 않으므로 끝난 작업이 다시 실행되지 않는다 |
| 결과를 저장할 수 없음 | Runner가 떠 있는 동안 메모리의 결과로 답하고 `runner.log`에 남긴다. `shutdown`을 받으면 다시 저장해 보고, 그래도 안 되면 끄지 않는다. 저장하지 못한 채 강제로 끝나면 `unknown`이다 |
| Runner가 다시 뜸 | 결과 없이 남은 작업의 프로그램이 아직 돌면 `running`으로 답하고 다시 실행하지 않는다. 모두 끝나면 `unknown`이다. 제한 시간과 종료 요청도 적용되지만 종료 코드를 알 수 없어 결과는 항상 `unknown`이다. 절차는 [process-spec.md](process-spec.md)의 "Runner가 죽었다가 다시 떴을 때" |
| 비밀 | 환경 변수는 이름만 남긴다. 스크립트가 스스로 출력한 값은 거르지 않는다 |

알려진 한계: 중간 프로세스가 먼저 끝난 후손은 `taskkill`이 찾지 못해 남을 수 있다. 다시 뜬 Runner도 그런 후손은 찾지 못한다. Runner보다 권한이 높은 후손(관리자 권한으로 띄운 프로그램 등)은 `taskkill`이 거부당해 끝내지 못한다. 본체가 끝났으면 그 프로그램이 살아 있어도 작업은 `exited`다.

## 승인

원본은 `apps/hub/src/approvals/approvals.ts`다. 지금은 `approval` 단계의 승인(`kind`는 `step`)만 있다.

| 항목 | 내용 |
|---|---|
| 목적 | 사용자가 본 내용에만 승인이 적용되게 한다 |
| 입력 | 승인 id, 판정(`approve` 승인, `changes` 수정 요청, `reject` 반려), 사유, 화면에 보여 준 `artifactHash`, 판정한 사람, 경로(`web`) |
| 처리 | 보여 줄 목록의 이름과 sha256으로 만든 해시에 묶는다. 판정은 확인과 반영이 한 트랜잭션이다. 흐름은 [process-spec.md](process-spec.md)의 "`approval` 단계" |
| 수정 요청 | 같은 승인 단계가 승인되거나 새 요청을 받을 때까지 열려 있고, 그동안 `onReject.retryStep` 단계의 모든 새 지시에 들어간다 |
| 출력 | `{ applied, state }`. 승인 기록에는 사유, 판정한 사람, 경로, 시각이 남고 단계 결과에는 `{ verdict, reason, approvalId }`가 남는다 |
| 예외 | 형식이 맞지 않는 판정(객체가 아님, 빈 `artifactHash`나 `by`, `web`이 아닌 `via`), 없는 승인, 모르는 판정, 반려와 수정 요청의 빈 사유, 10,000자를 넘는 사유(자체 결정), `onReject`가 없는 단계의 수정 요청, 승인을 기다리지 않는 단계는 오류이고 아무것도 바뀌지 않는다. 이미 끝난 승인은 `applied: false`와 그 상태를 돌려준다. 해시가 다르거나 승인할 때 사본이 손상됐으면 `invalidated`가 되고 새 승인이 생기며, 이유를 나눠 남긴다. 실행이 `needs_check`가 되면 기다리던 승인은 무효가 되고, 확정해 `running`으로 돌아오면 새 승인이 생긴다 |
| 권한 | 호출하는 쪽이 사용자인지 확인하는 검사는 아직 없다. 세션의 요청(`ack`, `completeStep`, `failStep`)으로는 판정할 수 없다 |

`show`는 선행 단계에서만 찾는다. `diff`와 `review`는 아직 보여 줄 내용이 없어, 같은 이름의 선행 단계나 선행 산출물이 없으면 활성화할 수 없다(`steps.N.show.M`).

## 외부 반영

원본은 `apps/hub/src/effects/publish.ts`와 `apps/hub/src/engine/steps/action.ts`다. 지금은 `file.publish`만 있다. 다른 동작을 쓰는 업무는 활성화할 수 없다.

| 항목 | 내용 |
|---|---|
| 목적 | 승인한 산출물을 `targets`에 등록한 폴더에 한 번만 저장한다 |
| 입력 | 단계의 `artifact`와 `target`. 내용은 항상 보관한 사본에서 가져오고 `out/`의 파일은 읽지 않는다 |
| 처리 | 승인과 사본을 확인하고, 저장할 경로를 먼저 기록한 뒤 복사하고, 저장한 파일의 해시를 확인한다. 순서와 도중에 꺼졌을 때의 처리는 [process-spec.md](process-spec.md)의 "`action` 단계" |
| 출력 | 단계 결과 `{ path, sha256 }`과 `effects` 1건 |
| 이름 | `artifact`의 파일 이름. 이미 있으면 `report (2).docx`, `report (3).docx`처럼 비어 있는 이름을 쓴다. 같은 폴더(링크를 푼 경로로 비교)에서 끝나지 않은 다른 저장(`planned`, `needs_check`)이 정해 둔 이름도 있는 것으로 본다 |
| 예외 | 승인이 맞지 않거나, 사본이 없거나 바뀌었거나, 폴더가 없거나 쓸 수 없으면 단계의 실패다. 저장했는지 알 수 없으면 `needs_check`로 두고 다시 저장하지 않는다. 복사를 시도한 뒤에는 폴더의 목록을 읽어 파일이 없는 것을 확인해야 실패이고, 폴더에 닿을 수 없으면 `needs_check`다. 이유에는 전체 경로를 적고, 모르는 오류는 `알 수 없는 파일 오류입니다 [코드]`로 적는다 |
| 확정 | 사용자가 `needs_check`를 확정하면 경로, 승인한 sha256, 저장할 경로에서 본 것(`found`), 본 시각(`foundAt`)을 남긴다. 확정할 때가 아니라 `needs_check`가 될 때 본 것이다 |
| 권한 | 모든 저장에 승인이 필요하다. 자동 승인 규칙은 아직 없다 |

- 대상 폴더의 파일은 덮어쓰거나 고치지 않는다. 일부만 써진 파일도 Hub의 코드는 지우지 않고 사용자에게 맡긴다. 폴더가 없어도 만들지 않는다.
- 이름은 Windows처럼 대소문자를 구분하지 않고 비교하며, 같은 이름의 폴더도 있는 것으로 본다. 번호는 마지막 확장자 앞에 붙인다(`a.tar (2).gz`). 확장자가 없거나 점으로 시작하는 이름은 끝에 붙인다(`.env (2)`). 이미 ` (2)`부터 ` (999)`로 끝나면 그 다음 번호를 쓴다. ` (2026)` 같은 큰 수는 번호로 보지 않는다. (자체 결정)
- `artifact`는 선행 승인 단계의 `show`에 산출물 이름이나 그 산출물을 만든 단계의 id로 있어야 한다. 그 항목이 실제로 같은 산출물을 가리키지 않으면 저장할 수 없다(`steps.N.artifact`).

## 산출물 사본

`ArtifactStore`는 파일을 내용의 sha256 이름으로 복사해 둔다. 임시 이름으로 쓰고 해시를 계산한 뒤 이름을 바꾸므로 원본이 바뀌어도 사본은 그대로고, 같은 내용은 하나만 남는다. `verify`는 사본을 다시 읽어 해시를 비교한다. 한글과 공백이 든 경로를 받는다.

`resolveInside(base, rel)`는 `rel`이 상대 경로이고 `base` 안에 있을 때만 절대 경로를 돌려준다. `..`, 드라이브, `:`(대체 데이터 스트림), Windows 장치 이름, 끝의 점과 공백, `base` 밖을 가리키는 링크와 junction, 끊어진 링크를 거부한다. 확인한 뒤에 링크가 바뀌는 것은 막지 못한다.

## 설정과 스크립트의 근거

스크립트 실행의 근거는 [interface-spec.md](interface-spec.md)의 "설정과 스크립트의 근거"에 있다. 아래는 업무 관리와 외부 반영의 근거이며 확인 날짜는 2026-12-25다. 만드는 파일은 `works/` 저장소(`.git` 포함), 버전 폴더, 산출물 사본이다. 레지스트리, 작업 스케줄러, 권한, PC의 git 설정은 바꾸지 않는다. git 설정은 모두 `apps/hub/src/works/git.ts`가 명령마다 `-c`로만 넘기며, 되돌리려면 해당 줄을 지운다. `works` 저장소는 폴더를 지우면 되돌아간다(이력도 사라진다).

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `git -c <이름>=<값>` | PC마다 다른 git 설정에 기대지 않고, 전역 설정을 고치지 않는다 | https://git-scm.com/docs/git#Documentation/git.txt--cltnamegtltvaluegt | `-c`로 넘긴 값은 설정 파일의 값을 덮어쓴다 |
| `user.name=hub`, `user.email=hub@localhost` (자체 결정) | 전역 작성자 설정이 없어도 커밋하고, 개인 정보를 넣지 않는다 | https://git-scm.com/docs/git-config#Documentation/git-config.txt-username | 두 값이 커밋의 작성자와 커미터가 된다. `GIT_AUTHOR_NAME` 같은 환경 변수가 있으면 그 값이 우선한다 |
| `core.hooksPath=/dev/null` | PC에 설정한 hook이 Hub의 커밋에서 실행되지 않게 한다. 직접 시험: Git for Windows 2.54.0에서 저장소의 `pre-commit`이 실행되지 않았다(`apps/hub/test/works-git.test.ts`) | https://git-scm.com/docs/git-config#Documentation/git-config.txt-corehooksPath | hook을 `$GIT_DIR/hooks` 대신 지정한 경로에서 찾는다 |
| `core.excludesFile=/dev/null` | 전역 무시 목록(`*.log` 등) 때문에 업무 파일이 커밋에서 빠지지 않게 한다 | https://git-scm.com/docs/git-config#Documentation/git-config.txt-coreexcludesFile | 추적하지 않을 경로 패턴 파일을 정하며, 기본값은 사용자 폴더의 `git/ignore`다 |
| `core.autocrlf=false` | 저장한 줄 끝을 바꾸지 않는다 | https://git-scm.com/docs/git-config#Documentation/git-config.txt-coreautocrlf | `true`면 작업 폴더는 CRLF, 저장소는 LF가 된다 |
| `git add --all -- . :(exclude)<workId>`, `git diff --cached --name-only` | 다 쓰지 못한 업무 폴더를 커밋에서 빼고, 올린 것이 있을 때만 커밋한다. 없으면 일부만 쓴 파일이 커밋된다 | https://git-scm.com/docs/gitglossary#Documentation/gitglossary.txt-pathspec | `exclude`(`!`, `^`) 지정자에 걸리는 경로는 대상에서 빠진다 |
| `core.longpaths=true` | 260자를 넘는 경로의 파일도 커밋한다. Git for Windows에만 있는 설정이다 | https://github.com/git-for-windows/git/blob/main/Documentation/config/core.adoc | Git for Windows의 내장 명령에서 긴 경로를 켠다. 기본값은 꺼짐이며 다른 도구는 긴 경로를 못 다룰 수 있다 |
| `commit.gpgsign=false` | 전역에서 서명을 켠 PC에서 암호 입력을 기다리거나 실패하지 않게 한다 | https://git-scm.com/docs/git-config#Documentation/git-config.txt-commitgpgSign | 모든 커밋에 GPG 서명을 할지 정한다 |
| `--git-dir=.git --work-tree=.`, `GIT_`로 시작하는 환경 변수 제거 (자체 결정) | `.git`이 망가졌거나 `GIT_DIR`이 있을 때 다른 저장소에 커밋하지 않는다 | https://git-scm.com/docs/git#Documentation/git.txt---git-dirltpathgt | `--git-dir`(또는 `GIT_DIR`)을 주면 상위 폴더에서 저장소를 찾는 동작이 꺼진다 |
| git을 `execFile`로 실행. 명령마다 제한 시간 30초, `windowsHide` (자체 결정) | 커밋하는 동안에도 Hub가 다른 일을 한다. 인자는 배열로 넘기고 셸을 쓰지 않는다. 멈춘 git 때문에 다음 커밋이 계속 기다리지 않고, 콘솔 창을 띄우지 않는다. 넘으면 `works.git_failed`다. 부작용은 바뀐 파일 이름의 목록이 1 MiB를 넘으면 커밋에 실패하는 것이다. 확인 날짜 2026-12-26 | https://nodejs.org/docs/latest-v24.x/api/child_process.html#child_processexecfilefile-args-options-callback | `shell`의 기본값은 `false`다. `timeout`을 넘기면 자식 프로세스에 신호를 보내 끝낸다. `windowsHide`는 Windows의 콘솔 창을 숨긴다. 출력이 `maxBuffer`(기본값 1 MiB)를 넘으면 끝낸다 |
| 만든 지 30초가 지난 git의 잠금 파일을 지우고 커밋을 한 번 더 함 (`apps/hub/src/works/git.ts`, 자체 결정) | Hub나 PC가 커밋 도중에 꺼지면 잠금이 남아 뒤의 커밋이 모두 실패한다. 30초는 위의 제한 시간이다. 부작용: Hub가 강제로 꺼진 뒤에도 30초 넘게 도는 git이나, 사용자가 `works/`에서 직접 오래 실행한 git의 잠금도 지운다. 되돌리려면 `commitAll`에서 `commitOnce`만 부른다. 확인 날짜 2026-12-26 | https://git-scm.com/docs/api-lockfile | git은 스스로 끝나거나 신호로 죽을 때 잠금 파일을 지운다. 강제 종료는 이 문서에 없다. 직접 시험: 잠금이 남아 있으면 `File exists`로 실패한다(`apps/hub/test/works-git-lock.test.ts`) |
| `fs/promises`의 `copyFile`에 `COPYFILE_EXCL` (`apps/hub/src/effects/publish.ts`) | 이름을 정한 뒤 다른 프로그램이 같은 이름을 만들어도 덮어쓰지 않는다. `rename`은 기존 파일을 덮어쓰므로 쓰지 않는다. 대상 폴더에 새 파일 1개를 만들며, 되돌리려면 그 파일을 지운다. 부작용: 복사하다 꺼지면 일부만 써진 파일이 남을 수 있어 `needs_check`로 확인받고, 복사하다 오류가 나면 Node가 쓰던 파일을 지우려 할 수 있다. 지웠고 폴더의 목록에 없으면 `failed`, 남았으면 `needs_check`라 결과는 사실과 같다. 이미 있던 남의 파일은 열기 전에 실패한다 | https://nodejs.org/docs/latest-v24.x/api/fs.html#fspromisescopyfilesrc-dest-mode, https://nodejs.org/docs/latest-v24.x/api/fs.html#fspromisesrenameoldpath-newpath | `COPYFILE_EXCL`이면 대상이 이미 있을 때 실패한다. 복사가 원자적이라는 보장은 없고, 대상을 연 뒤 오류가 나면 대상을 지우려고 시도한다. `COPYFILE_EXCL`을 예외로 두지 않으므로 이때도 적용된다고 본다. `fsPromises.rename`의 설명에는 덮어쓰기가 없고, 직접 시험한 결과 Windows 11, Node 24에서 기존 파일을 덮어쓴다 |
| 저장할 이름을 대소문자 구분 없이 비교 (`nextVersionName`) | 대소문자만 다른 이름은 Windows에서 같은 파일이다 | https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file | 이름의 대소문자가 구분된다고 가정하지 말라고 안내한다. `OSCAR`, `Oscar`, `oscar`는 같은 이름으로 본다 |
| 영구 삭제의 `fs/promises` `rm(recursive, force)`가 junction을 따라가지 않음 | 작업 공간이나 작업 폴더(`runner/jobs/<jobId>/`)에 만든 junction으로 다른 폴더가 지워지면 안 된다. 큰 폴더를 지우는 동안에도 Hub가 다른 일을 하게 비동기로 지운다. `maxRetries`는 기본값(0)이라 막힌 파일은 바로 남은 것으로 돌려주고 다음에 다시 한다. 확인 날짜 2026-12-26 | https://nodejs.org/docs/latest-v24.x/api/fs.html#fspromisesrmpath-options | `force`면 없는 경로를 무시하고 `recursive`면 폴더 안까지 지운다. 링크와 junction 처리는 공식 문서에 없음. 직접 시험: Windows 11, Node 24에서 안쪽 junction과 대상 자체가 junction인 경우 모두 링크만 지워졌다. `apps/hub/test/works.test.ts`가 검사한다 |

### 로그인

확인 날짜: 2026-12-26. 레지스트리, 작업 스케줄러, 권한은 바꾸지 않는다. 사용자와 세션은 `<운영 폴더>/data/hub.db`의 `users`, `auth_sessions`에만 저장한다. 되돌리려면 그 행을 지우는 코드가 없으므로 DB 파일을 지워야 하며 업무 기록도 함께 사라진다.

| 내용 | 이유, 없을 때, 부작용 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `crypto.argon2('argon2id')`, `memory` 65536(KiB), `passes` 3, `parallelism` 4, 16바이트 salt, 32바이트 결과 (`password.ts`, 값은 자체 결정) | 네이티브 패키지 없이 해시한다. 값이 낮으면 DB를 얻은 사람이 비밀번호를 더 빨리 맞춘다. 부작용: 계산마다 64 MiB와 0.1초쯤이 든다. 값을 바꿔도 저장한 해시는 그 안의 값으로 확인한다 | https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptoargon2algorithm-parameters-callback | 24.7.0에 추가됐다. `memory`는 1 KiB 블록 수이고 `nonce`는 무작위 16바이트 이상을 권한다 |
| 위 값의 세기 | 권장 최소보다 강해야 한다 | https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#argon2id | Argon2id는 최소 19 MiB, 2회, 병렬 1을 권한다 |
| TOTP 30초, 6자리, SHA-1, 앞뒤 1칸, 한 번 쓴 코드 거부 (`totp.ts`) | 인증 앱의 공통 규격이다. 1칸이 없으면 시계가 조금 다르거나 늦게 입력하면 실패한다. 부작용: 코드 하나가 최대 90초 동안 맞는다 | https://www.rfc-editor.org/rfc/rfc6238.txt | 기본 시간 칸은 30초이고 지연은 1칸까지 받기를 권한다. 성공한 코드는 두 번째로 받지 않아야 한다 |
| `otpauth://totp/...` 주소, 발급자 `나의 업무 자동화 구축`(자체 결정), 비밀값은 채움 문자 없는 base32 | 인증 앱에 넣는 값이다. 없으면 앱이 계정을 구분해 보여 주지 못한다 | https://github.com/google/google-authenticator/wiki/Key-Uri-Format | 라벨은 `발급자:계정`이고 `issuer` 인자와 같아야 하며, `secret`은 base32다 |
| 비밀번호 12자 이상 1024자 이하, 로그인 14일, IP 5번, 이름 20번, 15분, 대기 20개 (`auth.ts`, 자체 결정) | 설계 14장의 시도 제한이다. 비밀번호의 상한은 로그인 요청이 받는 길이와 같아서, 저장한 비밀번호로 로그인하지 못하는 일이 없다. 대기 상한이 없으면 요청을 쏟아부어 메모리를 늘릴 수 있다. 부작용: 여러 IP의 공격 중에는 새 로그인이 막힌다 | 공식 문서에 없음 | 자체 결정. `apps/hub/test/auth.test.ts`가 검사한다 |
| `node:crypto`의 `timingSafeEqual`, `randomBytes` | 코드와 해시를 비교하는 시간으로 값을 알아내지 못하게 하고, 비밀값을 추측하지 못하게 만든다 | https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptotimingsafeequala-b , https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptorandombytessize-callback | `timingSafeEqual`은 길이가 같은 두 값을 일정한 시간에 비교한다. `randomBytes`는 암호학적으로 강한 난수를 만든다 |
| IPv6는 /64, `::ffff:0:0/96`은 IPv4로 셈 (`auth.ts`의 `network`, 단위는 자체 결정) | 주소를 바꿔 가며 제한을 피하거나 대기열을 채우지 못하게 한다. 부작용: 같은 /64의 다른 기기는 횟수를 나눈다. 확인 날짜 2026-12-26 | https://www.rfc-editor.org/rfc/rfc4291.txt (2.5.1, 2.5.5.2) | 000으로 시작하지 않는 유니캐스트 주소의 인터페이스 ID는 64비트다. IPv4 매핑 주소는 0이 80비트, 1이 16비트, IPv4 32비트 순서다 |
