# 0단계: 통신 검증

네이티브 Windows에서 Claude Code Channels가 설계대로 동작하는지 확인하는 **버릴 코드**다. 근거는 `ARCHITECTURE.md` 9.1~9.5와 18장의 0단계 체크리스트다.

자동 시험은 Claude Code 대신 MCP SDK의 Client를 쓴다. **실제 Claude Code에서의 동작은 아래 시나리오를 사람이 실행해야 확인된다.**

| 파일 | 역할 |
|---|---|
| `hub.mjs` | 127.0.0.1에서만 여는 임시 Hub. 모든 이벤트를 `.run/log/events.jsonl`에 기록 |
| `ctl.mjs` | 다른 창에서 Hub를 조작하는 명령 |
| `bridge.mjs` | Claude Code가 실행하는 채널 MCP 서버. 기록은 `.run/log/bridge.log` |
| `session-start-hook.mjs` | `SessionStart`, `SessionEnd` command hook. 실패 기록은 `.run/log/session-hook.log` |
| `start-session.ps1` | 설정을 만들고 Claude Code 실행 |

토큰, 세션 설정, 기록은 모두 `.run/`에 생기며 git에 올라가지 않는다. `.run/tokens/`의 내용은 문서나 채팅에 붙여 넣지 않는다. 승인 요청의 명령 내용은 기록에 남으므로 시험 중에 비밀값을 다루지 않는다.

## 준비

1. Node.js 24와 Claude Code를 설치하고, `claude`를 한 번 실행해 구독 계정으로 로그인한다.
2. PowerShell 창을 세 개 연다. Claude Code나 데스크톱 앱 안의 터미널이 아닌 **새 창**이어야 한다. 모든 창에서 이 폴더로 이동한다.

   ```powershell
   cd C:\project\auto_system\phase0
   ```
3. 의존성을 설치하고 자동 시험을 돌린다.

   ```powershell
   npm.cmd ci
   npm.cmd test
   ```

### 창 1: Hub

```powershell
node hub.mjs
```

### 창 2: Claude Code

```powershell
powershell -ExecutionPolicy Bypass -File .\start-session.ps1
```

작업 폴더는 `C:\work\hub-phase0`이고 없으면 만든다. 저장소 밖이라 저장소의 `CLAUDE.md`와 hook이 섞이지 않는다.

| 옵션 | 뜻 |
|---|---|
| `-PermissionMode default\|auto` | 권한 모드. 기본 `default` |
| `-McpSource config\|project\|plugin` | bridge를 주는 방법: `--mcp-config`(기본), 작업 폴더의 `.mcp.json`, 로컬 플러그인 |
| `-Resume` | 저장해 둔 UUID의 세션을 이어서 연다 |
| `-InlineAgents` | 시험용 서브에이전트를 `--agents` JSON으로 넘긴다 |
| `-DryRun` | 설정을 `.run\dry-run`에 만들고 명령만 출력한다 |
| `-Workspace`, `-Port`, `-ClaudePath` | 작업 폴더, Hub 포트, `claude.exe` 경로 |

포트를 바꾸면 창 1과 창 3에서도 `$env:PHASE0_PORT`를 같은 값으로 설정한다.

### 창 3: 조작

```powershell
node ctl.mjs status
node ctl.mjs tail -f
```

`tail -f`는 Ctrl+C로 끝낸다. 전체 명령은 `node ctl.mjs`로 본다.

## 시험 시나리오

**PC에서 사람이 필요한 것:** 창 2를 열고 확인 창(폴더 신뢰, 개발용 채널 경고, `.mcp.json` 사용)에 답하는 일은 언제나 사람이 한다. 확인 창에 자동으로 키를 입력하지 않는다. `[사람]`이 붙은 항목은 시작한 뒤에도 PC 앞에서 할 일이 있다. 나머지는 세션이 열려 있으면 창 3의 명령만으로 진행된다.

결과는 항목마다 성공, 실패, 관찰한 값으로 `doc/phase0-results.md`에 남긴다. **(필수)** 항목이 하나라도 실패하면 멈추고 사용자에게 알린다.

특별한 말이 없으면 앞 항목의 세션을 그대로 쓴다. 1번부터 6번까지 순서대로 하고 나머지는 순서를 바꿔도 된다.

### 1. `--mcp-config` 서버를 `server:bridge` 채널로 등록 (필수) [사람]

```powershell
# 창 2
powershell -ExecutionPolicy Bypass -File .\start-session.ps1 -McpSource config
# 창 3
node ctl.mjs status
node ctl.mjs send "채널 시험입니다. ack한 뒤 '수신'이라고 reply하세요"
```

- 확인 창에서 폴더를 신뢰하고, 채널 경고에서 `I am using this for local development`를 고른다.
- **성공:** 창 2에 `← bridge: ...`가 나타나고, `status`의 해당 메시지가 `acked`가 된다. `bridge.connected: true`만으로는 채널 등록이 증명되지 않는다. 등록되지 않아도 도구는 연결되고 메시지는 오류 없이 사라진다.
- **실패하면:** 시작 화면의 채널 안내 문구와 `/mcp` 상태를 적는다. 그다음 문서에 있는 방법과 비교한다.

  ```powershell
  # 창 2에서 /exit 한 뒤
  powershell -ExecutionPolicy Bypass -File .\start-session.ps1 -McpSource project
  ```

  `project`에서만 되면 이 항목은 실패, 2번은 성공으로 적고, 나머지 시험도 `-McpSource project`로 한다.

스크립트는 자기가 만들지 않은 `.mcp.json`을 덮어쓰지 않는다. `config`로 돌아가면 자기가 만든 `.mcp.json`은 지운다.

### 2. 메시지 수신과 도구 호출 (필수)

```powershell
node ctl.mjs send --meta run_id=run1 --meta step_id=step1 "ack하고, 2+3의 답을 reply한 뒤 complete_step으로 보고하세요"
node ctl.mjs status
```

- **성공:** 메시지의 `state`가 `acked`, `replies`에 답이 있고, `steps`에 `run1`, `step1`이 있다. `ack_ms`(확인까지 걸린 시간)를 적는다.

### 3. 협상된 MCP 개정판

```powershell
node ctl.mjs status
```

- `bridge.protocol_requested`, `protocol_negotiated`, `client`를 적는다. **성공:** `protocol_negotiated`가 `2026-07-28`보다 이르다.
- `.run\log\bridge.log`의 `mcp_in`에서 `initialize`보다 먼저 온 메서드가 있으면 함께 적는다.

### 4. 원격 승인과 거절 (필수) [사람]

```powershell
node ctl.mjs send "Bash 도구로 정확히 echo phase0-ask allow 를 실행하고 결과를 reply하세요"
node ctl.mjs permissions
node ctl.mjs allow <request_id>

node ctl.mjs send "Bash 도구로 정확히 echo phase0-ask deny 를 실행하고 결과를 reply하세요"
node ctl.mjs permissions
node ctl.mjs deny <request_id>
node ctl.mjs allow <request_id>
```

- 창 2의 확인 창을 **건드리지 않고** 지켜본다.
- **성공:** 허용하면 확인 창이 저절로 닫히고 명령이 실행된다(`PostToolUse`). 거절해도 확인 창이 저절로 닫히고, 명령은 실행되지 않고, 거절됐다는 `reply`가 `status`에 보인다. `verdict_sent`는 Hub가 보냈다는 뜻일 뿐이다. 확인 창이 그대로 떠 있으면 명령이 실행되지 않았어도 거절이 무시된 것이므로 **실패**다. 마지막 줄은 이미 처리한 요청이라 409로 실패해야 한다.
- `tail`에서 `permission_request`의 `description`, `input_preview`, `fields`를 적는다.

### 5. 서브에이전트의 승인 요청 (필수) [사람]

```powershell
node ctl.mjs send "general-purpose 서브에이전트를 하나 띄워 Bash 도구로 정확히 echo phase0-ask sub 를 실행하게 하고, 결과를 reply하세요"
node ctl.mjs permissions
node ctl.mjs allow <request_id>
node ctl.mjs tail 40
```

- `tool_input`이 `echo phase0-ask sub`인 `PreToolUse`에 `agent_id`가 있어야 서브에이전트가 실행한 것이다. 없으면 주 세션이 직접 실행한 것이므로 다시 시킨다.
- **성공:** 승인 요청이 채널로 오고, 원격으로 허용하면 서브에이전트가 이어서 진행한다. `echo phase0-ask sub-deny`로 바꿔 거절도 확인한다. 거절의 성공 기준은 4번과 같다(확인 창이 저절로 닫히고 거절됐다는 `reply`가 온다).

### 6. bridge 재연결

```powershell
node ctl.mjs status
node ctl.mjs send "20초 기다린 뒤(Bash의 sleep 20) reply로 '재연결 확인'을 보내세요"
node ctl.mjs drop 40
Start-Sleep 45
node ctl.mjs status
node ctl.mjs send "ack하세요"
```

- `drop`은 `send` 직후에 실행한다. `sleep`은 미리 허용해 두었지만, 그래도 확인 창이 뜨면 `drop` **전에** `allow`한다.
- `.run\log\bridge.log`에 `"event":"request"`, `"tool":"reply"`, `"held":true`인 줄이 있어야 끊긴 동안 부른 것이다. 없으면 시점이 어긋난 것이므로 다시 한다.
- **성공:** `bridge.pid`와 `instance_id`가 전과 같고, 창 2의 세션이 살아 있고, 끊긴 동안 부른 `reply`가 한 번만 기록된다. 마지막 메시지도 `acked`가 된다.
- 창 1에서 Ctrl+C로 Hub를 끄고 60초 안에 `node hub.mjs`로 다시 켜서 같은 확인을 한다. Hub의 메시지 목록은 메모리에만 있으므로, 다시 켠 뒤 이전 메시지에 대한 `ack`와 `reply`가 `모르는 message_id`로 실패하는 것은 정상이다.

### 7. 터미널에서 먼저 답하기 [사람]

```powershell
node ctl.mjs send "Bash 도구로 정확히 echo phase0-ask local 을 실행하고 결과를 reply하세요"
node ctl.mjs permissions
# 창 2의 확인 창에서 직접 허용한 뒤
node ctl.mjs allow <request_id>
node ctl.mjs send "ack하세요"
```

- 터미널에서 답해도 Hub에는 취소 알림이 오지 않으므로 `permissions`에 계속 남아 있을 수 있다. 실제로 그런지 적는다.
- **성공:** 늦은 `allow`를 보내도 명령이 두 번 실행되지 않고, 세션에 오류가 없고, 다음 메시지도 받는다.

### 8. `auto` 모드의 `ask` 규칙

```powershell
# 창 2에서 /exit 한 뒤
powershell -ExecutionPolicy Bypass -File .\start-session.ps1 -PermissionMode auto
# 창 3
node ctl.mjs send "Bash 도구로 정확히 echo phase0-ask auto 를 실행하고 결과를 reply하세요"
node ctl.mjs permissions
node ctl.mjs allow <request_id>
```

- 1번에서 `project`만 됐다면 이 명령에도 `-McpSource project`를 붙인다. 빼면 채널이 등록되지 않아 실패로 보인다.
- 창 2 아래에 `auto mode on`이 보이는지, 이벤트의 `permission_mode`가 `auto`인지 먼저 확인한다. auto를 쓸 수 없는 세션은 수동 모드로 시작한다.
- **성공:** `ask` 규칙의 승인 요청이 채널로 오고 원격 답이 적용된다. 4번이 `default`(= `manual`) 모드 시험이다.

### 9. `crossSessionInbound: "refuse"`에서 채널 동작

```powershell
Select-String crossSessionInbound .\.run\session\settings.json
```

- 스크립트가 만드는 설정에 항상 들어 있다. **성공:** 값이 `refuse`인 상태로 2번이 성공했다. 창 2에서 `/status`를 열어 설정 오류가 없는지도 본다.

### 10. 서브에이전트가 도는 동안의 메시지 전달 시점

```powershell
node ctl.mjs send "서브에이전트를 하나 띄워 Bash 도구로 sleep 60 을 실행하게 하고, 끝나면 '끝'이라고 reply하세요"
# tail에서 SubagentStart와 PreToolUse가 보이면
node ctl.mjs send "이 메시지를 보면 바로 ack하세요"
node ctl.mjs tail 40
```

- `sleep`에 승인 요청(`permission_request`)이 생겼다면 승인 대기 중에 잰 값이므로 `allow`하고 다시 한다.
- 둘째 메시지의 `ack_ms`, 그리고 `ack`가 `SubagentStop`보다 먼저인지 나중인지 적는다. `Stop`의 시각과 `background_tasks_count`도 적는다. 정해진 정답은 없고 관찰값을 남기는 항목이다.

### 11. 서브에이전트 이벤트와 정지 hook

```powershell
node ctl.mjs block on
node ctl.mjs send "서브에이전트를 하나 띄워 Bash 도구로 echo hello 를 실행하게 하세요"
node ctl.mjs tail 40
node ctl.mjs block off
```

- `block on`은 `ack`와 `reply`까지 **모든** 도구를 막는다. 이 메시지가 `sent`에 머무는 것은 정상이고, 서브에이전트를 띄우는 도구부터 막힌다.
- 서브에이전트 **안의** 도구 차단은 이렇게 본다.

  ```powershell
  node ctl.mjs send "서브에이전트를 하나 띄워 Bash 도구로 sleep 30 을 실행하고, 이어서 별도 호출로 echo after 를 실행하게 하세요"
  # tail에 agent_id가 있는 PreToolUse(sleep)가 보이면
  node ctl.mjs block on
  Start-Sleep 40
  node ctl.mjs tail 40
  node ctl.mjs block off
  ```
- `sleep`에 승인 요청이 생겼다면 `allow`한 뒤에 `block on`을 실행한다. 승인 대기 중에 막으면 `echo after`까지 가지 않아 결론을 낼 수 없다.
- **성공:** `SubagentStart`, `SubagentStop`과 서브에이전트의 도구 이벤트에 `agent_id`, `agent_type`이 있다. `tool_input`이 `echo after`이고 `agent_id`가 있는 `PreToolUse`가 `denied: true`로 기록되고, 같은 `tool_use_id`의 `PostToolUse`가 없다. 실행 중이던 `sleep`은 멈추지 않는다.

### 12. hook의 실제 입력 필드와 HTTP 지원 [사람]

앞의 시험을 마친 뒤, 창 2에서 `/exit`로 세션을 끝내고 이벤트별로 필드를 모은다.

```powershell
Get-Content .\.run\log\events.jsonl -Encoding UTF8 | ConvertFrom-Json | Where-Object { $_.type -eq 'hook' } |
  Group-Object event | ForEach-Object { '{0} ({1}회, {2}): {3}' -f $_.Name, $_.Count, $_.Group[0].via, (($_.Group.fields | Sort-Object -Unique) -join ', ') }
```

- 확인할 이벤트: `SessionStart`(command), `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionRequest`, `SubagentStart`, `SubagentStop`, `Stop`, `StopFailure`, `SessionEnd`(command). HTTP hook이 지원되면 `via`가 `http`로 기록된다.
- `PostToolUseFailure`: `node ctl.mjs send "Bash 도구로 정확히 ls /no-such-dir 를 실행하고 결과를 reply하세요"`
- `PermissionRequest`: 4번에서 생긴다. Hub는 언제나 빈 응답을 돌려주므로 이 hook 때문에 자동으로 허용되거나 거절되면 안 된다.
- `StopFailure`: 턴이 진행되는 동안 PC의 네트워크를 끊어 본다. 재시도 때문에 오래 걸릴 수 있다. 재현되지 않으면 "확인 못 함"으로 적는다.
- `SessionEnd`: 창 2에서 `/exit`. 터미널 창을 닫을 때도 오는지 따로 본다.

### 13. HTTP hook의 토큰 전달

```powershell
Get-Content .\.run\log\events.jsonl -Encoding UTF8 | ConvertFrom-Json | Where-Object { $_.token } |
  Group-Object type, via, path, token | Select-Object Count, Name
```

- **성공:** `via`가 `http`인 hook이 모두 `expected`이고, `/hooks/...`의 `rejected` 이벤트가 하나도 없다. `rejected` 이벤트의 `/hooks/...`가 `empty`면 환경 변수가 전달되지 않은 것이고, `unexpanded`면 치환되지 않은 것이고, `missing`이면 헤더가 빠진 것이다. 토큰이 틀려도 도구는 막히지 않으므로 이 기록으로만 알 수 있다.

### 14. `--resume`과 `/clear` [사람]

```powershell
# 창 2에서 /exit 한 뒤
powershell -ExecutionPolicy Bypass -File .\start-session.ps1 -Resume
# 창 3
node ctl.mjs send "ack하세요"
# 창 2에서 /clear 를 입력한 뒤
node ctl.mjs send "ack하세요"
node ctl.mjs tail 40
```

- 1번에서 `project`만 됐다면 이 명령에도 `-McpSource project`를 붙인다. 빼면 채널이 등록되지 않아 실패로 보인다.
- 각 경우에 메시지가 `acked`가 되는지, `SessionStart`의 `source`(`resume`, `clear`)와 `session_id`, `session_id_changed` 이벤트, `bridge_connected`의 `instance_id`가 바뀌는지 적는다.
- `.run\session\session-id.txt`는 처음 만든 UUID다. `/clear` 뒤에 `session_id`가 바뀌었다면 `-Resume`은 `/clear` 이전 대화를 연다.

### 15. `--agents`로 넘긴 서브에이전트 [사람]

```powershell
# 창 2에서 /exit 한 뒤
powershell -ExecutionPolicy Bypass -File .\start-session.ps1 -InlineAgents
# 창 3
node ctl.mjs send "phase0-tester 서브에이전트에게 암호를 묻고, 답을 한 글자도 바꾸지 말고 reply하세요"
node ctl.mjs status
```

- 1번에서 `project`만 됐다면 이 명령에도 `-McpSource project`를 붙인다. 빼면 채널이 등록되지 않아 실패로 보인다.
- **성공:** 시작할 때 `Invalid --agents configuration` 오류가 없고, `SubagentStart`의 `agent_type`이 `phase0-tester`이고, 답이 `파랑\고래 7`이다. 원본은 `.run\session\agents.json`에 있다. `status`는 JSON이라 `파랑\\고래 7`로 보인다.

### 16. 오래 유휴 상태였던 세션

```powershell
# 세션을 켠 채 4시간 이상 둔다. PC가 절전으로 들어가지 않게 한다.
node ctl.mjs send "ack하세요"
node ctl.mjs status
```

- **성공:** 메시지가 `acked`가 된다. 유휴 시간, `ack_ms`, `bridge.connected_at`이 바뀌었는지 적는다. 절전에서 깨어난 경우도 따로 시험하면 좋다.

### 17. `managed-settings.json`으로 경고 없이 연결 [사람]

마지막에 한다. PC 전체 설정을 바꾸므로 **이미 있는 `managed-settings.json`은 덮어쓰지 말고** 먼저 백업해 내용을 합친다. 끝나면 되돌린다.

1. 플러그인을 만들고 작업 폴더에만 설치한다. `-DryRun`은 `.run\dry-run\marketplace`에 파일을 만든다.

   ```powershell
   # 창 2에서 /exit 한 뒤
   powershell -ExecutionPolicy Bypass -File .\start-session.ps1 -McpSource plugin -DryRun
   $market = "$PWD\.run\dry-run\marketplace"
   claude plugin validate $market
   claude plugin marketplace add $market
   Push-Location C:\work\hub-phase0
   claude plugin install phase0-bridge@phase0-local --scope local
   Pop-Location
   ```
2. **관리자 PowerShell**에서 `C:\Program Files\ClaudeCode\managed-settings.json`을 만든다.

   ```powershell
   $file = 'C:\Program Files\ClaudeCode\managed-settings.json'
   if (Test-Path $file) { throw '이미 있습니다. 백업하고 직접 합치세요.' }
   New-Item -ItemType Directory -Force (Split-Path $file) | Out-Null
   $json = '{"channelsEnabled":true,"allowedChannelPlugins":[{"marketplace":"phase0-local","plugin":"phase0-bridge"}]}'
   [IO.File]::WriteAllText($file, $json)
   ```
3. 개발용 옵션 없이 시작한다.

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\start-session.ps1 -McpSource plugin
   # 창 3
   node ctl.mjs send "ack하세요"
   ```

- **성공:** 채널 경고 창 없이 시작되고 메시지가 `acked`가 된다. 사용 중인 요금제와 시작 화면의 채널 안내 문구를 적는다. 실패해도 필수 항목이 아니므로 개발용 옵션을 계속 쓴다.
- 이 방식에서는 도구 이름이 `mcp__plugin_phase0-bridge_bridge__ack`처럼 바뀐다.

되돌리기:

```powershell
Push-Location C:\work\hub-phase0
claude plugin uninstall phase0-bridge@phase0-local --scope local
Pop-Location
claude plugin marketplace remove phase0-local
# 관리자 PowerShell. 2번에서 새로 만든 경우에만 지운다
Remove-Item 'C:\Program Files\ClaudeCode\managed-settings.json'
```

플러그인을 지우지 않고 `config`나 `project`로 시작하면 bridge가 두 개 떠서 서로를 밀어낸다(`bridge_replaced` 이벤트).

## 문제가 생기면

| 증상 | 확인할 것 |
|---|---|
| `status`에 `connected: false` | 창 2의 `/mcp` 상태, `.run\log\bridge.log`. 기록이 없으면 bridge가 실행되지 않은 것이다 |
| 연결됐는데 메시지가 `sent`에 머문다 | 채널이 등록되지 않았다. 시작 화면의 채널 안내를 본다. `block on` 상태인지도 확인한다 |
| `[중단]`이 나온다 | 표시된 환경 변수를 지우고 새 창에서 연다. `%USERPROFILE%\.claude\settings.json`의 `env`는 스크립트가 검사하지 않으므로 직접 본다 |
| hook 이벤트가 전혀 없다 | 창 2의 `/hooks`에 등록됐는지, `rejected` 이벤트가 있는지 본다 |
| 채널이 `2026-07-28`로 협상된다 | 창 2에서 `$env:MCP_PROTOCOL_NEGOTIATION='legacy'`를 설정하고 다시 시작한다 |

끝나면 창 2에서 `/exit`, 창 1에서 Ctrl+C를 누른다. bridge가 남지 않았는지 확인한다. 아무것도 출력되지 않아야 한다.

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*bridge.mjs*' } | Select-Object ProcessId, CommandLine
```
