# 1-4 세션 연결 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 사용자가 PC에서 연 실제 Claude 세션이 Hub의 지시를 받아 `agent` 단계를 끝내고, 메시지를 받지 못하는 세션과 보고 없이 멈춘 세션을 Hub가 알아낸다.

**Architecture:** 세션마다 `apps/bridge`(플러그인으로 등록한 stdio MCP 서버)가 Hub의 `/session`에 WebSocket을 맺고, 도구 사용과 턴 종료는 hook이 `/hooks/:event`로 알린다. Hub의 `ChannelTransport`가 연결을 관리하며, 확인 메시지에 `ack`가 온 세션만 `connected`로 본다. 무엇을 보내고 받을지는 엔진이 DB의 `messages`로 정하므로 Hub가 꺼졌다 켜져도 이어진다.

**Tech Stack:** `@modelcontextprotocol/sdk` 1.32.3(MIT, 버전 고정), `ws` 8.23.4, Fastify 5.12.10, zod 4, Claude Code 2.1.358 이상, Windows PowerShell 5.1

**Spec:** [ARCHITECTURE.md](../../ARCHITECTURE.md) 4, 6, 7, 9, 11, 12, 14장. 실제로 확인한 동작은 [phase0-results.md](../phase0-results.md), 넘겨받은 일은 [phase1-roadmap.md](phase1-roadmap.md)

## Global Constraints

- [1-1](2026-12-25-phase1-1-engine.md)과 [1-3](2026-12-26-phase1-3-hub-server.md) 계획의 Global Constraints를 그대로 따른다. 상태는 `transition()`에서만 바꾸고 모든 쓰기는 `writeTx()`를 거친다.
- 자동 테스트는 Claude를 부르지 않는다. 엔진은 `FakeTransport`, 프로세스 시험은 가짜 Claude(MCP 클라이언트)를 쓴다. 실제 세션은 사용자가 연다. `claude -p`, 키 입력 흉내, `bypassPermissions`는 쓰지 않는다.
- bridge의 stdout은 MCP 전용이다. 로그는 파일에 쓴다. 협상한 개정판이 `2026-07-28`이면 채널이 등록되지 않으므로 연결하지 않고 이유를 남긴다.
- `meta` 키는 영문자, 숫자, 밑줄만 쓴다. `meta` 값은 글자다.
- 토큰 원문은 `.run/<workId>/`의 파일에만 둔다. DB에는 SHA-256만 저장하고 로그, 이벤트, 오류 응답에 남기지 않는다.
- 폴더 신뢰와 권한 확인 창은 사용자가 답한다. 우회하지 않는다.
- hook과 bridge가 보낸 글은 신뢰하지 않는 자료다. 도구 입력과 출력은 비밀값을 가리고 항목마다 64KB로 자른 뒤 저장한다.
- 엔진에 업무 유형별 분기를 넣지 않는다. 시각은 `ctx.clock`만 쓴다.
- `0001_init.sql`은 배포 전이라 직접 고친다. 시험은 포트 0과 임시 폴더를 쓰고, 자기가 띄운 프로세스만 PID로 끝낸다. `pnpm test:all`은 1분을 넘기지 않는다.
- 문서는 1-4 전체를 작업 1건으로 보고 문서마다 한 번만 보관한다. 설정마다 내용, 이유, 공식 문서 주소와 요약을 적는다(CLAUDE.md).

## 미리 확인한 것 (2026-12-26)

| 확인한 것 | 결과 | 설계에 준 영향 |
|---|---|---|
| [채널](https://code.claude.com/docs/en/channels-reference) | 0단계 때와 같다. 수신 확인이 없고, 등록되지 않은 채널의 메시지는 오류 없이 사라진다. 승인 요청의 미리보기는 3,500자까지다 | 확인 메시지와 `ack`로만 사용 가능 여부를 정한다 |
| [hook 입력](https://code.claude.com/docs/en/hooks) | `Stop`에 `background_tasks`와 `stop_hook_active`가 있고, `decision: "block"`과 `reason`을 돌려주면 턴을 이어 간다. `StopFailure`의 `error`에 `rate_limit`가 있다. 어느 턴 종료 이벤트에도 토큰 수는 없다 | 보고 없이 끝난 턴은 새 메시지 없이 `Stop` 응답으로 되묻는다. 토큰은 다른 방법으로 읽는다 |
| [토큰 사용량](https://code.claude.com/docs/en/monitoring-usage) | OpenTelemetry 이벤트 `claude_code.api_request`에 입력, 출력, 캐시 토큰과 `query_source`, `agent.name`이 있다. `http/json`으로 보낼 수 있고 지시문과 도구 내용은 기본으로 빠진다. 대화 기록 파일(JSONL)의 형식은 내부용이라 버전마다 바뀐다 | Hub가 이 이벤트를 직접 받는다. 기록 파일은 읽지 않는다. 수집 프로그램을 따로 설치하지 않는다 |
| [텔레메트리 변수](https://code.claude.com/docs/en/monitoring-usage) | `OTEL_*`은 Bash, hook, MCP 서버에 넘어가지 않는다. 저장소의 설정 파일에 적은 것은 무시한다 | 시작 스크립트가 프로세스의 환경 변수로 준다 |
| [로컬 마켓플레이스](https://code.claude.com/docs/en/plugins/loading) | 상대 경로로 적은 플러그인은 복사하지 않고 그 자리에서 읽는다. 고친 내용은 다음 세션부터 적용된다 | bridge를 저장소에서 바로 실행한다 |
| [MCP 설정의 `${VAR}`](https://code.claude.com/docs/en/mcp) | `command`, `args`, `env`에서 환경 변수로 바뀐다. 플러그인에도 되는지는 분명히 적혀 있지 않다. 이 PC에서 `claude mcp list`로 시험했지만 신뢰하지 않은 폴더라 서버를 띄우지 않았다 | 작업 1에서 실제로 확인한다 |
| 전역 hook 하나만 끄기 | 공식 문서에 방법이 없다. `--setting-sources`로 사용자 설정 전체를 빼는 방법이 있지만 대화형 세션과 로그인에 주는 영향은 적혀 있지 않다 | 작업 1에서 실제로 확인한다 |
| [프롬프트 캐시](https://code.claude.com/docs/en/prompt-caching) | 구독은 메인 1시간, 서브에이전트 5분 | 비교 측정은 두 조건을 같은 간격으로 한다 |

## 정한 것 (자체 결정)

| 정한 것 | 이유 | 틀렸을 때 |
|---|---|---|
| 업무 세션은 `--setting-sources project,local`로 연다. 사용자 설정의 `rtk` hook, 플러그인, 스킬이 빠진다 | `rtk`는 실행할 명령을 바꿔서 화면에 보인 명령, 승인한 명령, 실행된 명령이 달라진다. 출력도 줄여서 실패를 못 볼 수 있다. 매 세션에 들어가는 토큰도 준다 | 사용자가 `rtk`를 원하면 이 옵션만 뺀다. **사용자 확인 필요** |
| 세션의 구분은 `instanceId`(bridge 프로세스)와 `session_id`의 짝이다. 짝이 바뀌면 새로 열린 세션으로 본다 | `/clear`는 bridge를 그대로 두고 `session_id`만 바꾸고, `--resume`은 그 반대다 | 비교하는 함수 1곳 변경 |
| 지시를 받은(`acked`) 뒤 세션이 새로 열리면 "이어서 진행"을 자동으로 보낸다. 원래 지시 전체와 이 단계의 질문과 답을 다시 넣는다. `ack`가 없던 지시는 지금처럼 사용자가 재전송을 고른다 | 새 세션은 앞의 내용을 모를 수 있다. 받았는지 모르는 지시를 자동으로 다시 보내지 않는 9.3의 규칙은 지킨다 | 지시 1건만큼의 토큰이 더 든다 |
| 완료 보고: `waiting_limit`과 `needs_check`에서는 받는다. `waiting_input`에서는 거절하고 답을 기다리라고 알린다 | 보고가 왔다는 것은 세션이 일을 끝냈다는 뜻이고, 산출물은 Hub가 직접 확인한다. 질문의 답 없이 끝내면 질문한 의미가 없다 | 조건 1개 변경 |
| 보고 없이 턴이 끝나면 `Stop` 응답으로 한 번 되묻고, 또 끝나면 `needs_check`다. 30분 동안 hook이 없으면 채널로 한 번 묻는다 | `Stop`은 Hub가 꺼진 몇 초 사이에 사라질 수 있다. 그대로 두면 멈춘 단계가 진행 중으로 보인다 | 숫자 1개 변경 |
| 실행을 취소하면 세션에 멈추라고 보내고, 그 메시지에 `ack`가 올 때까지 bridge 도구 외의 도구를 막는다 | 하던 명령은 못 멈추지만(9.5) 다음 명령은 막는다. 이 상태는 `messages`에서 읽어 따로 저장하지 않는다 | 조건 1개 변경 |
| 같은 업무의 두 번째 세션은 거절한다. 먼저 연 세션이 이긴다 | 같은 업무의 세션이 두 개면 안 된다(9.1). 0단계처럼 나중 것이 이기면 두 bridge가 서로 밀어낸다 | 규칙 1개 변경 |
| `start-work.ps1`은 얇은 껍데기이고 실제 일은 `apps/bridge/src/start-work.ts`가 한다 | PowerShell 5.1은 인자 안의 큰따옴표를 깨뜨리고 자동 시험이 어렵다 | 작음 |
| 권한 승인(`tool`)과 질문(`decision`)도 이번에 API까지 만든다 | 없으면 세션이 터미널에서만 멈춰 있고 Hub는 그것을 모른다 | 화면은 1-5에서 만든다 |
| 모델은 설정 `sessions.model`(기본 `opus`) 하나로 정한다 | 업무 정의에 모델 항목이 없다. 필요해지면 정의에 더한다 | 항목 1개 추가 |

**이번에 하지 않는 것**

| 항목 | 넘기는 곳 | 이유 |
|---|---|---|
| `propose_definition` | 7단계 | 업무 설계와 함께 만든다 |
| `list_works`, `ask_work`, `answer_work`, `share_artifact`, `read_artifact`, `request_work`, `propose_joint_plan` | 6단계 | 업무 간 협업 |
| `review_merge`, 다른 프로젝트 경로 거부 | 2단계 | 프로젝트의 폴더를 아직 등록하지 않는다 |
| 대화, 승인, 사용량 화면 | 1-5 | 이번에는 API까지다 |
| Caddy의 고정 주소로 연결, 릴리스 폴더의 bridge | 1-6 | 지금은 `127.0.0.1:<hub.port>`에 바로 붙는다 |
| 로그인 때 자동 시작 | 3단계 | `-All`까지만 만든다 |

만들지 않은 도구는 도구 목록에 넣지 않는다.

## Review Focus

1. 세션을 연 직후 폴더 신뢰 창에서 멈춰 있을 때: "연결됨"으로 보이지 않고 기한 뒤 "채널 미등록"이 되며, 창에 답하면 저절로 사용 가능이 된다. (작업 5)
2. Hub를 다시 켜는 동안 세션이 `complete_step`을 부를 때: 60초 안에 다시 연결되면 한 번만 처리되고, 세션을 새로 연 것으로 보지 않는다. (작업 5, 6)
3. 단계가 돌고 있는데 사용자가 터미널에서 `/clear`를 쳤을 때: 진행 중으로 멈춰 있지 않고 "이어서 진행"이 간다. (작업 3, 7)
4. 도구 출력에 비밀번호나 수 MB의 로그가 들어 있을 때: 가려지고 잘려서 저장되며 hook이 실패하지 않는다. (작업 7)
5. 한글, 공백이 있는 폴더와 긴 지침으로 세션을 열 때: 인자가 깨지지 않고, 명령줄 한도(32,767자)를 넘으면 열지 않고 이유를 알린다. (작업 9)

## 파일 구조

```
packages/protocol/src/
  session.ts               bridge와 Hub가 주고받는 WebSocket 메시지, 도구의 입력, hook 입력의 zod 스키마
apps/bridge/
  src/main.ts              stdio MCP 서버
  src/hub-link.ts          Hub 연결, 재연결, 요청 붙잡아 두기
  src/session-hook.ts      SessionStart, SessionEnd를 알리는 command hook
  src/start-work.ts        환경 확인, 세션 설정 만들기, claude 실행
  src/launch.ts            claude에 줄 인자, settings.json, 환경 변수를 계산하는 순수 함수
  marketplace/             플러그인 hub-bridge@hub-local (marketplace.json, plugin.json, .mcp.json)
apps/hub/src/
  engine/messages.ts       messages의 종류, 조회, 보내기, ack 기한 (steps/agent.ts에서 옮김)
  engine/turns.ts          턴 종료, 한도, 취소 알림, 이어서 진행
  session/tokens.ts        업무 토큰 발급, 확인, 폐기와 .run 폴더
  session/channel.ts       ChannelTransport: 연결, 확인 메시지, 요청과 답
  session/hooks.ts         hook 이벤트 처리
  session/records.ts       도구와 서브에이전트 기록, 비밀값 가리기
  session/permissions.ts   도구 승인 요청
  session/usage.ts         토큰 사용량
  api/session.ts           /session 연결과 /hooks 경로
config/prompt.md           세션 공통 규칙 (9.1)
config/subagents/*.md      서브에이전트 6개 (4장)
scripts/start-work.ps1, scripts/channel-policy.ps1, scripts/measure-cli.ts
```

---

### Task 1: 실제 세션으로 미리 확인 (사용자와 함께)

문서로 알 수 없는 것을 먼저 확인한다. 하나라도 다르면 뒤 작업의 방법이 바뀐다.

**Files:** Create `apps/bridge/marketplace/**`, `scripts/channel-policy.ps1`, 버릴 시험 코드 `phase0/probe-1-4.mjs`(bridge, Hub, OpenTelemetry 수신을 한 파일에). Modify `phase0/README.md`

**Interfaces — Produces:** 마켓플레이스 `hub-local`, 플러그인 `hub-bridge`, 서버 `bridge`. 도구 이름은 `mcp__plugin_hub-bridge_bridge__*`다. `.mcp.json`은 `alwaysLoad: true`이고 `env`로 `HUB_URL`, `WORK_ID`, `WORK_TOKEN_FILE`, `HUB_SESSION_ID`를 `${이름}`으로 넘긴다.

- [ ] **1.** `channel-policy.ps1`을 만든다. `phase0/managed-settings.ps1`을 바탕으로 `allowedChannelPlugins`를 `hub-local/hub-bridge`로 쓰고 `disableWslSessions=false`를 함께 넣는다. 0단계가 만든 파일(내용이 정확히 같을 때)만 바꾸고, 모르는 내용이면 멈춘다. `-Remove`로 되돌린다. UTF-8 BOM으로 저장한다.
- [ ] **2.** 시험 코드를 만들고 `claude plugin validate`가 통과하는지 본다.
- [ ] **3. 사용자에게 요청한다.** 관리자 PowerShell에서 스크립트를 한 번 실행하고, 시험 세션을 한 번 연다. 필요한 명령을 하나씩 준다.
- [ ] **4. 확인하고 `doc/phase0-results.md`에 "1-4에서 더 확인한 것"으로 적는다.**

| 확인할 것 | 안 되면 |
|---|---|
| 플러그인의 `env`에서 `${WORK_ID}`가 바뀐다 | bridge가 `CLAUDE_PROJECT_DIR`로 업무를 찾아 `.run/<workId>/session.json`을 읽는다 |
| `--setting-sources project,local`로 열어도 로그인이 유지되고, `rtk`가 돌지 않고, 채널이 등록된다 | 옵션을 빼고 `rtk`가 남는다는 것을 사용자에게 알린 뒤 정한다 |
| `disableClaudeAiConnectors`와 위 옵션으로 첫 요청의 토큰이 0단계(약 2만 8천)보다 준다 | 수치를 그대로 적는다 |
| `claude_code.api_request`가 `http/json`으로 오고 메인과 서브에이전트가 구분된다 | 사용량은 "알 수 없음"으로 두고 사용자에게 알린다 |
| `--resume`으로 연 세션에도 위가 그대로 적용된다 | 다른 점을 적는다 |
| `C:/work/hub-workspaces`를 신뢰하면 그 아래 업무 폴더는 다시 묻지 않는다 | 업무마다 처음 한 번 확인한다고 매뉴얼에 적는다 |
| 터미널 창을 닫을 때 `SessionEnd`가 온다 | 연결이 끊긴 것으로만 판단한다 |

- [ ] **5.** 사용자 설정에 남은 `phase0-local` 마켓플레이스와 `C:\work\hub-phase0`의 플러그인을 지우는 명령을 사용자에게 준다. 시험 코드를 지우고 커밋한다: `test(bridge): confirm how a work session starts`

채널이 등록되지 않거나 로그인이 풀리면 멈추고 사용자에게 알린다.

### Task 2: 스키마, 메시지 종류, 규격

**Files:** Create `packages/protocol/src/session.ts`, `apps/hub/src/engine/messages.ts`. Modify `0001_init.sql`, `apps/hub/src/{config.ts,engine/steps/agent.ts,works/works.ts}`, `config/settings.yaml`, `packages/protocol/src/ports.ts`. Test `packages/protocol/test/session.test.ts`, `apps/hub/test/{engine-agent,config,db}.test.ts`

**Interfaces — Produces:**

```ts
type MessageKind = 'instruction' | 'continue' | 'cancel' | 'note' | 'answer' | 'nudge' | 'probe' | 'reply'
interface OutboundMessage { messageId: string; kind: MessageKind; runId?: string; stepId?: string; body: string }
interface SessionTransport {
  send(workId: string, msg: OutboundMessage): Promise<void>            // 5초 안에 반드시 끝난다
  answerPermission(workId: string, requestId: string, behavior: 'allow' | 'deny'): Promise<void>
  status(workId: string): 'offline' | 'connected'                      // 확인 메시지에 ack가 온 세션만 connected
  sessionKey(workId: string): string | undefined                       // `${instanceId}:${sessionId}`
}
currentInstruction(ctx: Ctx, stepId: string): MessageRow | undefined   // 이 단계의 마지막 instruction 또는 continue
queueMessage(ctx: Ctx, m: { workId; runId?; stepId?; kind; body; requestId? }): string   // writeTx 안에서만
deliverQueued(deps: Deps): Promise<void>                               // instruction, continue 외의 것을 보내고 ack 기한을 본다
```

WebSocket 메시지. 모르는 키는 버리고 `protocol: 1`로 시작한다.

| 방향 | `type` | 내용 |
|---|---|---|
| bridge → Hub | `hello` | `protocol`, `instanceId`, `sessionId`, `pid`, `negotiated` |
| bridge → Hub | `call` | `id`, `tool`, `args`. 다시 연결하면 같은 `id`로 다시 보낸다 |
| bridge → Hub | `permission_request` | `id`, `requestId`, `toolName`, `description`, `inputPreview` |
| Hub → bridge | `result` | `id`, `ok`, `text` |
| Hub → bridge | `message` | `content`, `meta`(`message_id`, `kind`, 있으면 `run_id`, `step_id`) |
| Hub → bridge | `verdict` | `requestId`, `behavior` |

도구는 `ack`, `reply`, `request_decision`, `complete_step`, `fail_step`이고 입력은 9.2의 표와 같다.

`0001_init.sql`에 더하는 것:

- `messages`: `kind TEXT NOT NULL`, `session_key TEXT`(ack한 세션), `nudged_at INTEGER`, `request_id TEXT UNIQUE`, `created_at INTEGER NOT NULL`
- `sessions`: `instance_id TEXT`, `ready_at INTEGER`, `usage_seq INTEGER`
- `subagent_runs`(11장의 열), `tool_calls (id, work_id, run_id, step_id, agent_id, name, input, output, status, started_at, ended_at)`
- `usage (id, work_id, run_id, step_id, source, agent_name, model, input, output, cache_read, cache_creation, request_id UNIQUE, at)`

설정: `limits.maxOpenSessions` 6, `limits.maxSubagentsPerWork` 2, `sessions.model` `opus`.

- [ ] **1. 실패하는 시험을 쓴다.** 지시의 id는 단계 id와 다르고 `kind`는 `instruction`이다. 기존 엔진 시험은 `currentInstruction`으로 메시지를 찾아 그대로 통과한다. 영구 삭제하면 `messages.body`, `tool_calls`, `subagent_runs`의 내용은 지워지고 `usage`는 남는다. 새 설정 키의 기본값이 맞고 0은 거절한다. 스키마는 모르는 키를 버리고 틀린 `type`을 거절한다.
- [ ] **2.** `pnpm vitest run packages/protocol/test/session.test.ts apps/hub/test/engine-agent.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** 메시지를 찾고 보내는 코드를 `steps/agent.ts`에서 `messages.ts`로 옮긴다. `FakeTransport`에 `sessionKey`와 `answerPermission`을 더한다.
- [ ] **4.** `pnpm test:all`이 통과한다. 강제 종료 시험의 쓰기 횟수가 바뀌면 이유를 보고서에 적는다.
- [ ] **5.** 커밋한다: `feat(hub): give session messages their own id and kind`

### Task 3: 이어서 진행, 취소, 늦은 보고, 턴 종료

**Files:** Create `apps/hub/src/engine/turns.ts`. Modify `apps/hub/src/engine/{engine.ts,transition.ts,messages.ts,steps/agent.ts}`, `apps/hub/src/api/runs.ts`. Test `apps/hub/test/engine-turns.test.ts`

**Interfaces — Consumes:** Task 2의 `queueMessage`, `currentInstruction`, `sessionKey`. **Produces:**

```ts
Engine.turnEnded(workId: string): { ask?: string }                    // ask가 있으면 Stop hook이 턴을 이어 가게 한다
Engine.turnFailed(workId: string, error: string): void                // rate_limit이면 waiting_limit, 나머지는 needs_check
Engine.askDecision(workId: string, a: { callId; runId; stepId; question: string; options: string[] }): ToolResult
Engine.answerDecision(approvalId: string, answer: string, by: { user: string }): DecideResult
Engine.toolsBlocked(workId: string): string | undefined               // 막는 이유
```

`request_decision`의 입력에는 설계의 `question`, `options` 외에 `run_id`, `step_id`를 더한다. 어느 단계의 질문인지 추측하지 않기 위해서다(ARCHITECTURE.md 9.2도 고친다).

- [ ] **1. 실패하는 시험을 쓴다.**
  - 이어서 진행: `acked`인 지시가 있고 `sessionKey`가 바뀌면 이전 지시는 `cancelled`, 새 `continue`가 한 번만 나간다. 본문에 원래 지시 전체, "이미 일부를 했을 수 있으니 실행 폴더를 먼저 확인한다", 이 단계의 질문과 답이 있다. 같은 `sessionKey`로 다시 연결되면 보내지 않는다. `sent`나 `unconfirmed`면 보내지 않고 재전송을 기다린다.
  - `needs_check`나 `waiting_limit`에서 `resumeRun`을 부르면 `continue`가 나간다. 지시가 이미 `done`이어도 멈추지 않는다. 그 밖의 상태는 지금처럼 거절한다.
  - 취소: 세션이 받은 지시가 있던 실행을 취소하면 `cancel`이 나가고, `ack` 전까지 `toolsBlocked`가 이유를 준다. 보내지 않은 지시만 있었으면 `cancel`을 만들지 않는다. 취소한 뒤 Hub가 꺼져도 다시 뜨면 `cancel`이 나간다.
  - 늦은 보고: `waiting_limit`, `needs_check`에서 온 완료 보고는 단계를 `succeeded`로 만든다. 산출물이 없으면 거절하고 상태는 그대로다. `waiting_input`에서는 거절한다. 사용자가 먼저 확정했으면 거절한다.
  - 턴 종료: `acked`인 지시가 있고 보고가 없으면 첫 `turnEnded`는 `ask`를, 두 번째는 `needs_check`를 만든다. 지시가 `sent`이거나 실행이 `waiting_input`이면 아무것도 하지 않는다. `ask` 뒤에 완료 보고가 오면 정상으로 끝난다.
  - 30분 동안 `sessions.last_seen_at`이 그대로면 `nudge`가 한 번만 나간다.
  - 질문: 실행은 `waiting_input`이 되고 같은 `callId`로 두 번 오면 질문은 하나다. 답하면 `answer`가 나가고 실행은 `running`이다. 답하기 전에 두 번째 질문은 거절한다. 답을 두 번 하면 한 번만 적용된다.
- [ ] **2.** `pnpm vitest run apps/hub/test/engine-turns.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** 전이표에서 `waiting_limit`과 `needs_check`에 온 보고는 먼저 `running`으로 되돌린 뒤 처리한다. `cancel`은 `transition`이 실행의 열린 메시지를 취소한 다음 같은 트랜잭션에서 넣는다.
- [ ] **4.** `pnpm test:all`이 통과한다. 강제 종료 시험에 "지시를 받은 뒤 세션이 새로 열림"을 더한다.
- [ ] **5.** `doc/process-spec.md`의 상태 전이를 고치고 커밋한다: `feat(hub): carry an agent step across a reopened session`

### Task 4: 업무 토큰과 요청 검사

**Files:** Create `apps/hub/src/session/tokens.ts`. Modify `apps/hub/src/{api/boundary.ts,api/server.ts,api/events.ts,works/works.ts,config.ts,hub.ts}`. Test `apps/hub/test/{tokens,api-boundary}.test.ts`

**Interfaces — Produces:**

```ts
class WorkTokens {
  ensure(workId: string): void                                         // 파일이 없거나 해시가 다르면 새로 발급하고 옛것을 폐기
  check(token: string, kind: 'bridge' | 'hook'): string | undefined    // 업무 id
}
// <root>/.run/<workId>/bridge.token, hook.token
type Verdict = { ok: true; session?: Session; work?: string } | { ok: false; status: 401 | 403 | 404; error: string }
```

- [ ] **1. 실패하는 시험을 쓴다.** `agent` 단계가 있는 업무를 활성화하거나 고치거나 복원하면 토큰 파일이 생기고 DB에는 해시만 있다. Hub가 다시 떠도 같은 토큰이 통한다. 휴지통으로 옮기면 바로 401이고 파일이 지워진다. `/session`은 bridge 토큰만, `/hooks/*`는 hook 토큰만 받는다. 토큰이 없거나 틀리면 401, `Origin`, `X-Forwarded-*`, `Forwarded`, `Sec-Fetch-Site`가 있거나 `Host`가 다르면 403이다. 로그인 쿠키로는 열리지 않는다. 토큰 글자가 로그와 이벤트에 없다. `/ws`는 지금처럼 동작한다.
- [ ] **2.** `pnpm vitest run apps/hub/test/tokens.test.ts apps/hub/test/api-boundary.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** 비교는 `timingSafeEqual`을 쓴다. `upgrade`는 한곳에서 받아 경로로 `/ws`와 `/session`을 나눈다. 토큰 파일은 임시 파일을 쓴 뒤 이름을 바꿔 저장한다.
- [ ] **4.** `pnpm test:all`이 통과한다.
- [ ] **5.** 커밋한다: `feat(hub): let only a work's own session reach its endpoints`

### Task 5: ChannelTransport와 채널 확인

**Files:** Create `apps/hub/src/session/channel.ts`, `apps/hub/src/api/session.ts`. Modify `apps/hub/src/{hub.ts,engine/engine.ts}`. Test `apps/hub/test/channel.test.ts`

**Interfaces — Consumes:** Task 2의 규격과 `SessionTransport`, Task 3의 `Engine` 함수, Task 4의 `check`. **Produces:**

```ts
class ChannelTransport implements SessionTransport {
  attach(workId: string, socket: WebSocket): void
  sessionStarted(workId: string, sessionId: string, source: string): void
  sessionEnded(workId: string, sessionId: string): void
  detail(workId: string): 'offline' | 'checking' | 'no_channel' | 'connected'
  openCount(): number
}
```

- [ ] **1. 실패하는 시험을 쓴다.** 실제 `ws` 연결을 쓴다.
  - 연결 직후에는 `checking`이고 확인 메시지 1건이 나간다. `ack`가 오면 `connected`가 되고 기다리던 지시가 나간다. 기한 안에 없으면 `no_channel`과 이벤트 `sessions.channel_missing`이 남고, 그 뒤에라도 `ack`가 오면 `connected`가 된다.
  - 같은 `instanceId`로 다시 연결하면 확인을 되풀이하지 않는다. Hub를 다시 켠 경우도 같다.
  - 먼저 연 세션이 살아 있으면 다른 `instanceId`는 닫기 코드 4409로 거절한다. 10초마다 보내는 ping에 두 번 답이 없으면 끊고 새 연결을 받는다.
  - `send`는 상대가 읽지 않아도 5초 안에 끝난다. 연결이 없으면 거부한다.
  - 같은 `call` id가 두 번 와도 처리는 한 번이고 답은 두 번 다 간다. 읽을 수 없는 메시지는 그 연결만 닫는다. 메시지는 1MB까지다.
  - `sessionStarted`가 다른 `sessionId`로 오면 `sessionKey`가 바뀐다. 이전 `sessionId`의 늦은 `sessionEnded`는 무시한다.
  - 새 `instanceId`의 세션이 `connected`가 되면 `works.restart_required`가 0이 된다. 같은 세션이 다시 연결된 것이면 그대로다.
  - Hub를 닫으면 연결을 1001로 닫고 `close()`의 10초 안에 끝난다.
- [ ] **2.** `pnpm vitest run apps/hub/test/channel.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** 연결은 메모리에, `session_id`, `instance_id`, `ready_at`은 `sessions`에 둔다. 상태가 바뀌거나 보고를 받으면 `sessionChanged`와 `kick`을 부른다. `startHub`의 기본 transport를 `OFFLINE`에서 이것으로 바꾼다.
- [ ] **4.** `pnpm test:all`이 통과한다.
- [ ] **5.** 커밋한다: `feat(hub): talk to work sessions and prove each one is listening`

### Task 6: bridge

**Files:** Create `apps/bridge/{package.json,tsconfig.json}`, `apps/bridge/src/{main,hub-link}.ts`, `config/prompt.md`. Test `apps/bridge/test/{bridge,hub-link}.test.ts`, `apps/bridge/test/fake-claude.ts`

**Interfaces — Consumes:** Task 2의 규격, Task 1의 환경 변수. **Produces:** `node apps/bridge/src/main.ts`. 가짜 Claude `startFakeClaude(env): { messages, call(tool, args), requestPermission(params), verdicts, close() }`는 작업 7, 10도 쓴다.

- [ ] **1. 실패하는 시험을 쓴다.** `phase0/test/bridge.test.mjs`의 항목을 옮기고 아래를 더한다.
  - 도구는 5개뿐이고 입력이 틀리면 고칠 점을 알려 준다. 채널 메시지의 `meta`에 `message_id`, `kind`, `run_id`, `step_id`가 있다.
  - Hub가 꺼진 동안 부른 도구는 다시 연결되면 같은 `id`로 가고 결과가 돌아온다. 60초가 지나면 처리 여부를 알 수 없다고 알린다.
  - 4409로 거절되면 다시 연결을 시도하되(250ms에서 3초까지 늘림) 부른 도구에는 "다른 세션이 이 업무를 맡고 있다"고 바로 답한다.
  - stdout에는 MCP 메시지만 나온다. 토큰 파일이 없으면 이유를 로그에 남기고 계속 시도한다. stdin이 닫히면 바로 끝난다.
- [ ] **2.** `pnpm vitest run apps/bridge/test`가 실패하는지 본다.
- [ ] **3. 구현한다.** `phase0/bridge.mjs`의 구조를 따른다. MCP 초기화가 끝난 뒤에 Hub에 연결한다. `prompt.md`는 9.1의 공통 규칙 6개와 메시지 종류별로 할 일(`probe`는 `ack`만, `cancel`은 `ack`하고 하던 일을 멈춤, `continue`는 실행 폴더를 먼저 확인)만 적는다.
- [ ] **4.** `pnpm test:all`이 통과한다.
- [ ] **5.** 커밋한다: `feat(bridge): connect a claude session to the hub`

### Task 7: hook, 도구 기록, 도구 승인

**Files:** Create `apps/hub/src/session/{hooks,records,permissions}.ts`, `apps/bridge/src/session-hook.ts`. Modify `apps/hub/src/{api/session.ts,api/runs.ts,loop.ts,hub.ts}`, `packages/protocol/src/api.ts`. Test `apps/hub/test/{hooks,records,permissions}.test.ts`

**Interfaces — Consumes:** Task 3의 `turnEnded`, `turnFailed`, `toolsBlocked`, Task 5의 `sessionStarted`, `sessionEnded`, `answerPermission`. **Produces:** `POST /hooks/:event`. `POST /api/approvals/:id/decision`의 본문은 승인의 `kind`에 따라 `{verdict, reason?, artifactHash}`, `{answer}`(`decision`), `{behavior: 'allow' | 'deny'}`(`tool`)이다. `redact(text: string): string`

- [ ] **1. 실패하는 시험을 쓴다.** 0단계에서 기록한 실제 입력 모양을 쓴다.
  - `PreToolUse`: `toolsBlocked`면 200과 `permissionDecision: "deny"`와 이유를 준다. bridge 도구는 막지 않는다. 서브에이전트의 호출도 막는다. 막지 않을 때는 빈 응답이다.
  - `Stop`: `background_tasks`에 `subagent`나 `shell`이 있으면 턴이 끝난 것으로 보지 않는다. `agent_id`가 있는 이벤트도 마찬가지다. `ask`가 있으면 `{"decision":"block","reason":...}`을 준다. `StopFailure`는 `error`를 그대로 넘긴다.
  - `session_id`가 저장된 것과 다른 메인의 `PreToolUse`나 `Stop`이 오면 세션이 바뀐 것으로 본다. Hub가 꺼진 사이 `SessionStart`를 놓친 경우다.
  - 기록: `PostToolUse`는 `tool_calls`에 결과와 시간을 남긴다. `SubagentStart`가 없던 `SubagentStop`은 무시한다. 5MB 출력도 200이고 저장은 64KB까지다. `password=`, `Authorization: Bearer`, `ghp_`, `sk-`, PEM 개인 키는 입력과 출력에서 가린다. 30일이 지난 기록은 정리 작업이 지운다.
  - 승인: 채널 요청마다 `tool` 승인 1건이 생긴다. 앞뒤 10초 안에 도구 이름이 같은 `PermissionRequest`가 정확히 하나면 서브에이전트 이름을 붙이고, 아니면 "출처 불명"이다. 미리보기가 잘렸으면 표시한다. 허용과 거절은 저장한 뒤 한 번만 보낸다. 같은 호출의 `PostToolUse`나 `PostToolUseFailure`, 턴 종료, 세션 종료가 오면 "PC에서 처리됨"으로 닫고, 닫힌 요청의 판정은 거절한다. 산출물 승인에 `behavior`를 보내면 400이다.
  - 처리하지 못하는 이벤트나 틀린 모양은 도구를 막지 않는 답(2xx가 아님)이다. `session-hook.ts`는 Hub가 없어도 5초 안에 0으로 끝난다.
- [ ] **2.** `pnpm vitest run apps/hub/test/hooks.test.ts apps/hub/test/records.test.ts apps/hub/test/permissions.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** `/hooks`의 본문은 8MB까지 받는다. `events`에는 id만 넣고 내용은 `tool_calls`에 둔다. 이벤트는 지울 수 없기 때문이다.
- [ ] **4.** `pnpm test:all`이 통과한다.
- [ ] **5.** 커밋한다: `feat(hub): follow what a session does through its hooks`

### Task 8: 사용량과 업무에 지시 보내기

**Files:** Create `apps/hub/src/session/usage.ts`. Modify `apps/hub/src/{api/session.ts,api/runs.ts,api/works.ts,engine/engine.ts}`, `packages/protocol/src/api.ts`. Test `apps/hub/test/{usage,api-messages}.test.ts`

**Interfaces — Produces:**

```ts
// POST /hooks/usage : OTLP http/json 로그. claude_code.api_request만 읽는다
type Tokens = { input: number; output: number; cacheRead: number; cacheCreation: number }
runDetail.usage: null | { main: Tokens; subagents: Tokens; other: Tokens; partial: boolean }
// POST /api/works/:id/messages  { text }  + Idempotency-Key 필수
//   → 202 { messageId } (진행 중인 실행에 메모) 또는 201 { runId } (새 실행)
work.session: null | { state: 'offline' | 'checking' | 'no_channel' | 'connected' }
runDetail.messages[].kind, .body   // 화면이 대화를 보여 줄 때 쓴다
```

- [ ] **1. 실패하는 시험을 쓴다.**
  - `query_source`가 `main`, `subagent`, 그 밖인 요청이 각각 `main`, `subagents`, `other`로 더해진다. 같은 `request_id`가 두 번 와도 한 번만 센다. 요청 시각에 진행 중이거나 60초 안에 끝난 `agent` 단계에 붙이고, 없으면 실행 없이 업무에만 남긴다.
  - 기록이 하나도 없으면 `usage`는 `null`이다. 0이 아니다. `event.sequence`가 건너뛰면 그 실행은 `partial: true`다. 새 `instanceId`로 연결되면 번호를 다시 센다.
  - `user.email`, `user.id`, `organization.id`는 어디에도 저장되지 않는다.
  - 지시: 진행 중인 실행이 있으면 `note`가 나가고 새 실행은 없다. 없으면 `request`를 넣은 실행이 하나 생긴다. 같은 키로 다시 보내면 같은 답이다. `agent` 단계가 없는 업무와 활성이 아닌 업무는 409다.
  - `reply`는 `messages`에 `reply`로 한 번만 남는다. 승인 대기 중에 온 `note`나 `reply`의 "승인해"는 승인 상태를 바꾸지 않는다.
- [ ] **2.** `pnpm vitest run apps/hub/test/usage.test.ts apps/hub/test/api-messages.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** 지시의 길이 한도는 실행의 `request`와 같은 `MAX_REQUEST`다. 요청이 온 순서가 아니라 `event.timestamp`로 단계를 찾는다.
- [ ] **4.** `pnpm test:all`이 통과한다.
- [ ] **5.** 커밋한다: `feat(hub): record token use and pass messages to a work session`

### Task 9: 세션 시작 스크립트

**Files:** Create `apps/bridge/src/{launch,start-work}.ts`, `scripts/start-work.ps1`, `config/subagents/{work-researcher,work-writer,work-analyst,work-implementer,work-tester,work-reviewer}.md`. Modify `apps/hub/src/api/session.ts`. Test `apps/bridge/test/{launch,start-work}.test.ts`, `apps/hub/test/channel.test.ts`

**Interfaces — Produces:**

```ts
// GET /hooks/launch (hook 토큰) → { workspace, sessionId: string | null, model, maxSubagents, state }
//   이미 열려 있거나 maxOpenSessions를 넘으면 409와 이유
buildLaunch(input: LaunchInput): { args: string[]; settings: object; env: Record<string, string> }
```

사용법: `scripts/start-work.ps1 <workId> -Root <운영 폴더> [-New]`, `scripts/start-work.ps1 -All -Root <운영 폴더>`

- [ ] **1. 실패하는 시험을 쓴다.** 실제 `claude` 대신 받은 인자와 환경 변수를 파일에 적는 프로그램을 띄운다.
  - 인자: `--name`, `--session-id` 또는 `--resume`, `--model`, `--permission-mode auto`, `--append-system-prompt-file`, `--settings`, `--agents`, `--setting-sources project,local`, `--channels plugin:hub-bridge@hub-local`. 한글, 공백, 큰따옴표, 역슬래시가 그대로 도착한다. 전체 길이가 32,767자를 넘으면 열지 않는다.
  - `settings.json`: 9.1의 표와 같다. 허용은 `mcp__plugin_hub-bridge_bridge__*`이고, 거부에는 운영 폴더 전체, 작업 폴더의 `.claude/`, `~/.claude/`의 `agents`, `settings*.json`, `plugins`, `.env`와 비밀키, `git push`, `AskUserQuestion`이 있다. Windows 경로는 `//c/hub/**` 모양이다. hook의 제한 시간은 5초이고 토큰은 파일에 없다.
  - 환경 변수: `HUB_*`와 `WORK_*`, 텔레메트리(`CLAUDE_CODE_ENABLE_TELEMETRY=1`, 로그만 `http/json`으로 `/hooks/usage`에). `ANTHROPIC_API_KEY`나 0단계 스크립트가 막던 변수 5개가 있으면 이유를 알리고 멈춘다.
  - 저장된 `session_id`가 있으면 `--resume`, 없거나 `-New`면 새 UUID다. Hub가 꺼져 있거나 409면 이유를 그대로 보여 주고 1로 끝난다.
  - `-All`은 `agent` 단계가 있는 활성 업무마다 창을 하나씩 열고, 이미 열린 업무는 건너뛰고, 하나가 실패해도 나머지를 연다.
  - 플러그인이 작업 폴더에 설치돼 있지 않으면 `--scope local`로 설치한다.
- [ ] **2.** `pnpm vitest run apps/bridge/test/launch.test.ts apps/bridge/test/start-work.test.ts`가 실패하는지 본다.
- [ ] **3. 구현한다.** `claude.exe`를 찾는 방법은 `phase0/start-session.ps1`을 따른다. `.cmd`를 거치지 않는다. 자식의 입출력은 `inherit`이고 부모는 Ctrl+C를 무시한다. 서브에이전트의 도구와 모델은 4장의 표와 같다.
- [ ] **4.** `pnpm test:all`이 통과한다.
- [ ] **5.** 커밋한다: `feat(bridge): open a work session with one command`

### Task 10: 전체 시험, 실제 세션, 토큰 비교, 문서

**Files:** Create `apps/hub/test/e2e-session.test.ts`, `scripts/measure-cli.ts`, `doc/token-comparison.md`. Modify `doc/*.md` 5개, `ARCHITECTURE.md`, `CLAUDE.md`, `README.md`, `doc/plans/phase1-roadmap.md`

- [ ] **1. 자동 시험.** 실제 Hub, Runner, bridge 프로세스와 가짜 Claude로 `script → agent → check → approval → file.publish`를 끝낸다. 지시를 받은 뒤 Hub를 강제 종료하고 다시 켜도 같은 세션이 완료 보고를 하고 파일은 한 번만 저장된다. 지시를 받은 뒤 bridge를 끄고 새로 열면 "이어서 진행"으로 끝난다.
- [ ] **2. 문서.** 다섯 문서를 지금 코드에 맞춘다. 매뉴얼에 세션 열기, 확인 창에 답하기, "채널 미등록"일 때 할 일, 되돌리는 방법을 넣는다. ARCHITECTURE.md는 도구 이름, `request_decision`의 입력, 새 테이블, `/hooks/usage`와 `/hooks/launch`, 세션 시작 명령을 고치고, 확인한 `[검증]`에 결과를 적는다. 로드맵의 1-4를 완료로 바꾸고 넘기는 일을 적는다.
- [ ] **3. 사용자와 실제 세션.** 필요한 명령을 하나씩 준다.

| 확인 | 기준 |
|---|---|
| 문서 업무 1건 | 실제 세션이 `agent` 단계를 끝내고 파일이 저장된다 |
| 관리자 설정 없이 연 세션 | "채널 미등록"으로 나온다. 플러그인 이름을 일부러 다르게 적어 재현한다 |
| 단계 도중 창 닫고 다시 열기, `/clear` | 이어서 끝낸다 |
| 실행 취소 | 세션이 다음 명령부터 멈춘다 |
| `ask` 규칙의 명령 | API로 허용한 것과 터미널에서 답한 것이 모두 닫힌다 |

- [ ] **4. 토큰 비교.** 같은 자료와 같은 지시로 아래를 2번씩, 매번 새 세션으로 연다. `measure-cli.ts`는 일반 CLI가 보내는 사용량을 받아 더하는 작은 수신기다.

| 조건 | 여는 방법 |
|---|---|
| A. 평소의 CLI | 사용자가 평소 쓰는 설정으로 `claude`를 열고 지시문을 붙여 넣는다 |
| B. 업무 세션 | `start-work.ps1`과 Hub의 지시 |

일은 두 가지다: 짧은 문서 1건, 자료 여러 개를 읽는 조사 1건. 메인과 서브에이전트별로 입력, 캐시 쓰기, 캐시 읽기, 출력을 `doc/token-comparison.md`에 적고, 예상(약 10%, 45%, 70% 증가)과 비교한다. 시행이 2번뿐이라 차이가 흩어짐보다 작으면 "구분할 수 없음"이라고 적는다. 구독 한도를 쓰는 시험이므로 시작하기 전에 사용자에게 알린다.

- [ ] **5.** `pnpm test:all`이 통과하면 커밋한다: `docs: describe work sessions and what they cost`

## 끝났다고 보는 기준

- `pnpm test:all`이 통과하고 1분을 넘기지 않는다. 자동 테스트는 구독 한도를 쓰지 않는다.
- 실제 Claude 세션이 `agent` 단계를 끝낸다.
- 채널이 등록되지 않은 세션이 "연결됨"으로 보이지 않는다.
- 일반 CLI와 토큰을 비교한 결과가 `doc/token-comparison.md`에 있다.
- 로드맵이 1-4로 넘긴 일이 모두 작업에 들어 있다.

## 사용자가 할 일

1. 시작 전: `rtk`를 업무 세션에서 뺄지 정한다. 이 계획은 빼는 것으로 썼다.
2. 작업 1: 관리자 PowerShell에서 스크립트 1번, 시험 세션 1번.
3. 작업 10: 실제 세션 확인과 토큰 비교.
