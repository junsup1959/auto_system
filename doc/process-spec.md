# 프로세스 정의서

최종 수정일: 2026-12-25
변경 요약: 새 문서. 실행 권한(lease)과 쓰기 트랜잭션, 실행·단계·업무·메시지의 상태 전이를 적었다. `writeTx`가 async 함수를 거부하는 것과 업무 저장·영구 삭제 순서를 더했다.

지금 구현된 것은 `apps/hub`의 lease, 상태 전이 함수, 업무 관리다. 실행 엔진, 승인, 배포 절차는 아직 없다.

## 실행 권한 (lease)

새 Hub와 이전 Hub가 같은 DB를 쓸 수 있으므로, 쓰기는 lease를 가진 Hub만 한다. 원본은 `apps/hub/src/db/lease.ts`다. 저장 위치는 `leases` 테이블의 `hub` 행이며 `holder`(Hub 프로세스마다 고유), `epoch`(번호), `expires_at`을 담는다.

| 동작 | 처리 |
|---|---|
| 얻기 `acquireLease` | 행이 없거나, 만료됐거나(`now >= expires_at`), 내 것이면 번호를 1 올리고 `{ holder, epoch }`를 돌려준다. 다른 holder의 lease가 유효하면 `null`. 가진 Hub가 다시 얻으면 이전 lease 객체로는 더 쓸 수 없다 |
| 갱신 `renewLease` | holder와 번호가 같으면 `expires_at = now + ttlMs`. 다르면 `LeaseLostError` |
| 쓰기 `writeTx` | `BEGIN IMMEDIATE`로 시작해 holder와 번호를 확인한 뒤 함수를 실행한다. 다르면 함수를 부르지 않고 `LeaseLostError` |

- 만료는 **다른 Hub가 가져갈 수 있는 시점**일 뿐이다. 만료됐어도 가져간 Hub가 없으면 계속 쓰고 갱신할 수 있다. 절전에서 깨어난 Hub가 멈추지 않게 하기 위해서다.
- 마이그레이션, 얻기, 갱신 말고는 모든 쓰기가 `writeTx`를 거쳐야 한다.
- `writeTx`에 넘기는 함수는 동기 함수다. async 함수는 부르기 전에 거부한다(첫 `await` 뒤의 쓰기는 lease 확인 없이 커밋되기 때문이다). async가 아닌데 promise를 돌려주는 함수는 실행한 뒤 오류를 던지고 되돌린다. 두 경우 모두 타입 검사에서도 거부한다.
- `acquireLease`, `renewLease`, `writeTx`는 이미 열린 트랜잭션 안에서 부르면 오류다. `writeTx`는 겹쳐 쓸 수 없다.
- lease를 언제 얻고 얼마마다 갱신할지(`ttlMs`)를 정하는 코드는 아직 없다.

## 상태 전이

상태는 `transition(ctx, kind, id, to, { reason?, data? })` 하나로만 바꾼다(`apps/hub/src/engine/transition.ts`). 같은 DB의 `writeTx` 안이 아니면 오류다. 상태 변경, 시각 기록, 이벤트 1건이 함께 저장되거나 함께 취소된다.

아래 표에 없는 전이는 `ForbiddenTransition`이다. 같은 상태로의 전이도 표에 없다. 대상 행이 없으면 오류다.

### 실행 (`run`)

| 지금 상태 | 갈 수 있는 상태 |
|---|---|
| `queued` | `running`, `cancelled` |
| `running` | `waiting_approval`, `waiting_input`, `waiting_session`, `waiting_work`, `waiting_limit`, `needs_check`, `succeeded`, `failed`, `cancelled` |
| `waiting_approval`, `waiting_input`, `waiting_session`, `waiting_work`, `waiting_limit` | `running`, `cancelled` |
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

### 모르는 상태

새 버전이 쓴 상태를 이전 버전이 만나면, 실행과 단계는 `needs_check`로만 갈 수 있고 업무와 메시지는 어디로도 갈 수 없다. 모르는 상태로 바꾸는 전이는 항상 거부한다.

### 함께 기록하는 값

| 대상 | 때 | 컬럼 |
|---|---|---|
| 실행, 단계 | 처음 `running`이 될 때 | `started_at` |
| 실행, 단계 | `succeeded`, `failed`, `cancelled`가 될 때 | `ended_at` |
| 업무 | `trashed`가 될 때 | `trashed_at`, `trashed_from` |
| 업무 | 복원할 때 | 위 두 값을 지운다 |
| 메시지 | `sent`가 될 때마다 | `sent_at` |

이벤트는 `type`이 `<kind>.status`, `payload`가 `{ id, from, to, reason, data }`다(`reason`, `data`는 넘기지 않으면 없다). `work_id`, `run_id`는 대상에서 찾아 채운다. 업무 이벤트와 실행에 속하지 않은 메시지의 이벤트는 `run_id`가 비어 있다.

## 업무 저장과 영구 삭제

원본은 `apps/hub/src/works/works.ts`다. 입력과 거부 조건은 [functional-spec.md](functional-spec.md)에 있다.

저장(만들기, 고치기, 되돌리기) 순서:

1. `data/versions/<workId>/.tmp-*`에 버전 전체를 쓴다.
2. `writeTx` 안에서 lease와 바탕 버전을 다시 확인하고, 임시 폴더를 `<version>`으로 바꾼 뒤 DB에 저장한다. 그 이름의 폴더가 이미 있으면 DB에 없는 남은 것이므로 바꾼다.
3. 트랜잭션 밖에서, 영구 삭제하지 않은 업무 중 `works/<id>/`가 현재 버전과 다른 것을 버전 폴더에서 다시 쓴다. 방금 저장한 업무, 앞에서 쓰지 못한 업무, 도중에 꺼져 어긋난 업무가 여기에 든다. 쓰지 못하면 `works.copy_failed` 이벤트를 남긴다.
4. 쓰지 못한 업무 폴더를 빼고 `works` 저장소를 커밋한다. 실패하면 `works.git_failed` 이벤트를 남긴다. 3, 4가 실패해도 저장은 유효하며 다음 저장이 다시 시도한다.

영구 삭제 순서:

1. 한 트랜잭션에서 `purged_at`을 적고, 저장한 정의와 메시지 본문, 산출물 경로, 실행 요청(`runs.request`), 단계의 `result`와 `feedback`을 비우고, `works.purged` 이벤트를 남긴다. 행, 승인 기록, 외부 반영 기록, 이벤트는 감사 기록으로 그대로 둔다.
2. `data/versions/<workId>/`, `works/<workId>/`(커밋), `workspaces/<workId>/`, 영구 삭제하지 않은 다른 업무가 쓰지 않는 산출물 사본을 지운다. 링크와 junction은 따라가지 않고 링크만 지운다.
3. 지우지 못한 것은 `works.purge_failed` 이벤트(`path`, `message`)를 남기고 나머지를 계속 지운 뒤 오류를 던진다. 영구 삭제를 다시 부르면 남은 파일만 지운다. 자동으로 다시 부르는 코드는 아직 없다.

## 설정과 스크립트의 근거

확인 날짜는 2026-12-25다. 되돌리려면 `lease.ts`의 해당 코드를 지운다. 파일, 레지스트리, 작업 스케줄러, 권한은 바꾸지 않는다.

| 내용 | 이유 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| `writeTx`, `acquireLease`, `renewLease`를 `BEGIN IMMEDIATE`로 시작 (`apps/hub/src/db/lease.ts`) | lease를 확인한 뒤 커밋할 때까지 다른 연결이 lease를 가져가면 안 된다. 기본값(`DEFERRED`)은 읽은 뒤 쓰기로 올릴 때 `SQLITE_BUSY`가 날 수 있다. 부작용은 쓸 것이 없어도 쓰기 잠금을 잡는 것이며, 다른 연결은 `busy_timeout`(5초)까지 기다린다 | https://www.sqlite.org/lang_transaction.html#deferred_immediate_and_exclusive_transactions | `IMMEDIATE`는 쓰기 문장을 기다리지 않고 바로 쓰기 트랜잭션을 시작하며, 다른 연결이 쓰는 중이면 `SQLITE_BUSY`가 날 수 있다. 쓰기 트랜잭션은 동시에 하나뿐이다. |
| better-sqlite3의 `db.transaction(fn).immediate()` 사용, `transition` 안쪽은 `db.transaction(fn)`(savepoint) | 예외가 나면 자동으로 되돌린다. 안쪽 savepoint는 호출한 쪽이 오류를 잡아도 이벤트 없는 상태 변경이 남지 않게 한다 | https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md#transactionfunction---function | 함수가 정상 종료하면 커밋하고 예외면 되돌린다. 트랜잭션 안에서 부르면 savepoint가 되며, async 함수에는 쓸 수 없다. |
