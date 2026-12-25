# 0단계 결과: 통신 검증

- 최종 수정일: 2026-12-25
- 변경 요약: 17번(경고 없는 연결) 통과를 반영. 채널이 등록되지 않아도 연결된 것으로 보이는 문제 추가. 로그인 때 자동 시작을 설계에 넣기로 결정. 16번(장시간 유휴)은 진행 중
- 사용자 확인: **대기 중**. 확인을 받은 뒤 1단계로 넘어간다

## 결론

**필수 4개 항목이 모두 실제 Claude 세션에서 통과했다.** Channels 방식으로 1단계를 진행할 수 있으며 WSL2나 `HeadlessTransport`는 필요하지 않다.

## 시험 환경

| 항목 | 값 |
|---|---|
| Windows | 11 Pro 10.0.26100, 네이티브 (WSL 아님) |
| Claude Code | 2.1.358, Max 요금제 구독 로그인 |
| Node.js | v24.15.0 |
| MCP SDK | `@modelcontextprotocol/sdk` 1.32.3 |
| 시험 코드 | [phase0/](../phase0/README.md) (버릴 코드) |

기록 원본은 `phase0/.run/log/`에 있고 저장소에는 올리지 않는다.

## 항목별 결과

| # | 항목 | 결과 | 관찰 |
|---|---|---|---|
| 1 | `--mcp-config` 서버를 `server:bridge` 채널로 등록 **(필수)** | 통과 | 공식 문서에는 없는 조합이지만 동작한다 |
| 2 | 메시지 수신과 도구 호출 **(필수)** | 통과 | `ack`까지 1.1~3.6초. `reply`, `complete_step`도 동작 |
| 3 | 협상된 MCP 개정판 | 통과 | `2025-11-25` |
| 4 | 원격 승인과 거절 **(필수)** | 통과 | 거절하면 세션에 `Denied via channel bridge`로 전달되고 명령은 실행되지 않는다. 확인 창이 저절로 닫히는지는 화면으로 보지 않았고, 원격 답 뒤에 세션이 스스로 진행한 기록으로 판단했다 |
| 5 | 서브에이전트의 승인 요청 **(필수)** | 통과 | 승인과 거절 모두 적용 |
| 6 | bridge 재연결 | 통과 | 연결만 22초 끊은 경우와 Hub를 약 10초 껐다 켠 경우 모두 세션과 bridge 프로세스가 유지됐다. 끊긴 동안 부른 `reply`는 재연결 뒤 한 번만 기록됐다 |
| 7 | 터미널에서 먼저 답하기 | 통과 | 늦은 원격 승인은 무시되고 두 번 실행되지 않는다. **Hub에 취소 알림은 오지 않는다** |
| 8 | `auto` 모드의 `ask` 규칙 | 통과 | 메인(승인)과 서브에이전트(거절) 모두 채널로 온다 |
| 9 | `crossSessionInbound: "refuse"` | 통과 | 모든 시험을 이 설정으로 했다. `/status` 화면은 보지 않았다 |
| 10 | 서브에이전트가 도는 동안의 메시지 | 확인 | 서브에이전트가 끝나기를 기다리지 않고 약 2.2초 만에 `ack` |
| 11 | 서브에이전트 이벤트와 정지 hook | 통과 | `agent_id`, `agent_type`이 있다. 서브에이전트 안의 도구도 막히고, 실행 중이던 명령은 끝까지 돈다 |
| 12 | hook 필드와 HTTP 지원 | 일부 | 아래 표. `StopFailure`는 재현하지 않았다 |
| 13 | HTTP hook의 토큰 | 통과 | 모두 정상 토큰, 거부된 요청 0건 |
| 14 | `--resume`과 `/clear` | 통과 | 아래 설명 |
| 15 | `--agents` JSON | 통과 | 한글, 큰따옴표, 역슬래시, 줄바꿈이 깨지지 않는다 |
| 16 | 장시간 유휴 | **진행 중** | 2026-12-25 12:13부터 세션을 켜 둔 채 4시간 뒤 메시지를 보낸다 |
| 17 | `managed-settings.json`으로 경고 없이 연결 | 통과 | Max 요금제에서 `--channels plugin:phase0-bridge@phase0-local`만으로 연결되고 메시지에 응답했다. 도구 이름은 `mcp__plugin_phase0-bridge_bridge__ack` 형태로 바뀐다 |

### `--resume`과 `/clear`

| 동작 | `session_id` | bridge | 대화 |
|---|---|---|---|
| `--resume` | 유지 | 새 프로세스 | 이어짐 |
| `/clear` | **바뀜** | 유지 | 지워짐 |

둘 다 채널은 계속 동작한다. `/clear`를 하면 `SessionEnd`(`reason: clear`)와 `SessionStart`(`source: clear`)가 차례로 온다.

### hook의 실제 입력 필드

공통: `cwd`, `hook_event_name`, `scratchpad_dir`, `session_id`, `transcript_path`

| 이벤트 | 방식 | 공통 외 필드 |
|---|---|---|
| `SessionStart` | command | `source`, `model`, `session_title`. 재개할 때 `context_tokens`, `seconds_since_last_response` 등이 추가됨 |
| `SessionEnd` | command | `reason`, `prompt_id` |
| `PreToolUse` | http | `tool_name`, `tool_input`, `tool_use_id`, `permission_mode`, `agent_id`, `agent_type`, `mcp_server`, `model`, `effort`, `context_window`, `prompt_id` |
| `PostToolUse` | http | 위와 같고 `tool_response`, `duration_ms` 추가 |
| `PostToolUseFailure` | http | `tool_name`, `tool_input`, `tool_use_id`, `error`, `is_interrupt`, `duration_ms`, `permission_mode`, `model`, `effort`, `context_window`, `prompt_id` |
| `PermissionRequest` | http | `tool_name`, `tool_input`, `permission_suggestions`, `agent_id`, `agent_type`, `permission_mode`, `model`, `effort`, `context_window`, `prompt_id`. **`tool_use_id`와 `request_id`는 없음** |
| `SubagentStart` | http | `agent_id`, `agent_type`, `prompt_id` |
| `SubagentStop` | http | `agent_id`, `agent_type`, `agent_transcript_path`, `last_assistant_message`, `background_tasks`, `session_crons`, `stop_hook_active`, `permission_mode`, `model`, `effort`, `context_window`, `prompt_id` |
| `Stop` | http | `background_tasks`, `last_assistant_message`, `session_crons`, `stop_hook_active`, `permission_mode`, `model`, `effort`, `context_window`, `prompt_id` |

`agent_id`와 `agent_type`은 서브에이전트의 이벤트에만 있다.

## 1단계 설계에 반영할 점

1. **세션 재개 ID:** `/clear` 뒤에는 `session_id`가 바뀐다. 처음 만든 UUID가 아니라 `SessionStart`가 마지막으로 알린 ID로 재개해야 한다.
2. **승인 요청의 정리:** 터미널에서 답하면 Hub의 요청이 대기 상태로 남는다. 같은 호출의 `PostToolUse`나 `PostToolUseFailure`, 턴 종료, 세션 종료를 보고 닫아야 한다.
3. **승인 요청의 출처:** 채널의 승인 요청에는 어느 서브에이전트가 보냈는지가 없다. 거의 동시에(수 밀리초 차이) 오는 `PermissionRequest` hook과 도구 이름, 입력으로 맞춘다. 순서는 일정하지 않고 공통 id가 없으므로 짝을 확정할 수 없으면 "출처 불명"으로 표시한다.
4. **유휴 판단:** 서브에이전트가 도는 동안에도 메인의 `Stop`이 온다. `background_tasks`가 비어 있는지 함께 본다.
5. **이름 없는 `SubagentStop`:** `SubagentStart` 없이 `agent_type`이 빈 `SubagentStop`이 온다. 시작을 기록한 `agent_id`만 처리한다.
6. **전역 hook의 영향:** 사용자의 `~/.claude/settings.json`에 있는 `rtk` hook이 업무 세션에도 적용된다. `ls`가 `rtk ls`로 바뀌어 승인 요청에 나왔다. `PreToolUse`에 기록된 명령과 승인, 실행된 명령이 다를 수 있다.

7. **부재중 세션 시작:** 허용 채널로 등록하면 세션을 열 때 채널 경고가 없다. 따라서 Windows 로그인 때 `start-work.ps1 -All`을 자동으로 실행할 수 있다. 폴더 신뢰는 저장소마다 처음 한 번 직접 확인해야 하고, 재부팅 뒤 Windows 로그인도 필요하다. 사용자가 이 방식을 설계에 넣기로 정했다(ARCHITECTURE.md 9.1, 3단계). 로그인 때 자동 실행하는 것 자체는 시험하지 않았다.
8. **채널 등록 확인:** 관리자 설정이 없는 상태에서 `--channels`로 열면 세션은 경고 없이 열리고 bridge도 Hub에 연결되지만, 보낸 메시지는 오류 없이 사라진다. bridge 연결만으로 사용 가능하다고 보면 안 된다. 세션이 열릴 때마다 확인 메시지를 보내고 `ack`가 온 뒤에 사용 가능으로 표시해야 한다.

공식 문서에서 확인했지만 이번에 직접 시험하지 않은 점:

- 승인 요청의 `input_preview`와 `description`은 길면 가운데가 생략되고 비밀값은 `[REDACTED]`로 바뀐다. 이런 요청은 "전체 내용이 아님"으로 표시해야 한다. 짧은 명령의 `description`은 실제로 `Run shell command`뿐이었다.
- HTTP hook의 기본 제한 시간은 600초이므로 짧게(시험에서는 5초) 지정해야 한다. 2xx가 아닌 응답은 도구를 막지 않는다.
- `allowedEnvVars`에 없는 환경 변수는 오류 없이 빈 값이 된다.

## 확인하지 못한 것

- 16번 (진행 중)
- `StopFailure`: 네트워크를 끊거나 한도에 도달해야 재현된다
- 터미널 창을 닫을 때 `SessionEnd`가 오는지 (`/exit`와 `/clear`에서는 왔다)
- PC 절전에서 깨어난 뒤의 연결

## 사용자가 정할 것

1. 업무 세션에서 `rtk` 같은 전역 hook을 그대로 둘지, 막을지
