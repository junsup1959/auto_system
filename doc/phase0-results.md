# 0단계 결과: 통신 검증

- 최종 수정일: 2026-12-27
- 변경 요약: 실제 업무 세션으로 끝까지 해 본 결과(1-4)를 더하고, 확인한 항목과 아직 확인하지 못한 항목을 나눔
- 사용자 확인: 2026-12-25 확인받고 1단계로 넘어감. 그 뒤 16번 결과를 추가했다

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
| 16 | 장시간 유휴 | 통과 | 마지막 이벤트(12:16:37)부터 4시간 3분 동안 활동이 없던 세션이 16:20:23에 보낸 메시지를 약 1.6초(`ack_ms` 1564) 만에 `ack`했다. `connected_at`이 그대로여서 그동안 재연결은 없었다. 17번의 플러그인 방식 세션으로 시험했다 |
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

## 1-4에서 더 확인한 것

2026-12-27에 Claude Code 2.1.358로 실제 세션을 열어 확인했다. 플러그인은 `apps/bridge/marketplace`, 채널 허용은 `scripts/channel-policy.ps1`을 썼다. 시험 코드는 커밋 `68cd7bf`에 남아 있고 지금은 지웠다.

| 확인한 것 | 결과 |
|---|---|
| 플러그인이 실행되는 위치 | 로컬 폴더 마켓플레이스라 복사하지 않고 저장소에서 바로 실행된다 |
| 플러그인 `.mcp.json`의 `env`에 쓴 `${WORK_ID}` 등 | 세션을 연 환경 변수의 값으로 바뀐다. `OTEL_*`는 bridge에 전달되지 않는다 |
| `--session-id`로 준 값 | hook의 `session_id`와 같다. `SessionStart`가 bridge 연결보다 0.5~1초 먼저 온다 |
| `--setting-sources project,local` | 로그인이 유지되고 채널이 등록된다. 메시지를 보내고 1.6초, 3.0초 뒤에 `ack`가 왔다 |
| `--resume` | `session_id`와 기억이 유지되고 새 bridge가 연결된다 |
| `permissions.deny`의 `Read(//c/...)` | 토큰 파일 읽기가 막힌다 |
| 사용량(`claude_code.api_request`) | `http/json`과 토큰 헤더로 온다. `query_source`는 메인이 `repl_main_thread`, 서브에이전트가 `agent:builtin:Explore`, 한도 확인이 `quota_check`다. 공식 문서도 이 이벤트의 메인을 `repl_main_thread`로 적는다(2026-12-27 확인). `main`, `subagent`는 통계(metric)의 값이다. 이름이 여러 가지라 앞부분으로 구분한다 |
| 메인 세션의 `Stop` | 서브에이전트가 도는 동안에도 온다. 이때 `background_tasks`가 1개였다 |
| 첫 요청의 토큰 | 약 2만 8,600개. 0단계(약 2만 8천)보다 줄지 않았다. 도구를 줄인 뒤의 값은 아래 표에 있다 |

설계에 반영할 점:

- 사용자 설정과 claude.ai 커넥터를 꺼도 `mcp__claude-artifacts__*`(게시), `mcp__claude-in-chrome__*`, `mcp__plugin_claude-platform_docs__*` 도구가 남는다. `deny`와 `--no-chrome`으로 사라지지만 대신 내장 도구 `Artifact`가 나타난다. 외부 반영은 Hub만 하므로, 막을 것을 적는 대신 **쓸 도구만 `--tools`로 허용한다.**
- 세션의 Bash는 환경 변수 `HUB_HOOK_TOKEN`을 볼 수 있다. 그 업무의 hook 기록만 보낼 수 있는 토큰이지만, 저장하는 도구 기록에서는 값을 가린다.

### 완성한 업무 세션으로 확인한 것

2026-12-27에 `scripts/start-work.ps1`로 연 Claude Code 2.1.358 세션(Max 구독)과 시험용 Hub, 예시 업무(`scripts/dev-works/`)로 확인했다. 토큰을 일반 CLI와 비교한 결과는 [token-comparison.md](token-comparison.md)에 있다.

| 확인한 것 | 결과 |
|---|---|
| 처음 열기 | 플러그인 설치, 폴더 신뢰, 연결, 확인 메시지의 `ack`, 지시(3.7초 만에 `ack`), 단계 완료, 승인, `file.publish`까지 갔다 |
| 대화형 세션의 `--tools`, `--no-chrome`, `disableBundledSkills` | 정한 도구만 남는다. 다만 `WebFetch`는 메인에 없다. 내장 `web-fetch` 서브에이전트가 대신하며 공식 문서와 같다 |
| 도구를 줄인 뒤 첫 요청의 토큰 | 캐시 쓰기 12,379개. 줄이기 전에는 약 2만 8,600개였다 |
| 구독 사용 | `/status`에 Max 계정으로 나온다 |
| 거부 규칙 | `.run`의 토큰을 `Read`(대소문자를 바꾼 경로 포함), Bash의 `head`, `Grep`으로 읽지 못하고, 운영 폴더와 `.claude`에 쓰지 못한다 |
| 내장 서브에이전트 | 막기 전에는 `claude-code-guide`가 스스로 돌아 약 1만 4,700토큰을 썼다. `web-fetch`만 남기고 막았다 |
| 내장 플러그인 `claude-platform` | 도구를 막아도 안내문이 문맥에 들어왔다. `enabledPlugins`로 끈 뒤 없어졌다 |
| 사용량 | 헤더 2개가 모두 오고 실행에 더해진다. `/clear` 뒤에도 `event.sequence`가 이어져 빠진 것으로 표시되지 않는다 |
| 단계 도중의 취소 | 4.3초 만에 `cancel`에 `ack`했다. 이미 돌던 명령은 끝까지 갔고 새 도구는 쓰지 않았다 |
| 닫고 다시 열기 | 닫으면 실행이 `waiting_session`, 다시 열면 같은 세션 id로 이어 가며 "이어서 진행"을 받는다 |
| 창을 닫는 방법 | Ctrl+C로 끝내면 터미널을 그대로 쓸 수 있다. 창의 X로 닫으면 바로 `offline`이 된다 |
| 도구 승인 | 터미널에서 답하면 Hub의 승인이 `PC에서 처리됨`으로 닫힌다. Hub에서 허용하면 1.8초 만에 반영되고 터미널의 확인 창이 저절로 닫힌다. 늦은 답은 `applied: false`다 |
| 질문(`request_decision`) | 터미널에 답해도 Hub의 질문은 닫히지 않는다. 답은 Hub에서만 하도록 공통 지침을 고쳤다 |
| `/clear` | 새 세션 id가 오고 창과 연결은 그대로다 |
| `-All`과 두 업무 동시 진행 | 업무마다 창이 열리고 지시와 보고가 섞이지 않는다 |
| 채널이 등록되지 않은 세션 | 127초 뒤 `no_channel`이 되고 실행은 `waiting_session`에 머문다 |
| 이미 열린 업무를 또 열기 | 거절한다 |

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

## 설정과 스크립트의 근거

공식 문서는 2026-12-25에 열어 확인했다.

### PC에 남는 설정

**`C:\Program Files\ClaudeCode\managed-settings.json`** (`phase0/managed-settings.ps1`이 만듦)

- 내용: `channelsEnabled: true`, `allowedChannelPlugins: [{marketplace: "phase0-local", plugin: "phase0-bridge"}]`. 관리자 권한이 필요하다. 되돌리기는 같은 스크립트에 `-Remove`
- 이유: 직접 만든 채널을 경고 없이 열려면 허용 목록에 있어야 하고, 이 키는 관리형 설정에서만 읽는다. 없으면 `--channels`로 열어도 채널이 등록되지 않는다(8번 항목).
- 부작용: 기본 허용 목록을 대신하므로 다른 채널 플러그인은 함께 적어야 한다. 또 Claude 데스크톱 앱이 이 PC를 조직이 관리하는 기기로 보고 WSL 세션을 기본으로 끈다. 사용자가 WSL 세션을 반드시 써야 하므로 아래 정책을 함께 넣는다.
- 공식 문서와 요약
  - [Deploy managed settings](https://code.claude.com/docs/en/managed-settings.md): Windows의 파일 위치가 이 경로로 정해져 있다.
  - [allowedChannelPlugins](https://code.claude.com/docs/en/settings-reference.md#allowedchannelplugins): 적용 범위가 관리형 설정(`Managed`)뿐이고, 지정하면 기본 목록 대신 쓰인다.
  - [Channels](https://code.claude.com/docs/en/channels.md#restrict-which-channel-plugins-can-run): `channelsEnabled: true`가 함께 있어야 한다. 목록에 없는 플러그인을 넘기면 세션은 정상으로 시작하지만 채널은 등록되지 않는다.

**`HKLM\SOFTWARE\Policies\Claude`의 `disableWslSessions` = `"false"` (`REG_SZ`)** (`phase0/managed-settings.ps1`이 함께 만듦)

- 내용: 레지스트리 값 1개. 관리자 권한이 필요하다. `-Remove`로 파일과 함께 지운다.
- 이유: 관리형 설정 파일이 있어도 데스크톱 앱에서 WSL 세션을 쓸 수 있게 한다. 값의 이름이 "끄기"이므로 `false`가 "끄지 않음"이다. `HKCU`에 넣으면 효과가 없어 `HKLM`에 넣는다.
- 상태: 임시 위치에서 스크립트의 생성, 재실행, 삭제를 시험했다. **실제 PC에 적용한 뒤 WSL 세션이 열리는지는 아직 확인하지 않았다.**
- 공식 문서와 요약: [WSL sessions in Claude Code Desktop](https://code.claude.com/docs/en/admin-setup.md#wsl-sessions-in-claude-code-desktop). 관리형 설정 파일이 있는 PC에서 WSL 세션을 켜려면 이 값을 `HKLM`에 `false`나 `0`으로 둔다. 파일은 그대로 두어도 되고, 앱을 다시 시작할 필요가 없다. 데스크톱 앱 v1.19367.0 이상이 필요하다(이 PC는 19.56994.1.0).
- 참고: WSL 안의 Claude Code는 Windows의 관리형 설정을 읽지 않는다. 허용 채널을 WSL 안에서도 쓰려면 `wslInheritsWindowsSettings: true`나 WSL의 `/etc/claude-code/managed-settings.json`이 따로 필요하다(같은 문서). 시험하지 않았다.

**플러그인 `phase0-bridge@phase0-local`**

- 내용: 마켓플레이스 등록은 `~/.claude/settings.json`에, 플러그인 사용은 `C:\work\hub-phase0\.claude\settings.local.json`에 기록된다. 되돌리기는 [phase0/README.md](../phase0/README.md) 17번
- 이유: 허용 목록은 플러그인만 받으므로 bridge를 플러그인으로 묶어야 한다. 다른 폴더의 세션에 영향을 주지 않도록 `--scope local`로 설치했다.
- 공식 문서와 요약: [Create a marketplace](https://code.claude.com/docs/en/plugins/create-marketplace.md). 마켓플레이스는 플러그인 목록을 담은 `marketplace.json`이 있는 폴더나 저장소다.

### 세션 시작 옵션 (`phase0/start-session.ps1`)

| 옵션 | 이유 | 공식 문서와 요약 |
|---|---|---|
| `--dangerously-load-development-channels server:bridge` | 허용 목록에 없는 채널을 시험한다. 열 때마다 경고를 확인해야 한다 | [Channels reference](https://code.claude.com/docs/en/channels-reference.md#test-during-the-research-preview): 허용 목록 검사만 건너뛴다. `--mcp-config`로 준 서버를 쓰는 조합은 **공식 문서에 없음**. 1번 시험으로 확인했다 |
| `--channels plugin:...` | 허용 목록에 있는 채널을 경고 없이 연다 | [Channels](https://code.claude.com/docs/en/channels.md): 세션마다 옵션으로 켜야 하며, MCP 설정에 있는 것만으로는 메시지를 넣을 수 없다 |
| `--session-id`, `--resume` | 업무와 세션을 1대 1로 묶고 이어 연다 | [CLI reference](https://code.claude.com/docs/en/cli-reference.md): 지정한 UUID로 시작하거나 그 ID의 세션을 이어 간다. `/clear` 뒤에 ID가 바뀌는 것은 14번 시험으로 확인했다 |
| `--settings`, `--mcp-config`, `--append-system-prompt-file` | 사용자 설정 파일을 고치지 않고 이 세션에만 적용한다 | [CLI reference](https://code.claude.com/docs/en/cli-reference.md): `--settings`는 이 세션에서만 같은 키를 덮어쓰고, 목록형 값은 대부분 합쳐진다. 그래서 전역 `rtk` hook도 함께 적용된다 |
| `--agents` | 서브에이전트 정의를 세션마다 고정한다 | [CLI reference](https://code.claude.com/docs/en/cli-reference.md): JSON으로 정의하며 잘못된 값이면 시작하지 않는다. 파일 경로는 `--print`에서만 받는다 |

### 세션 설정 (`.run/session/settings.json`)

| 설정 | 이유 | 공식 문서와 요약 |
|---|---|---|
| `crossSessionInbound: "refuse"` | 다른 세션이 Hub를 거치지 않고 지시하지 못하게 한다 | [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging.md): `refuse`면 다른 세션의 메시지를 전달하지 않고 버린다 |
| `permissions.ask`, `permissions.allow` | 원격 승인을 시험할 명령만 묻고, bridge 도구는 묻지 않는다 | [Permissions](https://code.claude.com/docs/en/permissions.md): 거부, 확인, 허용 순서로 검사하고 먼저 맞는 규칙을 쓴다. 더 좁은 허용 규칙이 있어도 확인 규칙이 이긴다 |
| HTTP hook, `timeout: 5` | Hub가 멈춰도 도구 호출이 오래 기다리지 않게 한다. 5초는 자체 결정 | [Hooks](https://code.claude.com/docs/en/hooks.md#timeouts): HTTP hook의 기본 제한 시간은 600초다. 실패나 2xx가 아닌 응답은 도구를 막지 않는다 |
| hook의 `headers`, `allowedEnvVars` | 토큰을 설정 파일에 적지 않고 환경 변수로 넘긴다 | [Hooks](https://code.claude.com/docs/en/hooks.md): 목록에 없는 환경 변수는 빈 문자열로 바뀐다 |
| `SessionEnd` hook | 세션 종료를 Hub에 알린다 | [Hooks](https://code.claude.com/docs/en/hooks.md#sessionend-input): `SessionEnd`는 기본 제한 시간이 1.5초로 짧다 |

### 스크립트의 동작

| 동작 | 이유 | 공식 문서와 요약 |
|---|---|---|
| `ANTHROPIC_API_KEY`가 있으면 멈춤 | 구독 대신 API로 과금되는 것을 막는다 | [Environment variables](https://code.claude.com/docs/en/env-vars.md): 이 키가 있으면 로그인돼 있어도 구독 대신 쓰인다. 대화형에서는 처음 한 번 확인한다 |
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` 등이 있으면 멈춤 | 채널 사용 여부를 조회하지 못할 수 있다 | [Environment variables](https://code.claude.com/docs/en/env-vars.md): 비어 있지 않은 값이면 필수가 아닌 통신을 끈다 |
| MCP SDK 1.32.3 고정 | `2026-07-28` 개정판으로 협상되면 채널이 등록되지 않는다 | [Channels](https://code.claude.com/docs/en/channels.md#restrict-which-channel-plugins-can-run), [MCP](https://code.claude.com/docs/en/mcp.md): 허용 목록에 있어도 이 개정판이면 등록되지 않는다. `MCP_PROTOCOL_NEGOTIATION=legacy`로 이전 방식을 강제할 수 있다 |
| `powershell -ExecutionPolicy Bypass -File` | Windows 기본값은 스크립트 실행을 막는다. 이 옵션은 실행하는 프로세스에만 적용돼 PC 설정을 바꾸지 않는다 | [about_Execution_Policies](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_execution_policies?view=powershell-5.1): Windows 클라이언트의 기본값은 `Restricted`이고, `Bypass`는 아무것도 막지 않는다 |
| `.ps1`을 UTF-8(BOM)으로 저장 | BOM이 없으면 PowerShell 5.1에서 한글이 깨진다 | [about_Character_Encoding](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_character_encoding?view=powershell-5.1): BOM이 없으면 Windows PowerShell이 스크립트를 잘못 해석할 수 있다 |
| `Start-Process -Verb RunAs` | 관리자 설정을 만드는 창만 권한을 올린다 | [Start-Process](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.management/start-process?view=powershell-5.1): `RunAs`로 관리자 권한 프로세스를 시작한다 |

## 확인하지 못한 것

- 4시간보다 긴 유휴(예: 밤새 켜 둔 세션)
- `StopFailure`: 네트워크를 끊거나 한도에 도달해야 재현된다
- PC 절전에서 깨어난 뒤의 연결
- `start-work`를 강제로 끝냈을 때 `claude`도 끝나는지
- 저장된 대화가 없는 세션 id로 `--resume`했을 때의 동작
- 관리 정책을 바꾼 뒤 데스크톱 앱에서 WSL 세션이 열리는지
- `work-researcher`가 `WebFetch`를 쓸 수 있는지. `--tools`와 서브에이전트 정의에 적었지만 메인에는 이 도구가 없다

## 정한 것

- 업무 세션은 네이티브 Windows에서만 연다. WSL 세션은 사용자가 데스크톱 앱에서 이 시스템과 별개로 쓴다.
- Windows 로그인 때 업무 세션을 자동으로 연다.

- 업무 세션에서는 `rtk`를 쓰지 않는다. 2026-12-27에 사용자가 PC 전역 설정에서도 지우게 했다.
