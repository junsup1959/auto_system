# 프로세스 정의서

최종 수정일: 2026-12-27
변경 요약: 실제 Claude 세션과의 연결을 더했다. 세션의 상태, 창을 열고 닫을 때, 확인 메시지, 도구 승인, 사용량의 순서다. 토큰이 바뀐 창의 거절과 답이 가는 중에 끝난 턴도 넣었다. 앞서 이어서 진행, 취소를 세션에 알리기, 늦은 보고, 되묻기, 질문과 답, 끝난 실행의 임시 폴더 정리를 더했다.

지금 구현된 것은 `apps/hub`의 lease, 상태 전이 함수, 업무 관리, 그리고 `script`, `check`, `agent`, `approval`, `action`(`file.publish`만) 단계를 진행하는 실행 엔진과 이를 띄우는 Hub 프로세스, 그리고 `apps/bridge`를 거친 Claude 세션과의 연결이다. 다른 `action`과 배포 절차는 아직 없다. `apps/runner`에는 작업을 실행하고, Runner가 죽었을 때 남은 작업을 되찾는 Runner 프로세스가 있다. Hub와 Runner를 자동으로 띄우고 감시하는 프로세스는 아직 없다.

## 실행 권한 (lease)

새 Hub와 이전 Hub가 같은 DB를 쓸 수 있으므로, 쓰기는 lease를 가진 Hub만 한다. 원본은 `apps/hub/src/db/lease.ts`다. 저장 위치는 `leases` 테이블의 `hub` 행이며 `holder`(Hub 프로세스마다 고유), `epoch`(번호), `expires_at`을 담는다.

| 동작 | 처리 |
|---|---|
| 얻기 `acquireLease` | 행이 없거나, 만료됐거나(`now >= expires_at`), 내 것이면 번호를 1 올리고 `{ holder, epoch }`를 돌려준다. 다른 holder의 lease가 유효하면 `null`. 가진 Hub가 다시 얻으면 이전 lease 객체로는 더 쓸 수 없다 |
| 갱신 `renewLease` | holder와 번호가 같으면 `expires_at = now + ttlMs`. 다르면 `LeaseLostError` |
| 쓰기 `writeTx` | `BEGIN IMMEDIATE`로 시작해 holder와 번호를 확인한 뒤 함수를 실행한다. 다르면 함수를 부르지 않고 `LeaseLostError` |

- 만료는 **다른 Hub가 가져갈 수 있는 시점**일 뿐이다. 만료됐어도 가져간 Hub가 없으면 계속 쓰고 갱신할 수 있다. 절전에서 깨어난 Hub가 멈추지 않게 하기 위해서다.
- 마이그레이션, 얻기, 갱신, 만료(`releaseLease`) 말고는 모든 쓰기가 `writeTx`를 거쳐야 한다.
- `ctx.onCommit`이 있으면 `writeTx`가 커밋한 뒤에 부른다. 되돌린 트랜잭션에서는 부르지 않는다. 이 함수가 던져도 커밋한 쓰기의 결과는 그대로 돌려주고, 오류는 `ctx.log`로 남긴다(Hub 프로세스에서는 로그, 없으면 stderr). 이벤트로 남기지 않는 것은 그 쓰기가 `onCommit`을 다시 부르기 때문이다.
- `writeTx`에 넘기는 함수는 동기 함수다. async 함수는 부르기 전에 거부한다(첫 `await` 뒤의 쓰기는 lease 확인 없이 커밋되기 때문이다). async가 아닌데 promise를 돌려주는 함수는 실행한 뒤 오류를 던지고 되돌린다. 두 경우 모두 타입 검사에서도 거부한다.
- `acquireLease`, `renewLease`, `writeTx`는 이미 열린 트랜잭션 안에서 부르면 오류다. `writeTx`는 겹쳐 쓸 수 없다.
- 사용자 만들기 명령(`auth/create-user.ts`)은 DB를 연 뒤 만료 전인 lease가 있으면(`leaseHeld`) 마이그레이션도 하지 않고 거절한다. 없으면 마이그레이션한 뒤 lease를 10초로 얻고 3초마다 갱신하며, 어떻게 끝나든 `releaseLease`로 바로 만료시킨다. 묻기 전에 확인한다.
- Hub의 lease는 15초이고 5초마다 갱신한다.

## Hub의 시작과 종료

원본은 `apps/hub/src/hub.ts`(`startHub`), `loop.ts`, `main.ts`다.

**시작.** 어느 단계에서 실패해도 얻은 lease를 내려놓고 DB를 닫은 뒤 이유를 알리고 코드 1로 끝난다.

1. `config/settings.yaml`을 읽는다. 틀리면 아무 파일도 만들지 않는다.
2. `data/`를 만들고 DB를 열어 마이그레이션한다.
3. lease를 얻는다. 다른 Hub가 가지고 있으면 한 번 알리고 0.5초마다 다시 시도한다. 이때는 포트를 열지 않는다. 앞의 Hub가 정상으로 끝났으면 바로, 강제로 꺼졌으면 최대 15초 뒤에 얻는다.
4. 엔진, 업무, 로그인, 서버를 만든다. 모두 같은 `ctx`를 쓴다.
5. `.run/`의 권한을 줄인다. 실패하면 기록만 남긴다. `agent` 단계가 있는 업무의 토큰을 확인하고 없거나 맞지 않으면 다시 만든다. 저장된 세션을 모두 `offline`으로 바꾼다.
6. `127.0.0.1`에 포트를 연다. 이미 쓰이면 포트와 `hub.port`를 알린다.
7. 아래의 되풀이를 시작하고, 뒤에서 `works.reconcile()`을 한 번 부른다.

**되풀이하는 일.** 서로 기다리지 않는다.

| 일 | 때 | 실패하면 |
|---|---|---|
| lease 갱신 | 5초마다 | 기록하고 다음에 다시 한다 |
| `engine.tick()` | 뜰 때, 1초마다, 상태를 바꾼 요청 직후(`kick`) | 기록하고 다음에 다시 한다. 실행 하나의 오류는 `onRunError`로 바로 기록한다 |
| 정리: `auth.deleteEnded()`, `works.purgeExpired()`, `records.deleteOld()`, `removeLeftovers()` | 뜰 때, 1시간마다. 하던 것이 있으면 건너뛴다 | 기록하고 나머지는 그대로 한다. 1시간 뒤에 다시 한다 |

- 입력 복사가 있으면 `tick`은 몇 시간 뒤에 끝날 수도 있다. 그래도 1초마다 다시 불러 다른 업무를 진행한다.
- 같은 오류는 10분에 한 번만 기록한다.

**lease를 잃었을 때.** 위의 일 가운데 하나가 `LeaseLostError`로 끝나면 되풀이를 모두 멈춘다. 그때부터 받을 수 있는 요청에도 503으로 답하고, 이유를 stderr에 남기고 종료 순서를 거쳐 코드 1로 끝난다. 다른 Hub의 lease는 건드리지 않는다.

**종료.** Ctrl+C, Ctrl+Break, 창 닫기, `SIGTERM`을 받으면 한다. 한 단계가 실패해도 다음 단계를 모두 하고, 실패가 있었으면 이유를 알리고 코드 1로 끝난다. 신호를 받았어도 뜨는 데 실패한 이유가 따로 있으면(포트가 이미 쓰임 등) 그 이유와 코드 1이다.

1. 되풀이를 멈춘다.
2. 서버를 닫는다(최대 2초쯤, 아래 절).
3. `Engine.stop()`으로 하던 복사를 멈춘다(최대 5초). 그때까지 끝나지 않은 일은 실행 id와 단계의 종류(또는 입력 복사)를 로그에 남긴다.
4. 하던 영구 삭제와 git 커밋이 끝나기를 기다린다. git의 잠금을 기다리던 것은 그만둔다.
5. lease를 만료시키고 DB를 닫는다. 코드 0으로 끝난다.

10초 안에 끝나지 않으면 그대로 코드 1로 끝난다. 갱신을 멈춘 lease가 10초 이상 남아 있어, 새 Hub가 뜨기 전에 끝난다. 다음 Hub가 저장된 상태에서 이어 간다. 답을 받지 못하고 끊긴 요청의 처리는 뒤에 남을 수 있는데, 닫힌 DB를 만나면 오류를 기록할 뿐이다. 도는 스크립트는 Runner에 남는다. lease를 기다리는 중이면 바로 끝난다.

출력을 받던 쪽이 사라져 stdout이나 stderr에 쓸 수 없어도 Hub는 기록 없이 계속 돌고, 닫는 순서도 그대로 한다.

## HTTP 요청을 확인하는 순서

원본은 `apps/hub/src/api/server.ts`, `boundary.ts`다. 표와 응답은 [interface-spec.md](interface-spec.md)의 "HTTP 공통 규칙"에 있다.

1. 경로로 표의 칸을 정한다. 어느 칸에도 들지 않으면 404로 끝낸다.
2. Host, Origin, 로그인 쿠키를 차례로 확인한다. `Expect: 100-continue`가 있으면 통과한 뒤에만 `100 Continue`를 보낸다. 틀리면 본문을 읽지 않고 403이나 401로 끝낸다. 읽을 수 없는 주소도 여기까지 똑같이 거친 뒤 400이다.
3. 본문의 종류와 크기를 확인하고 읽는다(415, 413, 400).
4. 형식을 확인하고 경로의 함수를 부른다. 로그인 요청은 여기까지 통과해야 시도로 센다.
5. 함수가 던진 오류를 상태 코드로 바꾼다. 사용자가 고칠 수 있는 것은 이유를, 나머지는 요청 번호만 답한다.

서버를 닫을 때는 WebSocket에 1001로 끊는다고 알리고 새 연결을 받지 않는다. 2초 안에 끝난 요청은 답을 받고, 남은 연결은 그때 모두 끊는다. 모든 연결이 먼저 끝나면 2초를 기다리지 않는다.

### API가 요청을 처리하는 순서

원본은 `apps/hub/src/api/works.ts`, `runs.ts`다.

1. 본문과 질의를 규격으로 읽는다. 틀리면 400이고 아무것도 하지 않는다.
2. 실행, 단계, 승인, 산출물, 메시지의 id는 영구 삭제하지 않은 업무의 것인지 먼저 확인한다. 아니면 404다.
3. `Works`나 `Engine`의 함수 하나를 부른다. API는 상태를 직접 바꾸지 않는다.
4. 성공했으면 `kick()`을 부른 뒤 답한다.

산출물은 파일을 열어 해시를 계산하고, 영구 삭제하지 않았는지와 받는 쪽이 남아 있는지를 다시 확인한 뒤, 같은 열린 파일에서 보낸다. 사본을 바꿔치거나 지우는 것은 안전하지만, 보내는 동안 다른 프로그램이 같은 파일에 덮어쓰는 것은 알아내지 못한다. 거절, 끊김, 전송 끝 어느 경우에도 파일을 닫는다.

### 실시간 이벤트를 보내는 순서

원본은 `apps/hub/src/api/events.ts`다. 메시지와 닫기 코드는 [interface-spec.md](interface-spec.md)의 "실시간 이벤트"에 있다.

1. 연결 요청을 HTTP와 같은 표로 확인한다. 통과하면 마지막 번호를 읽어 연결마다 "여기까지 보냈다"는 번호를 정한다. 메모리에 두는 것은 이 번호뿐이고 이벤트는 두지 않는다.
2. `writeTx`가 커밋하면 `notify`가 연결을 대기열에 넣고 바로 돌아온다. 여러 번 커밋해도 한 번만 읽는다.
3. 차례가 된 연결의 로그인을 다시 확인한다. 끊긴 로그인이면 보내지 않고 4401로 끊는다.
4. 그 번호 뒤의 이벤트를 200건까지 읽어 보내고 번호를 올린다. 더 있을 수 있으면 대기열의 뒤로 간다. 연결 하나를 보낼 때마다 다른 일에 차례를 준다. 다시 보내는 것과 새 이벤트를 보내는 것이 같은 코드라 그 사이에 빠지거나 겹치지 않는다.
5. 받는 쪽이 읽지 않아 1 MiB쯤 쌓이면 멈추고, 다 나가면 4번부터 이어 간다.
6. 30초마다 지난 ping에 답하지 않은 연결을 없애고, 나머지에는 ping을 보내고 로그인을 다시 확인한다.

## 로그인 확인 순서

원본은 `apps/hub/src/auth/auth.ts`다.

1. IP(IPv6는 /64)와 이름의 실패 횟수, 대기 중인 시도 수를 본다. 넘었으면 계산 없이 `limited`이고, 15분에 한 번 `auth.login_limited`를 남긴다.
2. 두 횟수를 먼저 올리고 차례를 기다린다. Argon2 계산은 한 번에 하나다.
3. 이름으로 사용자를 찾아, 없으면 고정한 가짜 해시로 계산한다.
4. `writeTx` 안에서 사용자를 다시 읽고 코드를 확인한다. 맞으면 쓴 칸(`totp_last_step`), 세션, `auth.logged_in`을 함께 저장한다. 틀리면 `auth.login_failed`를 남긴다. 최근 15분에 이미 100건을 남겼으면 대신 `auth.login_failed_many`를 15분에 한 번만 남긴다.
5. 성공하면 그 IP의 횟수는 지우고, 이름의 횟수에서는 이 시도가 올린 것만 뺀다.

## 상태 전이

상태는 `transition(ctx, kind, id, to, { reason?, data? })` 하나로만 바꾼다(`apps/hub/src/engine/transition.ts`). 같은 DB의 `writeTx` 안이 아니면 오류다. 상태 변경, 시각 기록, 이벤트 1건이 함께 저장되거나 함께 취소된다.

아래 표에 없는 전이는 `ForbiddenTransition`이다. 같은 상태로의 전이도 표에 없다. 대상 행이 없으면 오류다.

### 실행 (`run`)

| 지금 상태 | 갈 수 있는 상태 |
|---|---|
| `queued` | `running`, `cancelled` |
| `running` | `waiting_approval`, `waiting_input`, `waiting_session`, `waiting_work`, `waiting_limit`, `needs_check`, `succeeded`, `failed`, `cancelled` |
| `waiting_approval` | `running`, `needs_check`, `cancelled` |
| `waiting_input`, `waiting_session`, `waiting_work`, `waiting_limit` | `running`, `cancelled` |
| `needs_check` | `running`, `failed`, `cancelled` |
| `succeeded`, `failed`, `cancelled` | 없음 |

### 단계 (`step`)

| 지금 상태 | 갈 수 있는 상태 |
|---|---|
| `pending` | `running`, `cancelled` |
| `running` | `waiting`, `succeeded`, `failed`, `needs_check`, `cancelled` |
| `waiting` | `running`, `succeeded`, `failed`, `needs_check`, `cancelled` |
| `needs_check` | `running`, `succeeded`, `failed`, `cancelled` |
| `succeeded`, `failed`, `cancelled` | 없음 |

### 업무 (`work`)

| 지금 상태 | 갈 수 있는 상태 |
|---|---|
| `draft` | `active`, `trashed` |
| `active` | `paused`, `archived` |
| `paused` | `active`, `archived` |
| `archived` | `active`, `trashed` |
| `trashed` | `draft`, `archived` 중 지우기 전 상태(`trashed_from`)와 같은 것만 |

### 메시지 (`message`)

| 지금 상태 | 갈 수 있는 상태 |
|---|---|
| `queued` | `sent`, `cancelled` |
| `sent` | `acked`, `unconfirmed`, `cancelled` |
| `unconfirmed` | `sent`, `acked`, `cancelled` |
| `acked` | `done`, `cancelled` |
| `done`, `cancelled` | 없음 |

### 승인 (`approval`)

| 지금 상태 | 갈 수 있는 상태 |
|---|---|
| `pending` | `approved`, `changes_requested`, `rejected`, `invalidated` |
| `approved`, `changes_requested`, `rejected`, `invalidated` | 없음 |

### 세션 (`session`)

| 지금 상태 | 갈 수 있는 상태 |
|---|---|
| `offline` | `checking`, `no_channel`, `connected` |
| `checking` | `no_channel`, `connected`, `offline` |
| `no_channel` | `checking`, `connected`, `offline` |
| `connected` | `checking`, `offline` |

업무마다 한 행이고 대상 id는 업무 id다. 뜻은 [functional-spec.md](functional-spec.md)의 "연결 상태"에 있다.

### 외부 반영 (`effect`)

| 지금 상태 | 갈 수 있는 상태 |
|---|---|
| `planned` | `done`, `failed`, `needs_check` |
| `failed` | `planned`(다시 시도) |
| `needs_check` | `done`, `failed` |
| `done` | 없음 |

### 모르는 상태

새 버전이 쓴 상태를 이전 버전이 만나면, 실행, 단계, 외부 반영은 `needs_check`로만 갈 수 있고 업무, 메시지, 승인은 어디로도 갈 수 없다. 세션은 연결할 때마다 새로 정하므로 아는 상태로 덮어쓴다. 메시지 상태를 모르면 그 단계와 실행을 `needs_check`로 바꾼다. 모르는 상태로 바꾸는 전이는 항상 거부한다.

### 함께 기록하는 값

| 대상 | 때 | 컬럼 |
|---|---|---|
| 실행, 단계 | 처음 `running`이 될 때 | `started_at` |
| 실행, 단계 | `succeeded`, `failed`, `cancelled`가 될 때 | `ended_at` |
| 업무 | `trashed`가 될 때 | `trashed_at`, `trashed_from` |
| 업무 | 복원할 때 | 위 두 값을 지운다 |
| 메시지 | `sent`가 될 때마다 | `sent_at` |
| 외부 반영 | 상태가 바뀔 때마다 | `updated_at` |

실행이 `failed`나 `cancelled`가 되면 그 실행의 `queued`, `sent`, `unconfirmed`, `acked` 메시지를 같은 트랜잭션에서 `cancelled`로 바꾼다. 세션에 멈추라고 알리는 `cancel` 메시지만 그대로 둔다. `succeeded`가 되면 보내지 않은(`queued`) `note`, `answer`, `nudge`만 `cancelled`로 바꾼다. 끝나지 않은 단계(`pending`, `running`, `waiting`, `needs_check`)도 `cancelled`로 바꾸고, 이 버전이 모르는 상태의 단계는 `needs_check`를 거쳐 취소한다. 이유는 실행을 끝낸 이유와 같다. 작업(`jobs`)은 바꾸지 않으며, 아직 `running`인 작업은 다음 tick이 정리하고 실제 결과를 적는다. `transition` 안에서 하므로 실행을 끝내는 모든 길에 적용된다. 그 실행의 `pending` 승인도 같은 곳에서 `invalidated`로 바꾼다. 실행이 `needs_check`가 될 때도 승인은 `invalidated`로 바꾼다. 상태를 알 수 없는 동안에는 승인할 수 없다.

이벤트는 `type`이 `<kind>.status`, `payload`가 `{ id, from, to, reason, data }`다(`reason`, `data`는 넘기지 않으면 없다). `work_id`, `run_id`는 대상에서 찾아 채운다. 업무 이벤트와 실행에 속하지 않은 메시지의 이벤트는 `run_id`가 비어 있다.

## 실행 흐름

원본은 `apps/hub/src/engine/`이다. `Engine.tick()`은 부를 때마다 DB를 읽어 할 일을 정한다. 진행 상태는 DB에만 두므로 다시 시작한 뒤에도 같은 경로로 이어진다. 메모리에는 지금 하고 있는 입력 복사만 둔다.

### tick

먼저 지시가 아닌 메시지(`cancel`, `note`, `answer`, `nudge`)를 넣은 순서대로 보낸다. `cancel`이 아닌 단계의 메시지는, 새로 열린 세션이 아직 지시를 받지 않았거나 그 단계의 이어서 진행이 `queued`인 동안 보내지 않고 `resend`도 거부한다. 지시보다 답이나 메모가 먼저 가면 새 세션은 무슨 일인지 모르기 때문이다. 여기서 난 오류는 실행을 막지 않고, 실행 id 없이 `onRunError`에 알린다.

1. 끝난 실행(`succeeded`, `failed`, `cancelled`)에 `running`으로 남은 작업을 정리한다(아래 "취소"). 끝난 실행에 `planned`로 남은 `file.publish`도 실제 파일에 맞춘다(아래 "`action` 단계").
2. 진행 중인 실행을 만든 순서대로 하나씩 진행한다.
3. 진행 중인 실행이 없는 활성 업무마다 대기 중인 실행 1건을 준비하고 진행한다. 입력 폴더가 있는 실행은 복사를 시작만 하고 다음으로 넘어간다(아래 "시작과 준비"). 순서는 `created_at`, 같으면 넣은 순서다. 실행이 끝나면 같은 tick에서 다음 실행을 시작한다. `needs_check`와 `waiting_*`도 진행 중으로 본다.
4. 2, 3에서 `agent` 단계를 시작할 차례가 된 실행을 업무의 `priority`가 큰 것부터, 같으면 실행을 만든 순서로 시작한다. 새 실행이 나오면 3부터 다시 한다.

5. 할 일이 없으면 하던 입력 복사 하나가 끝나거나 새 `tick`이 올 때까지 기다렸다가 1부터 다시 본다. 복사가 모두 끝나야 `tick`이 끝난다.

- 동시에 불러도 하나만 돈다. 도는 중에 부르면 끝나기 전에 처음부터 한 번 더 본다. 입력을 복사하는 중에 부르면 복사를 기다리지 않고 바로 본다. 모두 같은 promise를 받는다.
- 실패한 복사는 다음에 `tick`을 부를 때 다시 한다. 다른 복사가 끝나 다시 볼 때는 되풀이하지 않는다. 실행의 오류는 `onRunError`가 있으면 나는 즉시 거기에만 알리고, 없으면 `tick`이 끝날 때 던진다.
- 4의 우선순위는 이미 준비한 실행과 입력이 없는 실행 사이에서 지킨다. 입력을 복사하는 실행은 복사가 끝난 뒤에 자리를 받는다.
- 한 실행의 오류는 다른 실행을 막지 않는다. `onRunError`가 없으면 모두 본 뒤 던진다(2건 이상이면 `AggregateError`). 여러 번 돌았으면 마지막에 본 오류만, 실행마다 하나씩 던진다. 그사이 풀린 실행은 알리지 않는다.
- 돌 때마다 처음에, Runner의 답을 받은 뒤에, 작업을 죽이기 전에 lease를 확인한다. 쓸 것이 없어도 lease를 잃었으면 `LeaseLostError`로 멈춘다. lease를 잃었거나 DB를 읽지 못하는 것처럼 엔진 전체의 오류면 하던 복사를 모두 멈추라고 하고, 멈추기를 최대 5초(`stopMs`) 기다린 뒤 오류를 던진다. 멈춘 실행은 다음 `tick`이 처음부터 다시 복사한다. 원본을 읽는 요청이 돌아오지 않는 복사(끊긴 네트워크 폴더 등)는 그 요청이 끝날 때까지 다시 시작하지 않는다.
- `Engine.stop()`은 하던 복사를 멈추고, 진행 중인 `tick`을 하던 단계까지만 하고 끝낸다. 최대 5초(`stopMs`) 기다리며, 그 뒤에 돌아온 복사는 임시 폴더만 지우고 DB는 읽지도 쓰지도 않는다. `stop` 뒤의 `tick`은 아무것도 시작하지 않는다.
- 이 버전이 다룰 수 없는 것을 만나면 오류를 던지지 않고 실행을 `needs_check`로 바꾸며 이유를 남긴다. 읽을 수 없는 정의, 처리기가 없는 단계 종류(`collab`), `command`를 쓰는 `check`, `file.publish`가 아닌 `action`, 보여 줄 수 없는 `show`, 모르는 실행·단계·메시지 상태가 여기에 든다. 진행 중이던(`running`, `waiting`) 단계도 `needs_check`가 되고, 시작하지 않은 단계는 `pending`으로 둔다. `queued`나 `waiting_session`이던 실행은 `running`을 거친다. 이어 가는 방법은 아래 "`needs_check`와 `waiting_limit`에서 이어서 진행"에 있다.
- 그 밖의 오류는 버그이므로 `needs_check`로 바꾸지 않고 던진다.
- 일시정지한 업무는 새 실행과 새 단계를 시작하지 않는다. 이미 시작한 단계의 결과는 받고, 결과에 따른 재시도 준비와 실행 종료도 한다. 이미 시작한 단계의 복구(아래 표의 다시 시작)도 한다. 보내지 않은 지시는 다시 켤 때까지 보내지 않는다.

### 시작과 준비

`startRun(workId, { request?, requestId })`은 부른 쪽이 정한 `requestId`를 `runs.request_id`(고유)에 저장한다.

| 상황 | 처리 |
|---|---|
| 업무가 없거나 영구 삭제됨 | `NotFound` |
| `requestId`로 만든 실행이 있고 업무와 `request`가 같음 | 새로 만들지 않고 그 실행 id를 돌려준다. 업무 상태는 보지 않으므로 그 뒤 일시정지하거나 휴지통에 넣었어도 같다 |
| `requestId`로 만든 실행이 있고 업무나 `request`가 다름 | `Refused` |
| 처음 보는 `requestId`이고 업무가 활성이 아님 | `Refused` |

영구 삭제는 `request`를 비우고 `request_id`는 남긴다. 삭제한 업무에 다시 보내면 `NotFound`이고, 그 id를 다른 업무에 쓰면 `Refused`다.

1. `startRun`이 활성 업무의 현재 버전으로 `queued` 실행과 모든 단계의 `pending` 행을 만들고 `runs.created`를 남긴다. 그 뒤 업무를 고쳐도 이 버전의 정의와 스크립트를 쓴다.
2. 입력 폴더마다 복사할 목록을 모두 만든 뒤, `runs/.tmp-<runId>-<lease 번호>/`에 `in/<입력 id>/`, `out/`, `templates/`를 만들고 입력과 버전 폴더의 양식을 복사한다. 입력 폴더 안의 링크와 junction은 복사하지 않는다. 사용자가 적은 입력 폴더 자체는 링크여도 읽는다.
3. 한 트랜잭션에서 실행이 아직 `queued`이고 업무가 활성인지 확인하고, 임시 폴더를 `runs/<runId>/`로 바꾸고, `runs.prepared`(입력 파일마다 경로, 크기, sha256, 그리고 건너뛴 링크)를 남기고, `running`으로 바꾼다. 백신 같은 다른 프로그램이 임시 폴더의 파일을 열고 있어 이름을 바꾸지 못하면(`EPERM`, `EACCES`, `EBUSY`) 트랜잭션을 되돌리고 50 ms 뒤에 다시 한다. 10번까지 하며, 그때마다 멈추라고 했는지와 lease, 실행과 업무의 상태를 다시 확인한다. 그래도 안 되면 `tick`의 오류이고, 실행은 상태를 바꾸지 않고 남아 다음 `tick`이 처음부터 다시 복사한다.

2, 3은 입력이 있으면 뒤에서 한다. 그동안 다른 업무는 계속 진행하고, 같은 업무의 다음 실행은 기다린다. 같은 실행의 복사는 한 번에 하나다. 업무를 합쳐 한 번에 2건까지 복사하고 나머지는 실행을 만든 순서대로 기다린다. Node의 파일 작업이 쓰는 스레드 4개를 로그인 계산, 파일 저장, 영구 삭제와 나눠 쓰기 때문이다. 부작용으로, 돌아오지 않는 읽기 2건이 자리를 차지하면 다른 입력 복사는 Hub를 다시 켤 때까지 시작하지 않는다. 입력이 없는 업무는 계속 진행한다. 입력이 없으면 버전 폴더의 양식만 복사하므로 기다린다.

파일마다, 큰 파일은 1 MiB마다 lease와 실행, 업무의 상태를 확인한다. 취소하거나 일시정지했으면 남은 것을 복사하지 않고 임시 폴더를 지운다. 일시정지한 업무를 다시 켜면 처음부터 복사한다. 임시 폴더와 그 상위 폴더는 확인한 바로 뒤에만 만들고 그 안에서는 상위 폴더를 만들지 않으므로, 늦게 끝난 복사가 영구 삭제한 업무의 폴더를 다시 만들지 않는다.

도중에 꺼지면 임시 폴더가 남는다. 그 실행을 다시 준비하면 그때 지우고, 그 전에 취소하는 등으로 실행이 끝났으면 `removeLeftovers`가 Hub가 뜰 때와 1시간마다 지운다. 끝난 실행의 것이고 이름의 lease 번호가 지금보다 작은 실제 폴더만 지운다. 지금 번호의 것은 아직 복사하는 중일 수 있어 두며, 링크는 따라가지 않는다. 지우지 못하면 로그에 남기고 다음에 다시 한다. Hub를 닫으면 하던 삭제만 마친다.

도중에 꺼지면 `queued`로 남아 처음부터 다시 복사한다. 입력 폴더가 없거나, 읽을 수 없거나, 파일이 하나도 없거나(`desktop.ini`, `Thumbs.db`, `~$`로 시작하는 파일은 하위 폴더의 것까지 세지 않는다. 대소문자는 구분하지 않으며, 다른 파일이 있으면 함께 복사한다), 작업 공간과 겹치면 한 트랜잭션에서 `queued → running → failed`로 끝내고 이유에 경로를 적는다. 작업 공간과 겹치는 입력은 실제 경로(junction과 대소문자를 푼 것)가 `workspaceRoot`와 같거나 그 상위이거나, 이 업무의 폴더(`<workspaceRoot>/<workId>/`)와 같거나 그 안인 것이다. 네트워크 이름(`\\localhost\C$\...`)처럼 실제 경로로도 알아볼 수 없는 겹침은 거부하지 못하지만, 목록을 먼저 만들므로 자기 사본을 다시 복사하지 않고 끝난다. 디스크 부족처럼 복사할 곳의 문제는 `tick`의 오류이고 실행은 `queued`로 남는다.

### `script`와 `check` 단계

실행 하나에서는 `needs`가 모두 `succeeded`인 `pending` 단계 중 정의에 먼저 적힌 것 하나만 진행한다.

1. 한 트랜잭션에서 단계를 `running`으로 바꾸고, `output` 파일이 남아 있으면 지우고, `jobs`에 `running`을 저장한다. 작업 id는 `steps.id`다.
2. `runner.start`를 부른다. 다음 tick부터 `runner.query`로 묻는다.

| `runner.query`의 답 | 처리 |
|---|---|
| `running` | 다음 tick까지 기다린다. 앞에서 `unknown`으로 닫은 작업이면 `jobs`를 `running`으로 되돌리고 `jobs.status`를 한 번 남긴다 |
| `exited`, 종료 코드 0 | `output`이 있으면 `out/`의 파일이 비어 있지 않아야 한다. 사본과 기록을 저장하고 `succeeded`. 아니면 실패 |
| `exited`, 그 밖의 종료 코드, 종료 코드 없음, 시간 초과 | 실패 |
| `exited`, `outputExceeded: true` | 종료 코드가 0이어도 실패. 이유에 한도(`maxOutputBytes`)를 적는다 |
| `unknown` | `check`이거나 `idempotent: true`면 같은 작업 id로 다시 시작한다. 아니면 단계와 실행이 `needs_check` |
| 연결 오류(`start`도 같다) | 상태를 두고 `runner.unreachable`을 남긴 뒤 다음 tick에 다시 묻는다. 이어지는 동안 작업마다 한 번만 남기고, `unknown`이라 되풀이하는 시작도 `jobs.status`를 다시 남기지 않는다. 시작이나 `running` 응답으로 연결이 확인되면 `runner.reachable`을 남기고, 시작이면 `jobs.status`(`running`)도 한 번 남기며, 그 뒤에 끊기면 새로 기록한다 |

단계 상태, 단계 결과(`{ exitCode, timedOut, outputExceeded, outputTail }`), 산출물 기록, 작업 기록은 한 트랜잭션이다. 확장자가 `interpreters`에 없거나, 이전 산출물을 지울 수 없거나, 산출물 경로가 링크로 실행 폴더를 벗어나면 단계의 실패다.

### `agent` 단계

시작:

1. 세션이 `offline`이면 단계를 `pending`으로 두고 실행을 `waiting_session`으로 바꾼다.
2. 일하는 업무가 `maxActiveSessions`개면 `pending`으로 두고 다음 tick까지 기다린다. `agent` 단계가 `running`이고 세션이 연결된 업무만 센다. 질문의 답을 기다리는(`waiting_input`) 실행은 세지 않고, 한도에 걸린(`waiting_limit`) 실행은 센다. `script`와 `check`는 이 제한을 받지 않는다.
3. 지난 시도의 파일을 `in/previous/<output>`에 넣고 `out/<output>`을 비운다.
   - 바로 앞 시도의 산출물을 완료로 받았으면 보관한 사본을 넣는다.
   - 바로 앞 시도가 지시를 받았고(`messages` 행이 있다), 산출물을 받지 못했고, `out/<output>`이 있으면 `.left/<output>`으로 옮긴 뒤 그것을 넣는다. `.left`의 파일은 다음에 산출물을 받을 때까지 남으므로, 도중에 꺼지거나 실패가 이어져도 잃지 않는다.
     지시를 받기 전에 실패한 시도는 아무것도 만들지 않았으므로, 그때 `out/`에 있는 파일은 옮기지 않는다.
   - 실패한 시도가 남긴 파일이 없으면 그 전에 받은 산출물의 사본을 넣는다.
   - 사본이 없거나 바뀌었거나 파일을 다룰 수 없으면 단계의 실패다.
4. 한 트랜잭션에서 단계를 `running`으로 바꾸고 지시를 `queued`로 저장한다.
5. 업무가 활성이고 세션이 연결돼 있고, 이미 지시를 보낸 다른 업무가 `maxActiveSessions`보다 적으면 `sent`로 저장한 뒤 `transport.send`를 부른다.

| 상황 | 처리 |
|---|---|
| `queued`에서 Hub가 꺼짐 | 다시 시작한 뒤 보낸다 |
| `sent`로 저장한 뒤 꺼짐, `send` 실패 | 나갔는지 알 수 없으므로 다시 보내지 않는다. `send` 실패는 `messages.send_failed`를 남긴다 |
| `sent_at`부터 `ackTimeoutSec`이 지남 | `unconfirmed`. 세션이 끊기거나 업무를 일시정지한 동안에도, 절전으로 시각이 건너뛰어도 같다. 늦은 `ack`와 보고는 받는다 |
| 사용자가 `resend` | `unconfirmed`이고, 단계가 진행 중이고, 업무가 활성이고, 세션이 연결돼 있을 때만. `sent`와 새 `sent_at`을 저장한 뒤 같은 id와 본문을 보낸다 |
| 진행 중에 세션이 끊김 | 실행이 `waiting_session`. 돌아오면 `running`이 되고 다시 보내지 않는다 |
| 지시를 받은(`acked`) 세션이 아닌 다른 세션이 열림 | 아래 "이어서 진행"을 보낸다 |
| 완료 보고 | 한 트랜잭션에서 산출물 사본과 기록, 결과, 메시지 `acked → done`, 단계 `succeeded`를 저장한다. 산출물이 없거나 비었거나 읽을 수 없으면 거부하고 단계는 `running`으로 둔다 |
| 실패 보고 | 메시지를 `done`으로 두고 아래 "실패와 재시도"를 따른다 |

- `waiting_session`, `waiting_limit`, `needs_check`에서 온 보고는 실행과 단계를 `running`으로 돌린 뒤 처리한다. 모두 한 트랜잭션이라, 산출물이 없어 거부하면 상태는 그대로다. 아직 보내지 않은 이어서 진행이 있으면 취소한다.
- 연결된 세션이 이 단계에 마지막으로 보낸 지시를 `ack`한 세션과 다르면(`sessionKey`가 다름) 보고와 질문을 거부하고 지시를 기다리라고 알린다. 상태는 바꾸지 않는다. 그 지시에 아직 `ack`가 없으면 누가 받았는지 모르므로 받는다.
- `waiting_input`에서 온 보고는 답을 기다리라고 알리고 거부한다. 사용자가 먼저 확정한 단계의 보고도 거부한다.
- 세션 상태는 `sessionChanged`와 tick이 모두 맞춘다. `sessionChanged`는 상태만 바꾸고 보내지 않으므로 뒤에 `tick`을 불러야 한다. 보고를 받은 뒤 다음 단계로 가는 것도 tick이 한다.
- 받을 수 있는 보고와 지시 본문은 [interface-spec.md](interface-spec.md)의 "지시와 보고"에 있다.

모든 단계가 `succeeded`면 실행도 `succeeded`다.

#### 이어서 진행 (`continue`)

원본은 `apps/hub/src/engine/turns.ts`다. 이전 지시를 `cancelled`로 바꾸고 `continue`를 `queued`로 넣는 것을 한 트랜잭션에서 하므로, 도중에 꺼져도 잃거나 두 번 보내지 않는다. 그 뒤로는 이것이 그 단계의 지시이고 지시와 같은 방법으로 보낸다.

| 때 | 조건 |
|---|---|
| 세션이 새로 열림 | 지시가 `acked`이고, 단계와 실행이 `running`이고, 연결된 세션의 `sessionKey`가 `ack`한 세션(`messages.session_key`)과 다르다. tick이 스스로 한다 |
| 사용자가 `resumeRun` | 실행이 `needs_check`나 `waiting_limit`다. 지시가 `sent`, `unconfirmed`, `done`이어도 보낸다. 한 번도 보내지 않은 지시는 바꾸지 않고 그대로 보낸다 |

- 본문에는 실행 폴더를 먼저 확인하라는 안내, 이 단계의 질문과 답, 원래 지시 전체가 들어간다. 본문은 `queued`에서 `sent`로 바꾸는 트랜잭션에서 쓴다. 그래서 자리를 기다리는 동안 생긴 질문과 답도 들어간다. 그 전에는 비어 있다. 다시 보낼 때는 이때 저장한 글을 그대로 보낸다.
- 본문에 답이 있으므로 그 단계의 `queued`인 `answer`는 넣을 때와 보낼 때 `cancelled`로 바꾼다.
- 여러 번 이어 가도 원래 지시는 한 번만 들어간다.
- `sent`나 `unconfirmed`인 지시는 받았는지 모르므로 세션이 새로 열려도 스스로 보내지 않는다. 사용자가 다시 보내기나 이어서 진행을 고른다.
- 다시 보내기(`resend`)는 그 단계의 지금 지시만 받는다.

#### 턴의 끝과 조용한 세션

| 상황 | 처리 |
|---|---|
| `turnEnded`: 지시가 `acked`인데 보고 없이 턴이 끝남 | 처음이면 `messages.report_asked` 이벤트를 남기고 되물을 글(`ask`)을 돌려준다. 같은 지시에서 또 끝나면 단계와 실행이 `needs_check`다 |
| `turnFailed`: 턴이 `rate_limit`로 끝남 | 실행이 `waiting_limit`. 단계는 `running` 그대로다. 사용자가 `resumeRun`으로 이어 간다 |
| `turnFailed`: 그 밖의 오류 | 단계와 실행이 `needs_check`. 이유에는 오류의 종류(`server_error` 등)만 남긴다. 종류의 모양(영문자, 숫자, 밑줄 50자까지)이 아니면 `알 수 없는 오류`로 적는다 |
| 30분 동안 조용함 | `nudge`를 넣고 지시의 `nudged_at`을 적는다. 지시마다 한 번이고, 사용자가 질문에 답하면 다시 한 번 물을 수 있다 |

- 되물었는지는 이벤트에서 읽으므로 Hub가 다시 떠도 한 번이다. 이어서 진행은 새 지시라 다시 센다.
- 지시가 아직 `sent`이거나, 실행이 `waiting_input`이거나, 새로 열린 세션이 아직 이어서 진행을 받지 않았으면 `turnEnded`는 아무것도 하지 않는다. `turnFailed`는 `ack` 전에 한도에 걸릴 수 있어 `sent`와 `unconfirmed`에서도 처리한다.
- 그 단계의 `answer`가 `queued`나 `sent`면 `turnEnded`는 아무것도 하지 않는다. 답이 닿기 전에 끝난 턴이다. 답에 `ack`한 뒤에 보고 없이 끝나면 위의 표대로 한다.
- 백그라운드 서브에이전트가 남은 `Stop`을 거르는 것은 부르는 쪽이 한다.
- 30분은 `sessions.last_seen_at`, 지시를 보낸 때, 실행 상태가 마지막으로 바뀐 때 가운데 가장 늦은 것부터 센다. 답을 기다린 시간은 세지 않는다. 30분은 자체 결정이다.

#### 질문과 답

1. `askDecision`은 한 트랜잭션에서 `approvals`에 `kind`가 `decision`인 `pending` 행을 만들고 실행을 `waiting_input`으로 바꾼다. 단계는 `running` 그대로다. 질문의 내용은 `payload`에만 두고 이벤트에는 넣지 않는다.
2. 같은 요청 id(`callId`)로 다시 오면 질문을 더 만들지 않고 받았다고 답한다. 같은 id로 다른 질문이 오거나, 앞의 질문에 답하기 전에 또 물으면 거부한다.
3. `answerDecision`은 한 트랜잭션에서 승인을 `approved`로, 답을 `reason`에 적고, `answer` 메시지를 넣고, 실행을 `running`으로 바꾼다. 선택지가 있으면 그중 하나여야 하고, 없으면 글로 답한다. 이미 답했으면 바꾸지 않고 `applied: false`를 돌려준다. `answer`는 세션 자리를 보지 않고 보내므로, 기다리는 사이에 다른 업무가 자리를 썼으면 잠시 `maxActiveSessions`를 넘는다. 이어서 진행이 먼저 가야 하면 `answer`를 따로 보내지 않고, 이어서 진행이 자리를 기다렸다가 답과 함께 간다.

질문과 선택지는 합쳐서, 답은 따로 10,000자까지다(자체 결정). 실행이 `needs_check`가 되거나 끝나면 답하지 않은 질문은 `invalidated`가 되고, 이어서 진행의 본문에는 답을 받지 못했다고 적는다.

### 세션 연결

원본은 `apps/hub/src/session/channel.ts`와 `hooks.ts`, `apps/bridge/src/hub-link.ts`다. 순서의 그림은 [interface-diagram.md](interface-diagram.md)의 "세션을 열고 확인하는 순서"에 있다.

1. 사용자가 `start-work.ps1`로 창을 연다. 창이 하나인지는 연 프로그램의 잠금과 Hub(`/hooks/launch`)가 함께 확인한다.
2. bridge가 토큰으로 붙어 `hello`를 보내면 상태가 `checking`이 되고, Hub가 확인 메시지(`probe`)를 보낸다.
3. `ack`가 오면 `connected`다. 세션을 다시 열어야 한다는 표시(`restart_required`)도 끈다. 확인을 보낸 뒤에 정의를 또 고쳤으면 그대로 둔다.
4. `ackTimeoutSec` 안에 `ack`가 없으면 `no_channel`이고 `sessions.channel_missing`을 남긴다. 실행은 `waiting_session`에 머문다. 5분마다 다시 확인한다.

| 상황 | 처리 |
|---|---|
| 다른 bridge가 같은 업무에 붙음 | 먼저 붙은 것이 살아 있으면 거절한다(4409) |
| 창을 연 뒤에 업무의 hook 토큰이 바뀜(보관이나 휴지통 뒤에 다시 켬, Hub가 뜰 때 토큰을 새로 만듦) | 확인 메시지를 보내기 전에 거절하고(4403) `offline`으로 둔다. 연결된 동안 바뀌어도 끊는다. bridge는 다시 연결하지 않는다. Hub를 켠 직후에 남겨 둔 자리도 바로 내준다. 사용자가 창을 닫고 다시 연다 |
| 같은 bridge가 다시 붙음 | 새 연결로 바꾼다. 앞서 확인을 마쳤으면 바로 `connected`다 |
| Hub가 다시 뜸 | 10초 동안은 앞의 bridge만 받는다. 답을 받지 못한 도구 요청은 bridge가 같은 id로 다시 보내고, 이미 처리한 것이면 저장한 결과로 답한다 |
| 창을 닫음, `/exit` | `SessionEnd`를 받거나 연결이 끊기면 `offline`. 진행 중이면 실행은 `waiting_session` |
| 창을 강제로 닫음, PC가 멈춤 | 연결이 남아 있어도 ping에 두 번 답이 없으면 끊는다(30초 안) |
| `/clear` | `SessionEnd` 뒤 `SessionStart`가 새 세션 id로 온다. `sessionKey`가 바뀌므로 "이어서 진행"을 보낸다 |
| 다시 열기 | 저장된 세션 id로 이어서 연다. bridge가 새것이라 확인 메시지를 다시 보내고, 지시를 받은 뒤 끊긴 단계면 "이어서 진행"을 보낸다 |
| 다른 창의 hook | 실행을 비워 기록만 하고 상태를 바꾸지 않는다. 다만 취소를 알리는 중이면 도구는 막는다 |
| hook에 창 id가 없음 | 턴의 끝과 세션의 변경을 처리하지 못한다. `sessions.window_missing`을 업무마다 한 번 남긴다 |

### 도구 승인

원본은 `apps/hub/src/session/permissions.ts`다.

1. Claude Code가 도구를 써도 되는지 물으면 bridge가 `permission_request`를 보낸다. Hub는 `approvals`에 `kind`가 `tool`인 `pending` 행을 만든다. 실행과 단계의 상태는 바꾸지 않는다.
2. 10초 안에 온 `PermissionRequest` hook과 맞춰 메인인지 어느 서브에이전트인지 적는다. 하나로 정할 수 없으면 `unknown`이다.
3. 사용자가 Hub에서 답하면 판정을 저장한 뒤 세션에 보내고 `sent_at`을 적는다. 보내지 못했으면 `approvals.send_failed`를 남기고, 같은 세션이 다시 붙으면 보낸다.

| 상황 | 처리 |
|---|---|
| 터미널에서 먼저 답함 | 그 도구가 끝났거나 턴이 끝났을 때 승인을 `invalidated`(`PC에서 처리됨`)로 닫는다. 그 전에 Hub에서 답해도 Claude Code가 늦은 판정을 버린다 |
| 물은 세션이 끊김 | 판정을 거부한다. 다른 세션이 열리면 전할 수 없다고 닫는다 |
| 취소를 알리는 중 | 허용을 거부한다. 거부는 할 수 있다 |
| 업무를 보관하거나 휴지통에 넣음 | 답하지 않은 것을 `invalidated`로 닫는다 |

### 토큰 사용량

원본은 `apps/hub/src/session/usage.ts`다. 세션이 요청마다 남긴 이벤트를 묶음으로 보낸다. Hub는 요청 id로 한 번만 저장하고, 요청의 시각에 하던 `agent` 단계에 붙인다. 60초 안에 끝난 단계도 된다. 아래면 그 실행의 `usage_partial`을 1로 한다.

- 창에서 온 이벤트의 번호가 건너뛰었다.
- 묶음을 읽을 수 없거나 너무 크다.
- 번호나 창 id가 없어 빠졌는지 확인할 수 없다.

마지막 묶음이 오지 않은 것은 알 수 없다. 강제로 닫은 창이 그렇다.

### `approval` 단계

시작: 한 트랜잭션에서 단계를 `pending → running → waiting`으로, 실행을 `waiting_approval`로 바꾸고 `pending` 승인을 만든 뒤 `approvals.created`를 남긴다. `waiting_approval`인 실행에는 `pending` 승인이 있어야 하므로, 그 뒤 tick은 `waiting` 승인 단계에 `pending` 승인이 없을 때(`needs_check`를 거친 뒤)만 새 승인을 만들고 실행을 `waiting_approval`로 바꾼다.

보여 줄 목록(`approvals.payload`의 `shown`)은 `show`의 항목마다 `name`, `sha256`, 파일이면 사본 경로 `path`다. 그 항목을 만든 단계의 가장 최근 시도에서 가져온다. 항목은 `needs`를 따라 거슬러 올라간 선행 단계에서만 찾고(산출물 이름이 단계 id보다 먼저), 활성화 검사도 같은 함수(`showSource`)를 쓴다. 그 단계가 `succeeded`가 아니면 오류이고 아무것도 바뀌지 않는다.

- 산출물 이름, 또는 `output`이 있는 단계의 id: 그 산출물 사본의 sha256. 사본이 바뀌었으면 `damaged`에 `사본의 내용이 바뀌었습니다`를, 없거나 읽을 수 없으면 `사본을 읽을 수 없습니다`를 적는다.
- `output`이 없는 단계의 id: 저장된 단계 결과를 모든 깊이에서 키 순으로 정렬한 JSON의 sha256. 결과가 없으면 `null`의 해시다.
- 선행 단계에 없는 것(`diff`, `review`): 승인을 만들지 않고 실행을 `needs_check`로 바꾼다.

`artifact_hash`는 이름순으로 정렬한 `[{name, sha256}]` JSON의 sha256이다.

판정(`decide`)은 한 트랜잭션에서 아래 순서로 확인한다.

1. 없는 id는 오류다.
2. `pending`이 아니면 `applied: false`와 그 상태를 돌려준다.
3. 단계가 `waiting`이 아니거나 실행이 `waiting_approval`이 아니면 오류다.
4. 판정이 객체가 아니거나, `artifactHash`나 `by`가 비어 있거나 글자가 아니거나, `via`가 `web`이 아니면 오류다.
   모르는 판정, 반려와 수정 요청의 빈 사유, 10,000자를 넘는 사유, `onReject`가 없는 단계의 수정 요청은 오류다.
5. 넘긴 해시가 `artifact_hash`와 다르면(어느 판정이든) 승인을 `invalidated`로 바꾸고 새 승인을 만든다. 이벤트의 이유는 `보여 준 해시와 다릅니다`이며, 사본 때문이면 위의 사본 이유다.
6. 승인(`approve`)은 사본을 모두 다시 해시한다. 없거나 바뀌었거나, 손상됨으로 보여 줬던 승인이면 5와 같이 무효로 한다. 수정 요청과 반려는 사본이 손상돼도 할 수 있다.

| 판정 | 승인 | 단계 | 실행 | 그 뒤 |
|---|---|---|---|---|
| `approve` | `approved` | `succeeded` | `running` | 다음 tick이 다음 단계를 진행한다 |
| `changes` | `changes_requested` | `cancelled`(사유) | `running` | `onReject.retryStep`부터 새 시도를 만든다. 사유는 `approvals.reason`에 남아 아래 규칙으로 지시에 들어간다 |
| `reject` | `rejected` | `cancelled`(사유) | `cancelled`(사유) | 끝 |

- 수정 요청은 같은 승인 단계가 승인되거나 새 수정 요청을 받을 때까지 열려 있다. 그동안 `onReject.retryStep` 단계의 새 시도는, 어느 단계의 실패로 되돌아왔든 지시에 그 요청을 받는다. 지난 실패와는 다른 항목이고 줄이지 않는다. 지시를 만들 때 승인 기록에서 읽으므로 도중에 꺼져도 잃지 않는다. `retryStep`이 `agent`가 아니면 전달할 곳이 없어 기록만 남는다.
- 일시정지한 업무도 판정할 수 있다. 새 단계는 다시 켤 때까지 시작하지 않는다. `decide`는 `tick`을 부르지 않는다.
- 승인은 단계의 시도 하나에 속한다. 뒤 단계의 실패로 승인한 단계를 지나 되돌아가면 새 시도가 새 승인을 만들며, 이전 승인은 `approved`로 남지만 새 시도에는 쓰이지 않는다.

### `action` 단계

`file.publish`만 처리한다. 다른 동작은 시작하지 않고 실행을 `needs_check`로 바꾼다. `effects`에 있는 다른 동작의 기록(새 버전이 남긴 메일 발송 등)은 읽거나 바꾸지 않는다.

1. 단계를 `running`으로 바꾼다.
2. 승인을 확인한다. 산출물을 만든 단계의 가장 최근 시도가 남긴 기록(`artifacts`)의 sha256이, 그 산출물을 보여 준 선행 승인 단계의 가장 최근 시도에 속한 `approved` 승인의 목록에 있어야 한다. 목록으로 다시 계산한 해시도 저장된 `artifact_hash`와 같아야 한다. 어긋나면 단계의 실패이고 `effects`에 아무것도 적지 않는다.
3. 고유 키(실행 id, 단계 id, 대상 이름, sha256)로 `effects`를 찾는다. 있으면 아래 표를 따른다.
4. 보관한 사본의 해시를 확인한다. 없거나 바뀌었으면 계획하지 않고 실패다.
5. 트랜잭션 밖에서 대상 폴더의 목록을 읽고, 끝나지 않은 다른 `file.publish`가 같은 폴더에 정해 둔 이름을 더한다(`planned_path`가 비어 있으면 정해 둔 이름이 없는 것이다). 그 뒤 한 트랜잭션에서 `effects`가 3에서 본 그대로인지(바뀌었으면 3부터 다시), 단계와 실행이 아직 `running`인지 확인하고, 비어 있는 이름을 골라 `planned_path`와 함께 `planned`를 저장하고 `effects.planned`를 남긴다. 목록을 읽을 수 없으면 아직 복사하지 않았으므로 이 트랜잭션에서 `failed`까지 적는다.
6. `COPYFILE_EXCL`로 복사하고 저장된 파일의 해시를 확인한다. 외부 반영을 `done`으로 저장한 뒤, 다른 트랜잭션에서 단계 결과 `{ path, sha256 }`과 `succeeded`를 저장한다.

파일을 볼 때 "없다"는 것은 폴더의 목록을 읽었고 거기에 그 이름이 없다는 뜻이다. 폴더가 사라졌거나(드라이브를 뺀 것 등) 읽을 수 없으면 저장됐는지 알 수 없으므로 `needs_check`다.

3에서 이미 있는 기록:

| `effects`의 상태 | 처리 |
|---|---|
| `done` | 저장된 경로로 단계를 끝낸다. 파일을 다시 보지 않는다 |
| `planned` (도중에 꺼짐) | `planned_path`를 본다. 파일이 없으면 4부터 같은 경로로 이어 가고, 해시가 같으면 `done`, 그 밖에는 `needs_check` |
| `failed` | 4부터 새로 계획한다 |
| `needs_check` | 그대로 `needs_check` |
| 모르는 상태 | 파일을 보고 본 것을 적은 뒤 `needs_check` |

6의 결과:

| 상황 | 처리 |
|---|---|
| 새로 계획한 이름을 그사이 다른 프로그램이 만듦(`EEXIST`) | 5부터 다음 이름으로 다시 계획한다. 상태는 `planned` 그대로다 |
| 이어받은 경로에 파일이 생김(`EEXIST`) | 이전 Hub가 쓴 것일 수 있어 다음 이름으로 가지 않고 파일을 본다. 해시가 같으면 `done`, 아니면 `needs_check` |
| 복사가 오류로 끝남 | 파일을 본다. 없으면 `failed`, 해시가 같으면 `done`, 그 밖에는 `needs_check` |
| 복사는 끝났는데 파일이 없거나, 다르거나, 읽을 수 없음 | `needs_check` |

- `failed`는 단계의 실패(`onFail`을 따름), `needs_check`는 단계와 실행의 `needs_check`다.
- 복사하는 사이에 실행이 취소되면 외부 반영은 실제 결과대로 적고 단계와 실행은 바꾸지 않는다.
- 복사하는 사이에 lease를 잃으면 `LeaseLostError`이고 `planned`로 남아 다음 Hub가 이어받는다.
- 꺼진 뒤 다시 진행하기 전에 취소한 실행의 `planned`는 tick이 정리한다. 복사하지 않고 파일만 보아 없으면 `failed`, 해시가 같으면 `done`, 그 밖에는(폴더에 닿을 수 없는 것 포함) `needs_check`로 둔다. 단계와 실행은 `cancelled` 그대로다.

### 강제 종료와 이어 가기

Hub가 꺼지면 새 Hub가 lease를 얻고(이전 lease가 만료됐거나 holder가 같을 때) `tick`을 부른다. 순서는 [interface-diagram.md](interface-diagram.md)의 "다시 시작한 뒤의 순서"에 있다.

| 꺼진 자리 | 이어 가는 방법 |
|---|---|
| 실행을 만든 뒤, 입력을 복사하는 중 | `queued`에서 처음부터 다시 복사한다 |
| 작업을 저장한 뒤 `runner.start`를 부르기 전 | Runner가 `unknown`이라고 답한다. `check`이거나 `idempotent: true`면 시작하고, 아니면 실제로는 시작하지 않았어도 알 수 없으므로 `needs_check` |
| 작업이 도는 중이거나 끝난 뒤 | Runner의 답을 이어받는다. Runner도 함께 꺼져 결과를 잊었으면 위와 같다 |
| 지시를 `queued`로 저장한 뒤 | 보낸다 |
| 지시를 `sent`로 저장한 뒤 보내기 전, 보낸 뒤 | 스스로 다시 보내지 않는다. 받은 세션의 보고는 그대로 받고, 받지 못했으면 제한 시간 뒤 `unconfirmed`가 되어 사용자가 다시 보낸다 |
| 이전 지시를 취소하고 이어서 진행을 `queued`로 저장한 뒤 | 이어서 진행을 보낸다 |
| `ack`, 보고, 판정을 저장한 뒤 답하기 전 | 같은 요청이 다시 오면 바꾸지 않고 저장된 결과로 답한다 |
| 저장할 경로를 정한 뒤 복사하기 전 | 같은 경로로 복사한다 |
| 복사하는 중 | 일부만 써진 파일이 있으면 `needs_check` |
| 복사한 뒤 기록하기 전 | 해시가 같으므로 다시 복사하지 않고 `done`으로 적는다 |
| 외부 반영을 `done`으로 저장한 뒤 | 단계를 `succeeded`로 끝낸다 |

`startRun`은 답을 받지 못했으면 같은 `requestId`로 다시 부른다. `resend`는 그대로 다시 부르면 안 된다. 이미 `sent`라 거절하므로 부르는 쪽이 저장된 상태를 먼저 보아야 한다.

### 거절과 내부 오류

| 오류 | 뜻 |
|---|---|
| `NotFound` | 업무, 실행, 단계, 승인, 메시지, 버전이 없다. 영구 삭제한 업무도 여기에 든다 |
| `Refused` | 지금 상태에서는 할 수 없거나 받을 수 없는 요청이다. 메시지를 사용자에게 그대로 보여 줄 수 있다. `ForbiddenTransition`도 여기에 든다 |
| `InvalidDefinition`, `VersionConflict` | 업무 정의의 문제, 다른 곳에서 먼저 저장함 |
| 그 밖의 `Error` | 내부 오류 |

세션의 `ack`, 보고는 `Refused`를 `{ ok: false, error }`로 답하지만, `ForbiddenTransition`은 상태를 확인한 뒤의 버그이므로 던진다.

`apps/hub/test/e2e-crash*.test.ts`가 주간 보고서 업무를 끝까지 실행하며 모든 쓰기 직후에 한 번씩 Hub를 끄고, 끝난 뒤 파일이 하나이고 승인한 내용과 같은지, 스크립트와 지시가 되풀이되지 않았는지, 끝나지 않은 기록이 없는지 확인한다. 수정 요청과 그 뒤의 검사 실패, 검사 실패 뒤 재시도, 전송 실패, 지시를 받은 뒤 세션이 새로 열림, 되풀이할 수 없는 스크립트도 같은 방법으로 확인한다.

작업이 도는 중에는 쓰기가 없으므로 Runner도 함께 꺼진 경우는 자리를 정해 따로 확인한다(`e2e-crash-scripts.test.ts`). `collect`, `verify`, `render`마다 Runner가 작업을 시작한 뒤, 그리고 Runner의 `exited` 답을 받고 기록하기 전에 둘 다 끈다. `check`이거나 `idempotent: true`면 한 번 더 실행해 모두 두 번이고, 아니면 한 번만 실행하고 `needs_check`가 되어 사용자의 성공, 실패 확정을 따른다.

`e2e-session.test.ts`는 실제 Hub, Runner, bridge를 띄우고 Claude만 흉내 내어, 문서 업무의 완주와 Hub를 다시 켰을 때 지시와 보고가 되풀이되지 않는 것을 확인한다.

위의 강제 종료 시험은 한 프로세스 안에서 가짜 Runner로 한다. `e2e-runner.test.ts`는 Hub, Runner, 스크립트를 실제 프로세스로 띄워 아래를 확인한다.

| 강제 종료한 것 | 확인하는 것 |
|---|---|
| 없음 | 문서 업무가 `.mjs`와 `.ps1` 스크립트, 가짜 세션, 승인을 거쳐 파일 하나를 저장한다. 폴더와 스크립트 이름에 한글과 공백이 있다 |
| 스크립트가 도는 중의 Hub | 스크립트가 같은 pid로 계속 돌고, 새 Hub가 결과를 받아 다음 단계로 간다. 시작은 한 번이다 |
| 위와 같고, Hub가 꺼진 동안 스크립트도 끝남 | 결과와 시작 횟수가 같다 |
| 스크립트가 도는 중의 Runner | 스크립트도 함께 죽는다. Runner가 없는 동안 실행은 `running`이다. Runner가 다시 뜨면 `idempotent: true`는 한 번 더 실행해 끝나고, 아니면 다시 실행하지 않고 `needs_check`가 된다 |

### Runner가 죽었다가 다시 떴을 때

Runner가 죽으면 직접 띄운 프로그램(본체)은 함께 죽지만, 그 프로그램이 띄운 프로그램은 계속 돌 수 있다. 이때 `unknown`이라고 답하면 Hub가 같은 스크립트를 하나 더 시작하므로, 남은 것이 모두 끝난 뒤에만 `unknown`이라고 답한다. 원본은 `apps/runner/src/recovery.ts`와 `processes.ts`다. 새 Runner는 pipe를 연 뒤 요청에 답하기 전에 `Jobs.recover()`를 한 번 부르고, 끝날 때까지의 요청에는 503으로 답한다.

Runner는 항상 사용자가 로그인한 Windows 세션에서 띄워야 한다. 남은 프로그램을 찾을 때 지금 세션이 시작한 시각과 비교하므로, 서비스처럼 다른 세션에서 띄우면 살아 있는 작업을 `unknown`으로 볼 수 있다.

1. `runner/jobs/`에서 `result.json`이 없는 작업을 고른다. `job.json`에 `pid`가 없거나 `lost: true`인 작업은 바로 `unknown`이다. 남은 것이 없으면 프로세스를 조회하지 않는다.
2. Windows의 프로세스 목록을 한 번 조회해 작업마다 남은 프로그램을 찾는다.
   - 지금의 Windows 로그인 세션보다 먼저 시작한 작업은 남은 것이 없다. 로그아웃하거나 PC를 끄면 모두 끝나고, 그 전의 pid는 다른 프로그램이 쓸 수 있기 때문이다.
   - 본체는 pid가 같고, 띄우기 직전(`launchedAt`)부터 직후(`startedAt`)까지의 앞뒤 2초 안에 시작한 프로세스다.
   - 본체가 없으면 부모 pid가 본체의 pid인 프로세스가 자식이다. 그 pid를 지금 다른 프로세스가 쓰거나 더 나중의 작업이 썼으면, 그보다 먼저 시작한 것만 자식이다. 처음 시작한 때부터 제한 시간과 1분이 지난 뒤에 생긴 것도 자식이 아니다. 본체는 제한 시간에 끝나기 때문이다.
   - 자식의 자식도 같은 방법으로 잇는다. 부모보다 먼저 시작한 프로세스와 지금의 Runner 자신은 뺀다.
3. 남은 것이 없으면 `job.json`에 `lost: true`를 적고 `unknown`이라고 답한다. 다음부터는 그 pid를 찾지 않는다. 같은 작업을 다시 시작하면 새 기록이 되어 지워진다.
4. 남은 것이 있으면 `running`이다. 다시 시작하라는 요청에는 아무 일도 하지 않는다. 1초마다 pid가 살아 있는지 보고, 모두 없어졌거나 60초가 지났으면 다시 조회한다. 그사이 늘어난 후손이 있으면 계속 기다리고, 없으면 3으로 간다.
5. 종료 요청이 오거나 처음 시작한 때부터 잰 제한 시간이 지나면 다시 조회해 pid와 시작 시각이 여전히 같은 것만 끝낸다. 남아 있으면 5초마다 되풀이한다. 다시 떴을 때 이미 제한 시간이 지났으면 곧바로 끝낸다.

어떻게 끝나도 종료 코드를 알 수 없으므로 결과는 `unknown`이다.

| 문제 | 처리 |
|---|---|
| 처음 조회에 실패, 작업 폴더나 `result.json`, `job.json`을 읽을 수 없음 | `recover`가 실패한다. 모르는 채로 답하지 않도록 Runner는 이유를 stderr와 `runner.log`에 남기고 코드 1로 끝난다 |
| 그 뒤의 조회에 실패 | `running`으로 두고 1초부터 5초까지 간격을 늘려 다시 한다. 처음과 12번째마다 `runner.log`에 남긴다 |
| `job.json`의 내용이 잘못됨 | 남은 프로그램을 찾지 못하므로 `unknown`으로 답하고, Runner가 뜰 때마다 `runner.log`에 남긴다 |
| 끝낼 수 없음(권한 등) | `running`으로 두고 되풀이하며 처음과 12번째마다 `runner.log`에 남긴다 |
| `lost: true`를 적을 수 없음 | `runner.log`에 남기고 `unknown`으로 답한다. 다음에 뜰 때 다시 찾는다 |

알려진 한계:

- 프로그램을 띄운 뒤 `job.json`에 pid를 적기 전의 아주 짧은 사이에 Runner가 죽으면, 그 사이 스크립트가 띄운 프로그램은 찾지 못하고 `unknown`이 된다.
- 중간 프로세스가 먼저 끝난 후손은 찾지 못한다.
- 본체가 죽은 뒤 제한 시간(과 1분) 안에 그 pid를 쓴 다른 프로그램이 자식을 남기고 이미 끝났으면, 그 자식을 우리 것으로 볼 수 있다. 그러면 `running`으로 남다가 제한 시간에 그 프로그램을 끝낸다.
- 시작 시각은 PC의 시계로 비교한다. 로그인한 뒤 작업을 시작하기 전에 시계를 로그인 시각보다 뒤로 돌렸으면 살아 있는 작업을 `unknown`으로 볼 수 있다. Runner를 전과 다른 로그인 세션에서 띄운 때도 같다. 작업이 도는 동안 시계가 조금만 뒤로 가도 자식이 부모보다 먼저 시작한 것처럼 보여 빠질 수 있고, 남은 것이 그것뿐이면 `unknown`이 된다.

### 실패와 재시도

- `onFail`이 없거나, 이 실행에서 그 단계가 실패한 횟수가 `max`를 넘으면 단계와 실행을 `failed`로 끝낸다. `max: 2`면 세 번째 실패에서 끝난다. 시작하지 않은 뒤 단계는 `cancelled`가 된다.
- 그 밖에는 `retryStep`과 그 뒤에 이어진 단계마다 `attempt`를 올린 새 `pending` 행을 넣고 `runs.rewound`를 남긴다. 아직 `pending`인 단계는 그대로 쓴다. 단계의 현재 상태는 `attempt`가 가장 큰 행이다.
- `retryStep`의 새 행 `feedback`에 실패한 단계, 이유, 출력의 끝부분을 넣는다.
- 지시에 넣는 지난 실패가 10,000자를 넘으면 앞과 끝을 남기고 가운데를 빼며 `[N자 생략]`을 그 자리에 적는다.

### 취소

`cancelRun`은 실행, 끝나지 않은 단계, 끝나지 않은 메시지를 한 트랜잭션에서 `cancelled`로 바꾼 뒤 작업을 죽인다. 이 버전이 모르는 상태의 실행과 단계는 같은 트랜잭션에서 `needs_check`를 거쳐 취소한다. 정의를 읽지 않으므로 읽을 수 없는 정의의 실행도 취소한다. 이미 끝난 실행이면 `ForbiddenTransition`이다. 그 뒤에 온 지시의 `ack`와 보고는 거부한다. 끝나지 않은 단계의 지시를 보낸 적이 있으면 같은 트랜잭션에서 `cancel` 메시지를 넣는다. 그래서 바로 뒤에 꺼져도 다시 뜬 Hub가 보낸다. 보내지 않은 지시만 있었거나 보고를 마쳤으면 넣지 않는다. 지시를 받은 세션이 아닌 새 세션이 연결돼도 보낸다. `cancel`이 `queued`, `sent`, `unconfirmed`인 동안 `toolsBlocked`가 그 업무의 도구를 막을 이유를 주고, `ack`가 오면 풀린다. 죽이지 못했거나 그 전에 Hub가 꺼지면, tick이 Runner가 `exited`나 `unknown`이라고 답할 때까지 다시 죽인다. 늦게 온 결과는 `jobs` 행만 고친다.

앞에서 Runner가 모른다고 해 `unknown`으로 닫은 작업도 스크립트가 실제로는 돌고 있을 수 있다. 그래서 취소하는 트랜잭션에서 그 실행의 `unknown` 작업을 모두 `running`으로 되돌리고 작업마다 `jobs.status`를 한 번 남긴 뒤 위와 같이 정리한다. Runner가 여전히 모르면 다시 `unknown`으로 닫고 더 묻지 않는다. Runner에 닿지 못하면 닿을 때까지 tick마다 다시 묻는다. `failed` 확정도 같다.

### `needs_check` 확정

`resolveStep`은 단계와 실행이 모두 `needs_check`일 때만 받는다. 단계의 `result`에 `{ confirmedBy: 'user', outcome }`을 저장한다.

승인을 기다리던 실행이 모르는 단계 상태 때문에 `needs_check`가 됐다면, `succeeded`로 확정한 뒤 실행은 `running`이 되고 승인 단계가 아직 `waiting`이면 다음 tick이 새 승인을 만든다. 승인 단계 자체가 `needs_check`면 `failed` 확정, 취소, 이어서 진행만 할 수 있다.

작업(`jobs`)이 있는 단계를 `succeeded`로 확정하면 Runner에 먼저 묻는다. 답을 기다리는 사이에 취소됐을 수 있으므로, 답을 받은 뒤 트랜잭션에서 단계와 실행이 아직 `needs_check`인지와 lease를 다시 확인한다. 작업이 없는 단계와 `failed`는 묻지 않는다.

| Runner의 답 | 처리 |
|---|---|
| `unknown` | 확정한다. 작업 기록이 아직 `running`이면 같은 트랜잭션에서 `unknown`으로 닫고 `jobs.status`를 남긴다 |
| `running` | 아직 실행 중이라고 알리고 거부한다 |
| `exited` | 결과가 확인됐으니 이어서 진행(`resumeRun`)하라고 알리고 거부한다 |
| 연결 오류 | 끝났는지 확인할 수 없다고 알리고 거부한다 |

거부하면 상태도 이벤트도 남기지 않는다.

- `succeeded`: `output`이 있으면 `out/`에 비어 있지 않은 파일이 있어야 한다. 없으면 오류이고 상태는 그대로다. 실행은 `running`이 되어 다음 단계로 간다.
- `approval` 단계는 `succeeded`로 확정할 수 없다. 승인은 `decide`로만 받는다.
- `action` 단계는 외부 반영도 같은 트랜잭션에서 따라간다. `succeeded`면 `done`, `failed`면 `failed`다. 이미 `done`이면 그대로 둔다. 단계 결과와 `effects.result`에 `path`, `sha256`(승인한 내용), `found`, `foundAt`을 남긴다. `found`는 확정할 때 다시 본 것이 아니라 `foundAt`에 본 것이며 `matched`(같음), `differs`(다름), `missing`(없음), `unreachable`(읽을 수 없음)이다. 본 적이 없으면 단계 결과에 `not_checked`로 적고 `foundAt`은 없다. 저장을 시도한 기록이 없거나 `failed`면 `succeeded`로 확정할 수 없다. 대상 폴더의 파일은 건드리지 않는다.
- `failed`: `onFail`을 따르지 않고 실행을 `failed`로 끝낸다. 그 단계의 지시를 보낸 적이 있으면 취소와 같이 `cancel` 메시지를 넣고 `ack`까지 도구를 막는다. 세션이 스스로 실패를 보고해 끝난 실행에는 보내지 않는다. 스크립트가 아직 돌고 있으면 tick이 끝낸다(위의 "취소").
- 정의를 읽을 수 없으면 `succeeded`는 그 이유를 알리고 거부한다. `failed`는 받으며, `action` 단계면 그 단계의 끝나지 않은 `file.publish`를 찾아 함께 `failed`로 둔다.

### `needs_check`와 `waiting_limit`에서 이어서 진행

`resumeRun`은 결과를 정하지 않고, `needs_check`나 `waiting_limit`인 실행을 한 트랜잭션에서 `running`으로 돌린다. 그 밖의 상태는 거부한다. 새 버전에서 이전 버전으로 되돌렸을 때 멈춘 실행을, 그 정의와 상태를 아는 버전으로 돌아간 뒤 잇는 데 쓴다. 스스로 이어 가지는 않으며 사용자가 고른다. (자체 결정)

| `needs_check`인 단계 | 그 뒤 tick이 하는 일 |
|---|---|
| 없음(시작하기 전에 멈춤) | 다음 `pending` 단계를 시작한다. 입력을 준비하기 전이었으면(`runs.prepared`가 없음) 준비부터 한다 |
| `script`, `check` | `running`으로 돌리고 Runner에 다시 묻는다. Runner도 모르면 위의 `unknown`과 같다 |
| `agent` (`waiting_limit`이면 `running`인 단계) | `running`으로 돌리고 위의 "이어서 진행"을 보낸다. 지시를 만든 기록이 없으면 거부한다 |
| `approval` | `waiting`으로 돌리고 새 승인을 만든다 |
| `action` | `running`으로 돌리고 외부 반영 기록을 따른다. 기록이 `needs_check`면 다시 `needs_check`가 되므로 `resolveStep`으로 확정한다 |

이 버전이 여전히 다룰 수 없으면 다음 tick이 다시 `needs_check`로 바꾼다.

## 업무 저장과 영구 삭제

원본은 `apps/hub/src/works/works.ts`다. 입력과 거부 조건은 [functional-spec.md](functional-spec.md)에 있다.

저장(만들기, 고치기, 되돌리기) 순서:

1. `data/versions/<workId>/.tmp-*`에 버전 전체를 쓴다.
2. `writeTx` 안에서 lease와 바탕 버전을 다시 확인하고, 임시 폴더를 `<version>`으로 바꾼 뒤 DB에 저장한다. 그 이름의 폴더가 이미 있으면 DB에 없는 남은 것이므로 바꾼다.
3. 여기서 저장한 쪽에 돌아온다. 아래 두 가지는 뒤에서 하고, `settled()`로 끝날 때까지 기다릴 수 있다.
4. 영구 삭제하지 않은 업무 중 `works/<id>/`가 현재 버전과 다른 것을 버전 폴더에서 다시 쓴다. 방금 저장한 업무, 앞에서 쓰지 못한 업무, 도중에 꺼져 어긋난 업무가 여기에 든다. 쓰지 못하면 `works.copy_failed` 이벤트를 남긴다.
5. 쓰지 못한 업무 폴더를 빼고 `works` 저장소를 커밋한다. 실패하면 함께 커밋하려던 업무마다 `works.git_failed` 이벤트를 남긴다. 4, 5가 실패해도 저장은 유효하며 다음 저장이 다시 시도한다.

커밋에 실패했을 때 `works/.git`에 잠금 파일(`index.lock`, `HEAD.lock`, `refs/heads/*.lock`)이 있으면, 만든 지 30초가 될 때까지 기다렸다가 지우고 한 번 더 한다. 30초는 git 명령 하나의 제한 시간이라 그보다 오래된 잠금은 주인이 죽은 것이다. 기다리는 사이에 새로 만들어진 잠금은 지우지 않고 실패로 남긴다. 기다리는 동안에도 저장은 바로 돌아오지만 뒤의 커밋과 영구 삭제의 `works/<id>/` 삭제는 기다린다. `stop()`을 부르면 기다리기를 그만두고 실패로 남기며, 다음에 Hub가 뜰 때 `reconcile()`이 같은 방법으로 마저 한다.

4, 5와 영구 삭제의 `works/<id>/` 삭제는 한 번에 하나만 한다. 커밋을 기다리는 동안 저장이 여러 번이면 차례가 됐을 때의 마지막 내용을 한 번에 커밋하고, 커밋 메시지에 저장마다 한 줄씩 적는다. 차례가 됐을 때 lease를 잃었으면 `works/`를 건드리지 않고 `ctx.log`로 남긴다. 저장한 뒤 커밋하기 전에 꺼지면 다음 저장이 맞춘다.

영구 삭제 순서:

1. 그 업무의 작업(`jobs`) 중 `exited`나 `unknown`이 아닌 것이 있으면 스크립트가 아직 돌 수 있으므로 아무것도 지우지 않는다. 작업마다 `works.purge_failed`를 남기고 `Refused`를 던진다. tick이 작업을 정리한 뒤 다시 부른다.
2. 한 트랜잭션에서 `purged_at`을 적고, 저장한 정의와 메시지 본문, 산출물 경로, 실행 요청(`runs.request`), 단계의 `result`와 `feedback`, 작업의 `jobs.log_path`, 질문(`decision`)과 도구 승인(`tool`)의 `payload`와 `reason`을 비우고, 업무 토큰(`work_tokens`), 도구와 서브에이전트 기록(`tool_calls`, `subagent_runs`)을 지우고, `works.purged` 이벤트를 남긴다. 행, 그 밖의 승인 기록, 외부 반영 기록, 이벤트는 감사 기록으로, 사용량(`usage`)은 내용이 없는 숫자라 그대로 둔다.
3. `data/versions/<workId>/`, `works/<workId>/`(커밋), `workspaces/<workId>/`, 그 업무의 작업 폴더(`runner/jobs/<jobId>/`), `.run/<workId>/`, 영구 삭제하지 않은 다른 업무가 쓰지 않는 산출물 사본을 지운다. 링크와 junction은 따라가지 않고 링크만 지운다. 작업 폴더의 위치는 DB의 작업 id로 정하고 `log_path`는 쓰지 않는다. 폴더 이름으로 쓸 수 없는 id면 지우지 않고 실패로 다룬다. 다른 일을 막지 않게 하나씩 기다리며 지우고, 지우기 전마다 lease를 확인한다. 산출물 사본은 지우기 직전에 다른 업무가 쓰지 않는지 다시 확인하며, 그사이 보관되지 않게 확인과 삭제를 한 번에(동기로) 한다.
4. 지우지 못한 것은 `works.purge_failed` 이벤트(`path`, `message`)를 남기고 나머지를 계속 지운 뒤 `remaining`(`path`, `reason`)으로 돌려준다. 같은 경로를 같은 이유로 못 지운 이벤트는 한 번만 남긴다.
5. 남은 것이 없으면 `files_removed_at`을 적는다. 남았으면 비워 두며, 영구 삭제를 다시 부르거나 `purgeExpired`가 마저 지운다.

같은 업무의 영구 삭제를 동시에 부르면 한 번만 하고 같은 결과를 돌려준다.

`purgeExpired()`는 휴지통에 넣은 지 30일이 된 업무를 영구 삭제하고, `purged_at`은 있고 `files_removed_at`이 없는 업무의 파일을 마저 지운다. 업무마다 지우기 직전에 조건을 다시 확인하므로, 그사이 복원한 업무는 지우지 않는다. 스크립트가 돌 수 있는 업무는 건너뛴다. 한 업무의 오류는 다음 업무를 막지 않고 모두 본 뒤 던진다. lease를 잃으면 바로 멈춘다. Hub가 뜰 때와 1시간마다 부른다.

## 설정과 스크립트의 근거

확인 날짜는 2026-12-25다. 되돌리려면 `lease.ts`의 해당 코드를 지운다. 파일, 레지스트리, 작업 스케줄러, 권한은 바꾸지 않는다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `writeTx`, `acquireLease`, `renewLease`를 `BEGIN IMMEDIATE`로 시작 (`apps/hub/src/db/lease.ts`) | lease를 확인한 뒤 커밋할 때까지 다른 연결이 lease를 가져가면 안 된다. 기본값(`DEFERRED`)은 읽은 뒤 쓰기로 올릴 때 `SQLITE_BUSY`가 날 수 있다. 부작용은 쓸 것이 없어도 쓰기 잠금을 잡는 것이며, 다른 연결은 `busy_timeout`(5초)까지 기다린다 | https://www.sqlite.org/lang_transaction.html#deferred_immediate_and_exclusive_transactions | `IMMEDIATE`는 쓰기 문장을 기다리지 않고 바로 쓰기 트랜잭션을 시작하며, 다른 연결이 쓰는 중이면 `SQLITE_BUSY`가 날 수 있다. 쓰기 트랜잭션은 동시에 하나뿐이다. |
| better-sqlite3의 `db.transaction(fn).immediate()` 사용, `transition` 안쪽은 `db.transaction(fn)`(savepoint) | 예외가 나면 자동으로 되돌린다. 안쪽 savepoint는 호출한 쪽이 오류를 잡아도 이벤트 없는 상태 변경이 남지 않게 한다 | https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md#transactionfunction---function | 함수가 정상 종료하면 커밋하고 예외면 되돌린다. 트랜잭션 안에서 부르면 savepoint가 되며, async 함수에는 쓸 수 없다. |
| 입력 폴더의 항목 종류를 `lstat`으로 확인 (`apps/hub/src/engine/prepare.ts`) | 링크나 junction을 따라가 등록하지 않은 폴더의 파일을 복사하지 않는다. 되돌리려면 `listTree`의 `isSymbolicLink` 줄을 지운다. 부작용은 링크로 넣은 자료가 빠지는 것이며 `runs.prepared`의 `skipped`에 남는다 | https://nodejs.org/docs/latest-v24.x/api/fs.html#fslstatpath-options-callback | 심볼릭 링크면 가리키는 파일이 아니라 링크 자체의 정보를 준다. junction은 공식 문서에 없음. 직접 시험: Windows 11, Node 24에서 junction도 링크로 나온다(`apps/hub/test/engine-jobs.test.ts`) |
| 임시 폴더 안의 폴더는 `mkdir`에 `recursive`를 주지 않고 만듦 (`apps/hub/src/engine/prepare.ts`) | 복사하는 사이에 영구 삭제나 취소가 지운 폴더를 다시 만들지 않고 오류로 끝난다. 되돌리려면 `copyTree`의 `mkdir`에 `recursive: true`를 준다. 확인 날짜 2026-12-26 | https://nodejs.org/docs/latest-v24.x/api/fs.html#fspromisesmkdirpath-options | `recursive`는 상위 폴더도 만들지를 정하며 기본값은 `false`다. |
| 실행 폴더의 이름 바꾸기만 `EPERM`, `EACCES`, `EBUSY`일 때 50 ms 간격으로 10번 다시 함 (`LOCK_RETRIES`, `LOCK_RETRY_MS`, `apps/hub/src/locked.ts`, 횟수와 간격은 자체 결정). 버전 폴더, 업무 토큰 파일, 실패한 `agent` 시도가 남긴 파일의 이름 바꾸기와, 새 시도 전에 이전 산출물을 지우는 것도 같다 | 새로 쓴 파일을 백신 등이 잠깐 열면 큰 입력을 처음부터 다시 복사해야 한다. 기다리는 동안 트랜잭션을 잡지 않는다. 나머지는 다시 하지 않으면 사용자의 저장이나 활성화가 거절되거나 단계가 실패로 끝난다. 동기 함수라 기다리는 동안(최대 0.5초) Hub 전체가 멈추는 것이 부작용이다. 산출물 보관은 다음 `tick`이나 세션의 다음 보고가 다시 하므로 넣지 않았다. 계속 잠겨 있으면 오류를 0.5초 늦게 안다. 되돌리려면 `prepareRun`의 되풀이를 지우고 `renameWaiting`, `removeWaiting`을 `renameSync`, `rmSync`로 바꾼다. 확인 날짜 2026-12-27 | https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/ns-ntifs-_file_rename_information#remarks | 폴더나 그 하위 폴더에 열린 핸들이 있는 파일이 있으면 폴더의 이름을 바꿀 수 없다. Node의 오류 코드는 이 문서에 없음. 직접 시험(Windows 11, Node 26): 다른 프로세스가 공유를 모두 허용하고 파일 하나를 열어도 `EPERM`이고, 닫으면 바로 된다. 파일 하나는 삭제 공유를 허용하지 않고 열었을 때만 이름을 바꾸거나(`EBUSY`) 지울(`EPERM`) 수 없다 |
| 휴지통 보관 30일 (`TRASH_MS`, `apps/hub/src/works/works.ts`) | ARCHITECTURE.md 5장의 기본값이다. 잘못 지운 업무를 되찾을 시간을 두면서 파일이 계속 쌓이지 않게 한다. 되돌릴 수 없는 삭제이므로 줄일 때 주의한다 | 공식 문서에 없음 | 자체 결정한 값이다 |

아래는 Runner가 다시 떴을 때의 설정(`apps/runner/src/recovery.ts`, `processes.ts`)이다. 작업 폴더의 `job.json`과 `runner/runner.log`만 고치고 레지스트리, 작업 스케줄러, 권한은 바꾸지 않는다. 되돌리려면 해당 코드를 지운다. 그러면 결과 없는 작업이 모두 바로 `unknown`이 된다. 확인 날짜는 2026-12-26이다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `Get-CimInstance Win32_Process`로 `ProcessId`, `ParentProcessId`, `CreationDate`를 조회 | 죽은 본체의 후손을 부모 pid로 찾는다. 시작 시각을 함께 보지 않으면 pid를 재사용한 사용자의 다른 프로그램을 끝낼 수 있다. 조회만 하며 부작용은 한 번에 1초쯤 걸리는 것이다. 관리자 권한 없이 모든 프로세스의 시작 시각이 읽힌다(직접 시험: Windows 11, 330개) | https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-process | pid는 재사용된다. `ParentProcessId`는 이미 끝난 프로세스나 그 pid를 재사용한 프로세스를 가리킬 수 있으며, `CreationDate`로 부모가 나중에 생긴 것인지 가릴 수 있다. |
| `<SystemRoot>\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -Command <글>`, 제한 30초(자체 결정) | 절대 경로라 `PATH`의 다른 프로그램이 실행되지 않고, 사용자의 프로필에 영향을 받지 않으며, 입력을 기다리며 멈추지 않는다. 시각은 지역 설정과 관계없게 숫자(ms)로 받는다. 마지막 줄이 `end`가 아니면 잘린 것으로 보고 실패로 다룬다 | https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_powershell_exe?view=powershell-5.1#parameters | `-NoProfile`은 프로필을 읽지 않는다. `-NonInteractive`면 입력을 요구하는 기능이 멈추지 않고 오류가 된다. 스크립트를 끝내는 오류가 나면 종료 코드가 1이다. |
| 위의 PowerShell에 `PSModulePath`를 넘기지 않음 | PowerShell 7에서 띄운 Runner가 그 값을 물려주면 Windows PowerShell이 맞지 않는 모듈을 읽어 조회가 실패할 수 있다. 이 프로세스에만 적용된다 | https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_psmodulepath?view=powershell-5.1#windows-powershell-startup | 값이 없으면 Windows PowerShell이 기본 경로로 만든다. PowerShell 7이 중간 프로세스를 거쳐 Windows PowerShell을 띄우면 PowerShell 7의 모듈 경로가 남아 모듈을 읽지 못할 수 있다. |
| 같은 `SessionId`인 `winlogon.exe`의 `CreationDate`를 로그인 세션의 시작으로 봄. 없으면 이 확인을 건너뜀 | 로그아웃하면 프로그램이 모두 끝나므로 그 전의 pid를 찾지 않는다. 빠른 시작은 커널을 이어 쓰므로 PC가 켜진 시각으로는 알 수 없다 | https://learn.microsoft.com/en-us/windows/win32/shutdown/logging-off , https://learn.microsoft.com/en-us/windows-hardware/drivers/kernel/distinguishing-fast-startup-from-wake-from-hibernation#preparing-for-fast-startup (`winlogon.exe`가 세션마다 새로 뜬다는 것은 확인한 공식 문서에 없음) | 로그아웃하면 그 로그온 세션의 모든 프로세스가 끝난다. 빠른 시작을 준비할 때도 앱을 닫고 모든 사용자 세션을 로그아웃한 뒤 커널만 저장한다. 직접 시험(Windows 11): 관리자 권한 없이 읽히고, 시각이 로그인 직전이다. 로그아웃한 뒤 바뀌는지는 시험하지 않았다 |
| 남은 프로그램은 `process.kill(pid, 'SIGKILL')`로 하나씩 끝냄 (자체 결정) | 방금 시작 시각을 확인한 프로세스만 끝낸다. `taskkill /T`가 pid를 재사용한 다른 프로그램을 끝내지 않는다는 보장은 공식 문서에 없다. 직접 시험(2026-12-26)에서 pid를 억지로 재사용하게 한 한 번은, 관계없는 더 오래된 프로그램이 끝나지 않았다. 부작용은 저장할 틈 없이 끝나는 것이다. 되돌릴 수 없다 | https://nodejs.org/docs/latest-v24.x/api/process.html#signal-events , https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/taskkill | Windows에서 `SIGINT`, `SIGTERM`, `SIGKILL`을 보내면 대상 프로세스가 무조건 끝난다. 신호 0은 프로세스가 있는지 시험하는 데 쓸 수 있다. `taskkill`의 `/t`는 지정한 프로세스와 그것이 띄운 자식을 끝낸다고만 적혀 있고, 자식을 가리는 방법은 없다. |
| 확인 1초(`POLL_MS`), 다시 조회 60초(`RECHECK_MS`), 시작 시각의 차이 2초(`START_SLACK_MS`), 제한 시간 뒤의 여유 1분(`END_SLACK_MS`) (자체 결정) | 평소에는 가벼운 pid 확인만 하고, 그 pid를 다른 프로그램이 쓰게 된 것은 60초 안에 알아챈다. 2초는 기록한 시각과 Windows가 아는 시각의 차이를 받아들인다. 띄우는 데 오래 걸린 때는 `launchedAt`이 따로 덮는다. 1분은 듣지 않는 본체를 되풀이해 끝내는 시간이며, 그 뒤에 생긴 프로그램을 우리 것으로 보고 끝내지 않게 한다. 부작용은 본체가 1분 넘게 끝나지 않고 버티며 띄운 자식을 찾지 못하는 것이다 | 공식 문서에 없음 | 자체 결정한 값이다 |
