# 인터페이스 다이어그램

최종 수정일: 2026-12-26
변경 요약: Hub 프로세스(`main.ts`, `hub.ts`, `loop.ts`)와 그 시작, 종료 순서를 더했다. 앞서 실시간 이벤트, API 경로와 그 규격, HTTP 서버의 경계, 설정 파일, 로그인 모듈을 더했다.

실행할 수 있는 것은 Hub 프로세스, Runner 프로세스, 사용자 만들기 명령이다. 그림에서 점선 상자와 "아직 없음"은 구현하지 않은 경계다. 함수와 값의 형식은 [interface-spec.md](interface-spec.md), 상태와 규칙은 [process-spec.md](process-spec.md)에 있다.

## 모듈 연결

화살표는 부르거나 읽고 쓰는 방향이다. 모듈 사이의 화살표는 실제로 실행되는 import와 같다. 다만 `server.ts`에서 `jobs.ts`로 가는 화살표와 `prepare`, `job`, `agent`에서 `works`로(버전 폴더 경로), `approval`에서 `artifacts/store.ts`로(사본 확인) 가는 화살표는 import가 아니라 부르는 쪽이 넘겨준 객체를 부르는 것이다. 타입만 가져오는 import는 그리지 않았다. `states.ts`와 `ports.ts`는 타입뿐이라 `transition.ts`와 두 인터페이스로 가는 선만 그렸다.

```mermaid
flowchart TB
  screen["화면<br/>아직 없음"]:::missing

  subgraph protocol["packages/protocol (@hub/protocol)"]
    definition["definition.ts<br/>work.yaml 검증, showSource, publishSource"]
    states["states.ts<br/>상태 이름"]
    ports["ports.ts<br/>JobRunner, SessionTransport, Clock"]
    wire["runner.ts<br/>IPC 규격, pipe 이름, 토큰 위치"]
    apiSchema["api.ts<br/>HTTP API의 본문과 응답 규격"]
  end

  subgraph hub["apps/hub (@hub/hub): Hub 프로세스"]
    hubMain["main.ts<br/>시작점, 신호, 종료 코드"]
    assembly["hub.ts<br/>startHub: 묶기, lease 대기, 닫기"]
    loop["loop.ts<br/>lease 갱신, tick, 정리"]
    works["works/works.ts, git.ts<br/>업무 저장, 상태, 영구 삭제<br/>settled, purgeExpired"]
    engine["engine/engine.ts<br/>startRun, tick, cancelRun, resolveStep, resumeRun"]
    prepare["engine/prepare.ts<br/>실행 폴더 준비"]
    graphs["engine/graph.ts<br/>다음 단계, 되돌아갈 단계"]
    job["steps/job.ts<br/>script, check"]
    agent["steps/agent.ts<br/>agent 지시와 보고"]
    approval["steps/approval.ts, approvals/approvals.ts<br/>승인 만들기, 판정"]
    action["steps/action.ts, effects/publish.ts<br/>file.publish"]
    handler["steps/handler.ts<br/>산출물 보관, 실패와 되돌리기, needs_check"]
    transition["engine/transition.ts<br/>상태를 바꾸는 유일한 통로"]
    db["db/<br/>lease.ts(writeTx), events.ts, migrate.ts, open.ts"]
    store["artifacts/store.ts<br/>ArtifactStore, resolveInside"]
    errors["errors.ts<br/>NotFound, Refused (works, engine, approvals, transition이 던짐)"]
    client["runner/client.ts<br/>RunnerClient"]
    createUser["auth/create-user.ts, enrol.ts<br/>PC에서 사용자 만들기"]
    auth["auth/auth.ts, password.ts, totp.ts<br/>로그인, 세션, 시도 제한"]
    config["config.ts<br/>설정, 운영 폴더의 경로"]
    api["api/server.ts, boundary.ts<br/>Host, Origin, 로그인 확인, 오류 응답<br/>로그인, 상태 확인 주소"]
    routes["api/works.ts, runs.ts, parse.ts<br/>API 경로, 본문 검증"]
    stream["api/events.ts<br/>/ws: 이벤트를 이어 보내기"]
  end

  subgraph runnerPkg["apps/runner (@hub/runner): Runner 프로세스"]
    main["main.ts<br/>시작점, 처리하지 못한 오류 기록"]
    server["server.ts<br/>pipe HTTP 서버, 토큰, 시작 순서"]
    jobs["jobs.ts<br/>Jobs: 실행, 제한 시간, 출력 한도, 종료"]
    command["command.ts<br/>프로그램 찾기, 명령줄, 환경 변수"]
    jobStore["store.ts<br/>기록, 출력, 결과 파일"]
    recovery["recovery.ts<br/>다시 떴을 때 남은 작업 지켜보기"]
    processes["processes.ts<br/>taskkill, 프로세스 조회(PowerShell)"]
  end
  script["스크립트 프로세스"]
  jobFiles[("runner/jobs/작업<br/>job.json, output.log, result.json<br/>runner/runner.log")]
  tokenFile[("runner/token")]

  settings[/"config/settings.yaml"/]
  sqlite[("SQLite 파일<br/>상태와 이벤트")]
  copies[("산출물 사본<br/>이름이 sha256")]
  versions[("업무 버전 폴더와 works/ git 저장소")]
  space[("작업 공간<br/>workspaces/업무/runs/실행<br/>in, out, templates")]
  inputs[/"입력 폴더 (읽기만)"/]
  target[/"대상 폴더 (새 파일만 추가)"/]

  runnerPort{{"JobRunner"}}
  transportPort{{"SessionTransport"}}
  bridge["bridge와 Claude 세션<br/>아직 없음"]:::missing
  fakeRunner["FakeRunner<br/>테스트용"]
  fakeTransport["FakeTransport<br/>테스트용"]

  screen -. "HTTP, WebSocket" .-> api
  hubMain --> assembly & errors
  assembly --> loop & api & engine & works & auth & config & store & client & db & errors
  loop --> db
  api --> auth & db & errors & works & handler
  api --> routes & stream
  stream --> api & db & apiSchema
  routes --> engine & works & transition & store & errors & apiSchema
  api & auth --> apiSchema
  createUser --> auth & config & db
  auth --> db & errors
  config --> wire & definition & store & errors
  config -- "읽기만" --> settings
  engine --> prepare & job & agent & approval & action
  engine --> works & graphs & handler & transition & db & definition
  job & agent & approval & action --> handler
  job & agent & approval & action --> transition & db
  handler --> graphs & store & transition & db & works
  prepare --> store & transition & db
  works --> store & transition & db & definition
  action --> approval & definition
  approval --> definition
  store --> definition
  transition --> db
  agent --> store
  job & agent & prepare --> works
  approval --> store
  db --> sqlite
  works --> versions
  prepare --> inputs
  prepare --> space
  prepare --> versions
  job & agent --> space
  store --> copies
  action & agent --> copies
  action --> target
  transition --> states

  ports --- runnerPort
  ports --- transportPort
  job --> runnerPort
  agent --> transportPort
  runnerPort --> client
  client --> wire
  client -- "named pipe 위의 HTTP" --> server
  client -- "요청마다 읽기" --> tokenFile
  main --> server & jobs & jobStore
  server --> jobs & jobStore & wire
  server -- "없을 때만 만들기" --> tokenFile
  jobs --> command & jobStore & processes & recovery
  recovery --> jobStore & processes & wire
  recovery -- "남은 프로그램 종료" --> script
  jobs & jobStore --> wire
  jobs --> script
  processes --> script
  jobStore --> jobFiles
  transportPort -.-> bridge
  runnerPort --> fakeRunner
  transportPort --> fakeTransport

  classDef missing stroke-dasharray: 5 5
```

- 상태와 이벤트는 모두 `writeTx`를 거쳐 SQLite에 쓴다. 엔진은 메모리에 진행 상태를 두지 않는다.
- `JobRunner`, `SessionTransport`는 인터페이스다. `JobRunner`는 `RunnerClient`와 테스트의 가짜(`apps/hub/test/fakes.ts`)가 구현하고, `SessionTransport`를 구현한 것은 테스트의 가짜뿐이다. Runner 프로세스는 `node apps/runner/src/main.ts <데이터 폴더>`로 직접 띄운다. Hub는 `node apps/hub/src/main.ts <운영 폴더>`다. 둘을 자동으로 띄우는 프로세스는 아직 없다.
- 세션이 Hub를 부르는 길(`ack`, `completeStep`, `failStep`, `sessionChanged`)은 `Engine`의 함수로만 있고, 아직 부르는 곳이 없다. bridge가 없는 동안 Hub는 모든 세션을 `offline`으로 본다.

## 업무 실행 순서

주간 보고서(`packages/protocol/test/fixtures/weekly-report.yaml`)에서 트리거를 비운 업무가 끝날 때까지의 호출이다. 사용자, 세션, Runner의 몫은 지금 테스트가 대신한다.

```mermaid
sequenceDiagram
  actor user as 사용자
  participant engine as Engine
  participant db as SQLite
  participant runner as JobRunner
  participant session as SessionTransport와 세션
  participant files as 작업 공간, 산출물 사본
  participant target as 대상 폴더

  user->>engine: startRun(workId, requestId)
  engine->>db: 실행 queued, 단계 pending
  Note over engine: 이 아래는 tick마다 DB를 읽고 이어 간다
  engine->>files: 입력과 양식 복사
  engine->>db: 실행 running

  rect rgba(128, 128, 128, 0.12)
    Note over engine,runner: script, check (collect, verify, render)
    engine->>db: 단계 running, 작업 기록
    engine->>runner: start(spec)
    engine->>runner: query(jobId)
    runner-->>engine: exited, 종료 코드 0
    engine->>files: 산출물이 있으면 사본 보관
    engine->>db: 결과, 산출물 기록, 단계 succeeded
  end

  rect rgba(128, 128, 128, 0.12)
    Note over engine,session: agent (draft)
    engine->>db: 단계 running, 메시지 queued
    engine->>db: 메시지 sent
    engine->>session: send(지시)
    session->>engine: ack(messageId)
    engine->>db: 메시지 acked
    session->>files: out/에 산출물 쓰기
    session->>engine: completeStep(runId, stepId)
    engine->>files: 사본 보관
    engine->>db: 산출물 기록, 메시지 done, 단계 succeeded
  end

  rect rgba(128, 128, 128, 0.12)
    Note over user,db: approval (confirm)
    engine->>db: 승인 pending, 실행 waiting_approval
    user->>engine: decide(approvalId, artifactHash)
    engine->>files: 사본의 해시 확인
    engine->>db: 승인 approved, 단계 succeeded, 실행 running
  end

  rect rgba(128, 128, 128, 0.12)
    Note over engine,target: action (publish)
    engine->>db: 단계 running
    engine->>db: 저장할 경로와 함께 effect planned
    engine->>target: 사본을 새 파일로 복사
    engine->>target: 저장한 파일의 해시 확인
    engine->>db: effect done
    engine->>db: 단계 succeeded
  end
  engine->>db: 실행 succeeded
```

`collect`와 `verify`, `render`는 순서대로 하나씩 진행한다. 실제 순서는 `collect → draft → verify → render → confirm → publish`다.

## 실시간 이벤트의 순서

```mermaid
sequenceDiagram
  participant web as 화면 (지금은 시험의 ws 클라이언트)
  participant ws as api/events.ts
  participant auth as Auth
  participant db as SQLite
  participant tx as writeTx

  web->>ws: GET /ws?after=N (upgrade)
  ws->>auth: check(쿠키)
  ws->>db: 마지막 seq
  alt 틀린 요청
    ws-->>web: HTTP 4xx, 연결을 닫음
  else 받아들임
    ws-->>web: 101
    opt 이어서 보낼 수 없음
      ws-->>web: reset
    end
  end
  tx->>db: 이벤트 커밋
  tx->>ws: ctx.onCommit = notify
  loop 더 없을 때까지 200건씩
    ws->>auth: check(쿠키)
    ws->>db: 보낸 seq 다음부터 읽기
    ws-->>web: event ...
  end
  Note over web,ws: 로그아웃하면 4401로 끊음
```

## Hub의 시작과 종료

```mermaid
sequenceDiagram
  actor user as 사용자
  participant main as main.ts
  participant hub as startHub
  participant db as SQLite
  participant server as HTTP 서버
  participant repeat as Loop
  participant engine as Engine

  user->>main: node main.ts 운영 폴더
  main->>hub: startHub
  hub->>hub: settings.yaml 읽기
  hub->>db: 열기, 마이그레이션
  loop 얻을 때까지 0.5초마다
    hub->>db: acquireLease
  end
  hub->>server: 127.0.0.1에 열기
  hub->>repeat: 시작
  hub-->>main: port
  main-->>user: Hub가 준비됐습니다
  par 5초마다
    repeat->>db: renewLease
  and 1초마다, 요청이 상태를 바꾼 직후
    repeat->>engine: tick
  and 뜰 때와 1시간마다
    repeat->>db: 끝난 로그인, 오래된 휴지통 정리
  end
  alt Ctrl+C
    user->>main: SIGINT
  else lease를 잃음
    repeat->>main: onLost
    Note over server: 받을 수 있는 요청에도 503
  end
  main->>hub: close (10초까지)
  hub->>repeat: stop
  hub->>server: 닫기
  hub->>engine: stop
  hub->>db: 하던 삭제와 커밋을 기다린 뒤 releaseLease, 닫기
  Note over main: Ctrl+C면 0, lease를 잃었으면 1로 끝난다
```

## 다시 시작한 뒤의 순서

Hub가 꺼지면 새 Hub가 lease를 얻고 `tick`을 부른다. 따로 복구하는 단계는 없고, 저장된 상태에 따라 아래 가운데 하나로 이어진다.

```mermaid
sequenceDiagram
  actor user as 사용자
  participant hub as 새 Hub
  participant db as SQLite
  participant runner as JobRunner
  participant session as 세션
  participant target as 대상 폴더

  hub->>db: acquireLease (번호가 오른다)
  Note over hub,db: 이전 Hub의 쓰기는 이제 LeaseLostError
  hub->>db: tick이 끝나지 않은 실행을 읽는다

  alt script, check가 running
    hub->>runner: query(jobId)
    alt running 또는 exited
      runner-->>hub: 상태나 결과
      Note over hub: 그대로 이어받는다
    else unknown이고 check이거나 idempotent
      hub->>runner: 같은 jobId로 start
    else unknown이고 되풀이할 수 없음
      hub->>db: 단계와 실행 needs_check
      user->>hub: resolveStep(succeeded 또는 failed)이나 resumeRun
      Note over hub,runner: succeeded면 query로 여전히 unknown인지 먼저 확인한다
    end
  else 메시지가 queued
    hub->>db: 메시지 sent
    hub->>session: send(지시)
  else 메시지가 sent
    Note over hub: 나갔는지 알 수 없어 다시 보내지 않는다
    alt 세션이 받았음
      session->>hub: ack, completeStep
    else 제한 시간이 지남
      hub->>db: 메시지 unconfirmed
      user->>hub: resend(messageId)
      hub->>session: 같은 id로 send
    end
  else 승인이 pending
    Note over hub: 판정을 기다린다
    user->>hub: decide(approvalId, artifactHash)
  else effect가 planned
    hub->>target: 정해 둔 경로를 확인
    alt 파일이 없음
      hub->>target: 같은 경로로 복사
      hub->>db: effect done
    else 해시가 같음
      hub->>db: effect done
    else 내용이 다르거나 읽을 수 없음
      hub->>db: effect, 단계, 실행 needs_check
    end
  else effect가 done
    hub->>db: 단계 succeeded
  end
```

세션과 사용자는 답을 받지 못한 `ack`, `completeStep`, `failStep`, `decide`를 그대로 다시 불러도 된다. 이미 반영됐으면 바뀌는 것이 없다.

## Runner의 시작과 종료

```mermaid
sequenceDiagram
  participant hub as RunnerClient
  participant runner as Runner (main.ts, server.ts)
  participant pipe as named pipe
  participant files as 데이터 폴더의 runner/
  participant jobs as Jobs

  runner->>pipe: 열기
  alt 이미 다른 Runner가 열었음
    Note over runner: 파일을 건드리지 않고 코드 1로 끝난다
  end
  runner->>files: 토큰 읽기, 없거나 형식이 틀리면 만들기
  runner->>jobs: recover()
  hub->>runner: 요청
  runner-->>hub: 503 (토큰이 틀리면 401)
  jobs-->>runner: 남은 작업을 모두 찾음
  Note over runner: 준비됐다는 한 줄을 출력한다. recover가 실패하면 이유를 남기고 코드 1로 끝난다
  hub->>runner: start, query, kill
  runner->>jobs: 같은 이름의 함수
  hub->>runner: POST /v1/shutdown (RunnerClient에는 아직 없음)
  alt 도는 작업이나 끝내 저장하지 못한 결과가 있음
    runner-->>hub: 409
  else 없음
    runner-->>hub: 200
    runner->>pipe: 닫기
    Note over runner: 코드 0으로 끝난다
  end
```

## 실제 프로세스로 하는 시험

`apps/hub/test/e2e-server.test.ts`와 `e2e-server-start.test.ts`는 실제 `main.ts`와 Runner를 띄우고 HTTP와 WebSocket으로만 다룬다. 아래 그림은 `agent` 단계까지 가는 `e2e-runner.test.ts`다. `hub-process.ts`는 이 시험만 쓰는 Hub 프로세스로, `startHub`에 가짜 세션을 넣고 lease를 1초로 줄인 것이다. Hub는 Runner 패키지를 import하지 않으므로 시험은 Runner의 `main.ts`를 경로로 띄운다.

```mermaid
flowchart LR
  e2e["e2e-runner.test.ts<br/>사용자의 몫"]
  hub1["hub-process.ts<br/>강제 종료되는 Hub"]
  hub2["hub-process.ts<br/>이어받는 Hub"]
  runner["apps/runner/src/main.ts"]
  script["스크립트 프로세스"]
  db[("hub.db")]
  gate[("시작한 pid 목록, 열림 파일")]

  e2e -- "IPC: 실행, 승인" --> hub1
  e2e -- "띄우기" --> hub2
  e2e -- "띄우기, 강제 종료" --> runner
  e2e -- "읽기" --> db
  hub1 & hub2 --> db
  hub1 & hub2 -- "named pipe" --> runner
  runner --> script
  script -- "시작할 때 한 줄, 열릴 때까지 기다림" --> gate
  e2e --> gate
```
