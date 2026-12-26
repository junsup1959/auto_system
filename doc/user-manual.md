# 사용 매뉴얼

최종 수정일: 2026-12-27
변경 요약: 업무 세션을 열고 쓰는 방법과 그 문제 해결, 시험용 명령(`dev-api.mjs`, `measure-cli.ts`)을 더했다. 토큰이 바뀐 창을 다시 여는 방법도 넣었다. 앞서 `scripts/dev.mjs`와 데스크톱 앱의 미리보기 설정을 더했다.

지금 실행할 수 있는 것은 Hub, Runner, 사용자 만들기 명령, 업무 세션을 여는 명령이다. 화면이 없어 업무는 HTTP API로만 다룰 수 있다. 평소에 띄울 필요는 아직 없다.

## 처음 띄워 보기

저장소 루트의 PowerShell에서 한다. `C:/hub-test`는 운영 폴더의 예다. 저장소 밖의 폴더를 쓴다.

```powershell
# 1. 운영 폴더와 설정
New-Item -ItemType Directory -Force "C:/hub-test/config"
Copy-Item config/settings.yaml "C:/hub-test/config/"
$f = "C:/hub-test/config/settings.yaml"
[IO.File]::WriteAllText($f, [IO.File]::ReadAllText($f).Replace("C:/work/hub-workspaces", "C:/hub-test-workspaces"))

# 2. 사용자 (터미널에서 직접)
node apps/hub/src/auth/create-user.ts "C:/hub-test"

# 3. Runner. 이 창은 열어 둔다
node apps/runner/src/main.ts "C:/hub-test/data"

# 4. Hub. 새 창을 열어 저장소 루트에서 실행하고, 열어 둔다
node apps/hub/src/main.ts "C:/hub-test"

# 5. 확인. 또 다른 창에서
curl.exe -s http://127.0.0.1:47801/internal/ready
```

5번이 `{"ok":true}`면 된 것이다. Runner의 폴더는 운영 폴더가 아니라 그 안의 `data`다. 다르게 적으면 둘 다 떠도 `ready`가 `runner`를 문제로 알린다. `workspaceRoot`를 바꾸는 것은 나중에 실제로 쓸 Hub와 작업 공간(`C:/work/hub-workspaces`)을 함께 쓰지 않기 위해서다. 다 써 봤으면 두 창에서 Ctrl+C를 누르고, 필요 없으면 `C:/hub-test`와 `C:/hub-test-workspaces`를 지운다.

## 개발하면서 한 번에 띄우기

```powershell
node scripts/dev.mjs C:/hub-test     # 저장소 루트에서
```

Runner를 띄우고, 준비되면 Hub를 띄운다. 설정 파일이 없으면 저장소의 기본값으로 만들고 작업 폴더만 `C:/hub-test-workspaces`로 바꾼다. 주소는 `http://localhost:47801`이다. Ctrl+C를 누르면 둘 다 꺼진다. 데스크톱 앱에서는 Browser 창의 서버 목록에서 `hub`를 고르면 같은 명령이 실행된다.

DB 구조가 바뀐 뒤 Hub가 뜨지 않으면 시험용 데이터(`C:/hub-test/data`)를 지우고 다시 띄운다. 사용자도 다시 만들어야 한다. 실제 운영에는 이 명령을 쓰지 않는다. Hub를 끄면 Runner의 작업도 함께 끝나기 때문이다.

### 화면 대신 명령으로 다루기 (`scripts/dev-api.mjs`)

화면(1-5)이 생기기 전까지 시험용 Hub를 다루는 개발용 명령이다. `C:/hub`에는 쓸 수 없다. 로그인 정보를 `<폴더>/dev-login.json`에 **글자 그대로** 저장하므로 시험용 폴더에만 쓴다.

```powershell
node scripts/dev-api.mjs C:/hub-test init                                  # Hub를 끈 상태에서 한 번. 사용자나 업무가 이미 있으면 거절한다
node scripts/dev-api.mjs C:/hub-test register scripts/dev-works/doc-note   # 여기부터는 Hub를 켠 상태에서. 예시 업무를 등록한다
node scripts/dev-api.mjs C:/hub-test POST api/works/doc-note/activate
node scripts/dev-api.mjs C:/hub-test POST api/works/doc-note/runs          # 실행. 부를 때마다 새로 실행한다
node scripts/dev-api.mjs C:/hub-test GET api/snapshot                      # 세션 상태, 실행, 기다리는 승인
node scripts/dev-api.mjs C:/hub-test GET api/runs/<실행 id>                # 단계, 메시지, 사용량
node scripts/dev-api.mjs C:/hub-test POST api/approvals/<승인 id>/decision 답.json
node scripts/dev-api.mjs C:/hub-test usage doc-note                        # 업무가 쓴 토큰 전부
```

경로는 앞의 `/` 없이 적는다(Git Bash가 바꾸기 때문이다). 보낼 내용은 UTF-8 JSON 파일로 준다. 승인은 `{"verdict":"approve","artifactHash":"..."}`, 도구 승인은 `{"behavior":"allow"}`, 질문의 답은 `{"answer":"..."}`다. `usage`에 `--since 2026-12-27T09:00:00+09:00`를 붙이면 그 뒤의 것만 더한다.

### 일반 CLI의 토큰 재기 (`scripts/measure-cli.ts`)

`node scripts/measure-cli.ts <새 결과 파일>`을 띄우고, 나온 `$env:` 줄을 새 PowerShell 창에 붙여 넣은 뒤 거기서 `claude`를 연다. 끝낼 때는 세션에서 `/exit`를 먼저 하고 이 창에서 Ctrl+C를 누른다. 세션 하나마다 새로 띄운다. 비교한 결과는 [token-comparison.md](token-comparison.md)에 있다.

## 개발 환경 설치

필요한 것: Windows 11, Node.js 24.16 이상(이 PC는 LTS인 26.15.1), pnpm 12.30.1, Git(PATH의 `git`. Git for Windows 2.54.0에서 시험)

```powershell
node -v          # v24.16.0 이상
pnpm -v          # 12.30.1
pnpm install     # 저장소 루트에서
```

## 테스트

| 용도 | 명령 |
|---|---|
| 타입 검사와 전체 테스트 | `pnpm test:all` |
| 테스트 1개 | `pnpm vitest run <파일> -t "<이름>"` |

`phase0/`는 별도 npm 프로젝트라 위 명령에 포함되지 않는다.

강제 종료 시험(`apps/hub/test/e2e-crash*.test.ts`)은 업무 하나를 끝까지 실행하면서 쓰기마다 Hub를 꺼 본다. 실패하면 `n=<몇 번째 쓰기> (<마지막으로 저장한 이벤트>)`와 이유가 나온다. `e2e-runner.test.ts`, `e2e-server*.test.ts`와 `apps/runner`의 시험은 Hub, Runner, 스크립트를 실제 프로세스로 띄웠다가 끈다. `e2e-session.test.ts`는 실제 bridge도 띄우고 Claude만 흉내 낸다. 테스트는 임시 폴더만 쓰고 Claude를 부르지 않는다. 전체는 1분 안에 끝나야 한다.

## 사용자 만들기와 비밀번호 분실

로그인할 사용자는 웹이 아니라 PC에서 만든다. **Hub를 끈 상태에서**, Windows Terminal이나 PowerShell에서 직접 실행한다(파이프나 파일 리디렉션으로는 되지 않는다). 휴대폰의 인증 앱(TOTP를 지원하는 앱)이 필요하다.

```powershell
node apps/hub/src/auth/create-user.ts "C:/hub-test"           # 처음 만들기
node apps/hub/src/auth/create-user.ts "C:/hub-test" --reset   # 비밀번호나 인증 앱을 잃었을 때
```

1. 사용자 이름을 넣는다.
2. 비밀번호를 두 번 넣는다. 12자 이상 1024자 이하이며 화면에 보이지 않는다. 명령 인자로는 받지 않는다.
3. 화면에 나온 키(또는 `otpauth://` 주소)를 인증 앱에 넣는다. 다시 보여 주지 않는다. 앱의 항목 이름은 `나의 업무 자동화 구축`이다.
4. 앱에 보이는 6자리 코드를 넣는다. 맞아야 저장하고, 틀리면 아무것도 바뀌지 않는다. 다시 실행해 처음부터 하고, 앱에 방금 넣은 항목은 지운다.

`--reset`은 모든 기기의 로그인을 끊는다. 로그인 실패로 막힌 것은 Hub를 다시 켜면 풀린다. Ctrl+C를 누르면 저장하지 않고 끝난다.

## 설정 파일

Hub의 설정은 `<운영 폴더>/config/settings.yaml`이다. 저장소의 `config/settings.yaml`을 복사해 고친다. Hub는 뜰 때 한 번 읽으므로, 고친 뒤에는 Hub를 다시 띄운다.

```powershell
New-Item -ItemType Directory -Force "C:/hub-test/config"
Copy-Item config/settings.yaml "C:/hub-test/config/"
```

| 키 | 고칠 때 |
|---|---|
| `web.origins` | 이 서버를 여는 주소가 바뀔 때. 접속을 허용할 IP의 목록이 아니며 어느 IP에서 접속하든 받는다. 브라우저 주소창에 치는 그대로 `https://203.0.113.7:8443`처럼 적는다. 소문자로 적고 끝의 `/`, 경로, 기본 포트(443, 80)는 뺀다 |
| `hub.port` | 다른 프로그램이 47801을 쓸 때. Hub가 앞단의 Caddy에게서 요청을 받는 포트다. 바깥 접속은 Caddy가 HTTPS로 받을 예정이며 아직 없어서 지금은 이 PC에서만 열린다. 브라우저가 Caddy 없이 Hub를 바로 열면 `web.origins`의 포트도 같이 바꾼다. 안 바꾸면 모든 요청이 403이다 |
| `workspaceRoot` | 업무가 일하는 폴더를 다른 드라이브에 둘 때. 운영 폴더와 겹치면 안 된다 |
| `limits` | 한꺼번에 열어 둘 세션 수(`maxOpenSessions`, 6), 동시에 Claude를 쓰는 업무 수(`maxActiveSessions`, 2), 업무 하나가 동시에 쓰는 서브에이전트 수(`maxSubagentsPerWork`, 2), 지시를 받았다는 답을 기다리는 초(`ackTimeoutSec`, 120) |
| `sessions.model` | 업무 세션의 Claude 모델을 바꿀 때. 기본값은 `opus`. 이 값과 `maxSubagentsPerWork`는 세션을 다시 열어야 바뀐다 |

키의 이름이나 값이 틀리면 어느 키인지 알리고 거절한다. 값의 이유는 [interface-spec.md](interface-spec.md)의 "설정과 스크립트의 근거"에 있다.

## Runner 띄우고 끄기

스크립트를 실행하는 프로세스다. **로그인한 자기 계정의 터미널에서** 띄운다. 서비스나 "로그온 여부에 관계없이 실행"하는 예약 작업으로 띄우면, 다시 떴을 때 아직 도는 프로그램을 알아보지 못할 수 있다.

```powershell
node apps/runner/src/main.ts "C:/hub-test/data"     # 저장소 루트에서. 데이터 폴더가 없으면 만든다
```

데이터 폴더는 `<운영 폴더>/data`다. `Runner가 준비됐습니다: C:\hub-test\data`가 나오면 준비된 것이다. 이 창을 열어 둔다. 데이터 폴더마다 하나만 뜬다. 같은 폴더는 항상 같은 경로로 적는다. 링크나 다른 드라이브 문자로 적으면 다른 폴더로 보아 두 개가 뜰 수 있다.

끄기 전에 도는 작업이 있는지 다른 터미널에서 확인한다. `running`이 0이면 창에서 Ctrl+C를 누른다.

```powershell
cd apps/runner
@'
import { RunnerClient } from '@hub/hub'
console.log(await new RunnerClient({ dataDir: 'C:/hub-test/data' }).health())
'@ | node --input-type=module -
```

Ctrl+C는 작업을 기다리지 않는다. 도는 스크립트는 함께 끝나고, 그 작업의 결과는 알 수 없는 것(`unknown`)이 된다.

Runner는 `<데이터 폴더>/runner/`에 `token`(요청을 확인하는 비밀값), `runner.log`(문제 기록), `jobs/`(작업마다 기록과 출력)를 만든다. `token`은 다른 사람에게 보이지 않게 한다. 데이터 폴더를 읽을 수 있는 계정은 `token`도 읽을 수 있다.

## Hub 띄우고 끄기

```powershell
node apps/hub/src/main.ts "C:/hub-test"     # 저장소 루트에서
```

`Hub가 준비됐습니다: http://127.0.0.1:47801`이 나오면 요청을 받는다. `{`로 시작하는 줄은 기록이고 나머지는 안내다. 기록은 화면에만 나오고 파일로 남지 않는다. 비밀번호, 쿠키, 보낸 내용은 기록에 없다.

- 이 PC에서만 열린다. `curl.exe -s http://127.0.0.1:47801/internal/health`는 Hub가 답하는지, `/internal/ready`는 DB와 Runner까지 쓸 수 있는지 알려 준다.
- 운영 폴더마다 하나만 일한다. 같은 폴더로 또 띄우면 `기다립니다`라고 알리고, 앞의 Hub가 끝나면 이어받는다.
- 끌 때는 Ctrl+C를 누른다. `Hub를 껐습니다`가 나온다. 도는 스크립트는 Runner에서 계속 돌고, 다시 띄우면 결과를 받아 이어 간다. 로그인도 유지된다.
- 강제로 끈 뒤에 다시 띄우면 최대 15초 기다린다. 고장이 아니다.

## 업무 세션

`agent` 단계가 있는 업무는 Claude Code 창 하나를 쓴다. Hub는 창을 열지 않는다. 사용자가 연다.

### 준비 (PC에서 한 번)

1. Claude Code 2.1.358 이상을 설치하고 구독 계정으로 로그인한다. API 키 환경 변수(`ANTHROPIC_API_KEY`)는 두지 않는다.
2. 관리자 PowerShell(64비트)에서 채널을 허용한다. 되돌리려면 `-Remove`를 붙인다.

```powershell
powershell -ExecutionPolicy Bypass -File C:\project\auto_system\scripts\channel-policy.ps1
```

### 열기

Hub를 켜고 업무를 활성으로 만든 뒤, 보통 PowerShell 창에서 한다. Claude Code 안의 터미널에서는 하지 않는다.

```powershell
$s = "C:\project\auto_system\scripts\start-work.ps1"
powershell -ExecutionPolicy Bypass -File $s doc-note -Root C:\hub-test         # 하나. 앞의 대화가 있으면 이어서 연다
powershell -ExecutionPolicy Bypass -File $s doc-note -Root C:\hub-test -New    # 새 대화로
powershell -ExecutionPolicy Bypass -File $s -All -Root C:\hub-test             # 열려 있지 않은 활성 업무마다 새 창
```

- **폴더 신뢰:** 처음 여는 작업 폴더면 Claude Code가 믿는 폴더인지 묻는다. 창에서 직접 답해야 연결된다. 작업 폴더는 `<workspaceRoot>/<업무 id>`다.
- **연결 확인:** 열면 짧은 확인 메시지가 오가고 상태가 `connected`가 된다. 그 뒤에 지시가 온다.
- `-All`은 이미 열린 업무를 건너뛰고 `maxOpenSessions`까지만 연다.

### 쓰는 동안

- **도구를 써도 되는지 물을 때:** 터미널의 확인 창과 Hub 가운데 어느 쪽에서 답해도 된다. 먼저 한 답이 쓰인다. 터미널에서 답하면 Hub의 승인은 `PC에서 처리됨`으로 닫힌다.
- **세션이 질문할 때:** 답은 **Hub에서** 한다. 터미널에 답을 쳐도 Hub의 질문은 닫히지 않고 실행은 계속 기다린다.
- **말을 덧붙일 때:** 업무에 지시를 보내면(`POST /api/works/:id/messages`) 진행 중인 실행의 메모로 간다. 진행 중인 실행이 없으면 그 글로 **새 실행이 시작된다.** 메모를 보내기 전에 실행이 끝나도 다음 실행의 요청이 된다. 실행이 취소되거나 실패했으면 전하지 못했다고 표시된다.
- **터미널에 직접 시킨 일**은 실행으로 기록되지 않는다. 쓴 토큰도 실행 상세에 나오지 않는다.
- **취소:** 세션이 멈추라는 말을 받을 때까지 새 도구를 쓰지 못한다. 이미 돌던 명령은 끝까지 갈 수 있다.
- **구독 한도:** 실행이 `waiting_limit`이 된다. 한도가 풀리면 이어서 진행(`POST /api/runs/:id/resume`)한다.

### 닫고 다시 열기

`/exit`, Ctrl+C, 창 닫기 모두 된다. 진행 중이던 실행은 `waiting_session`으로 기다리고, 같은 명령으로 다시 열면 하던 일을 이어 간다. `/clear`는 대화를 비우지만 연결은 그대로이고, 하던 단계는 다시 안내받아 이어 간다.

세션의 설정(모델, 지침, 권한)을 고쳤거나 업무의 `restart_required`가 켜졌으면 창을 닫고 다시 연다. 업무를 보관하거나 휴지통에 넣었다가 다시 켰을 때도 전에 연 창은 쓸 수 없으므로 닫고 다시 연다.

## 문제 해결

| 증상 | 해결 |
|---|---|
| 새 터미널에서 `pnpm`을 찾지 못함 | `%APPDATA%\npm`이 PATH에 있는지 확인한다 |
| `이 데이터 폴더의 Runner가 이미 떠 있습니다` | 먼저 띄운 Runner를 그대로 쓰거나, 그것을 끄고 다시 띄운다 |
| `Runner를 시작할 수 없습니다: ...` | 이유를 고치고 다시 띄운다. 같은 이유가 `<데이터 폴더>/runner/runner.log`에도 있다 |
| `.ps1` 스크립트의 한글이 깨지거나 구문 오류가 남 | 파일을 "UTF-8(BOM)"으로 저장한다. 이유는 [interface-spec.md](interface-spec.md)의 `.ps1` 항목에 있다 |
| `Hub가 이 운영 폴더를 쓰고 있습니다` | Hub를 끄고 다시 실행한다. Hub나 명령 창을 강제로 닫은 직후라면 15초 뒤에 다시 한다 |
| `Hub를 시작할 수 없습니다: ...settings.yaml...` | 적힌 키를 고친다. 파일이 없다고 하면 저장소의 `config/settings.yaml`을 복사한다 |
| `포트 47801을 열 수 없습니다` | 그 포트를 쓰는 프로그램을 끄거나 `hub.port`를 바꾼다. 바꾸면 `web.origins`도 확인한다 |
| `/internal/ready`가 `runner`를 문제로 알림 | Runner를 띄운다. 떠 있으면 폴더를 `<운영 폴더>/data`로 적었는지 본다. Hub를 다시 띄울 필요는 없다 |
| `다른 Hub가 이 운영 폴더를 쓰고 있어 끝날 때까지 기다립니다`가 계속됨 | 먼저 띄운 Hub를 그대로 쓰거나 끈다. 사용자 만들기 명령이 열려 있어도 기다린다 |
| `Hub를 끝냅니다. ...lease를 잃었습니다` | 절전이나 멈춤 사이에 다른 Hub가 이어받았다. 남은 Hub를 쓴다. 없으면 다시 띄운다 |
| 이벤트 `works.git_failed`에 `index.lock`과 `File exists`가 나옴 | 커밋하던 git이 강제로 꺼져 남은 잠금이다. Hub는 30초가 지난 잠금을 지우고 한 번 다시 한다. 이 이벤트는 그래도 실패했을 때 남으며, 다음 저장이나 Hub를 다시 띄울 때 또 시도한다. 계속 나오면 `<운영 폴더>/works`를 쓰는 다른 git 프로그램을 끄고, Hub를 끈 뒤 `works/.git/index.lock`을 지우고 다시 띄운다. 업무 저장은 그동안에도 된다 |
| 시험용 운영 폴더에서 `이미 적용한 마이그레이션 파일이 바뀌었습니다: 0001_init.sql` | 1-6에서 처음 배포할 때까지는 DB 구조를 바꿀 수 있다. 시험용이면 `<운영 폴더>/data`를 지우고 사용자부터 다시 만든다 |
| `Hub를 10초 안에 닫지 못해 그대로 끝냅니다` | 다시 띄우면 이어서 한다 |
| `터미널(Windows Terminal, PowerShell)에서 직접 실행하세요` | 파이프나 리디렉션 없이 Windows Terminal이나 PowerShell에서 실행한다 |
| `DB가 없습니다`(`--reset`) | 운영 폴더 경로를 확인한다 |
| 인증 앱의 코드가 계속 틀림 | PC와 휴대폰의 시각이 자동 설정인지 확인한다. 30초가 넘게 다르면 맞지 않는다 |
| 시험이나 Hub가 가끔 아무 말 없이 꺼짐(종료 코드 `3221226505`) | `node -v`를 확인한다. Windows에서 Node.js 24.0~24.15가 TCP 연결을 많이 열 때 꺼지는 문제다(https://github.com/nodejs/node/issues/63620 ). 24.16.0 이상으로 올린다. 이 PC에서는 26.15.1로 올린 뒤 40번 중 한 번도 나지 않았다 |
| `ERR_PNPM_IGNORED_BUILDS` | 의존성의 빌드 스크립트가 막힌 것이다. 필요한 패키지인지 확인한 뒤 `pnpm-workspace.yaml`의 `allowBuilds`에 적는다 |
| 세션이 열렸는데 상태가 `no_channel`(채널 미등록) | 지시가 세션에 가지 않는 것이다. 연결하고 약 2분 뒤에 나온다. ① `C:\Program Files\ClaudeCode\managed-settings.json`이 있는지 보고 없으면 `channel-policy.ps1`을 다시 실행한다. ② 구독 계정으로 로그인했는지 본다. ③ 창을 닫고 다시 연다. 세션이 긴 일을 하느라 답이 늦은 것이면 5분마다 다시 확인해 스스로 풀린다 |
| 창을 열었는데 상태가 계속 `offline` | 창에 폴더 신뢰를 묻는 화면이 떠 있는지 본다. 답하기 전에는 연결되지 않는다. 떠 있지 않으면 `bridge.log`를 본다 |
| 세션이 `이 창을 연 뒤에 업무의 토큰이 바뀌어...`라고 하거나 `bridge.log`에 `window_outdated`가 있음 | 그 창은 다시 연결되지 않는다. 창을 닫고 `start-work.ps1`로 다시 연다. 앞의 대화와 하던 일은 이어진다 |
| `이 업무를 연 창이 이미 있습니다` | 다른 창에서 그 업무를 열고 있다. 폴더 신뢰를 묻는 창이 있는지 본다 |
| `이 업무의 세션이 이미 열려 있습니다` | 열린 창을 쓴다. Hub를 방금 다시 켰으면 10초 뒤에 다시 한다 |
| `Hub가 127.0.0.1:47801에서 답하지 않습니다` | Hub를 먼저 띄운다. `-Root`가 맞는지도 본다 |
| `업무 토큰을 읽을 수 없습니다` | 업무 id가 맞는지, 업무를 켰는지, `agent` 단계가 있는지 본다 |
| `... 환경 변수가 있습니다` | 그 변수를 지우고 새 창에서 다시 한다. 값이 0이어도 지운다. 시스템의 환경 변수에 있으면 거기서도 지운다 |
| `더 열 수 없습니다` 또는 `열린 세션이 6개라` | 다른 세션을 닫거나 `limits.maxOpenSessions`를 늘리고 Hub를 다시 띄운다 |
| 이어서 열 대화가 없다며 끝남 | `-New`를 붙여 연다 |
| `토큰이 없거나 맞지 않는 업무가 ...` | Hub의 기록에서 어느 업무인지 보고 Hub를 다시 켠다 |
| 실행이 `waiting_session`에 머묾 | 세션이 `connected`가 아니다. 창을 연다. 열려 있으면 위의 `no_channel`을 본다 |
| 세션에서 `WebFetch` 도구를 쓸 수 없다고 함 | 정상이다. 메인은 내장 `web-fetch` 서브에이전트로 웹 페이지를 읽는다 |

세션의 기록은 `<운영 폴더>/.run/<업무 id>/`의 `bridge.log`(연결)와 `session-hook.log`(창을 열고 닫은 것을 Hub에 알리지 못한 이유)에 있다. 그 폴더의 `*.token`은 다른 사람에게 보이지 않게 한다.

## 설정과 스크립트의 근거

업무 세션의 명령(`start-work.ps1`, `channel-policy.ps1`)과 설정의 근거는 [interface-spec.md](interface-spec.md)의 "설정과 스크립트의 근거"에 있다. 아래는 개발 환경의 근거다.

확인 날짜: 2026-12-25. `apps/runner`를 더한 항목(package.json의 `type: module`, `scripts.typecheck`, tsconfig.json의 `extends`와 `include`)과 Runner를 더한 두 항목(`@hub/hub`, `.ts` 직접 실행)은 2026-12-26에 다시 확인했다.

이 설정들은 저장소의 파일만 바꾼다. 레지스트리, 작업 스케줄러, 권한은 건드리지 않는다. `pnpm install`은 `node_modules/`, `pnpm-lock.yaml`, `%LOCALAPPDATA%\pnpm\store`를 만든다. 되돌리려면 `node_modules/`를 지우고 lockfile은 Git으로 되돌린다(pnpm store는 다른 프로젝트와 함께 쓰므로 그대로 둔다).

| 내용 (파일, 키와 값) | 되돌리는 방법 | 이유, 없을 때, 부작용 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|---|
| package.json `type: module` (루트, `packages/protocol`, `apps/hub`, `apps/runner`) | 줄을 지운다 | `.js` 파일과 `.ts` 원본을 ESM으로 다룸. 지우면 `import` 문이 CommonJS로 해석되어 타입 검사와 실행이 달라진다. 부작용: `require`를 쓸 수 없다 | https://nodejs.org/api/packages.html | 가장 가까운 `package.json`의 `type`이 `module`이면 `.js` 파일을 ES 모듈로 읽는다 |
| package.json `private: true` (위 네 파일) | 줄을 지운다 | 실수로 npm에 게시하지 않게 함. 지우면 게시할 수 있게 된다. 부작용: 게시할 수 없다 | https://docs.npmjs.com/cli/v11/configuring-npm/package-json | `private: true`는 실수로 게시되는 것을 막는다 |
| package.json `packageManager: pnpm@12.30.1` (루트) | 줄을 지운다 | 설치 결과가 PC마다 달라지지 않게 함. 지우면 각 PC의 pnpm 버전을 그대로 쓴다. 부작용: 버전이 다르면 pnpm이 적힌 버전을 내려받아 실행한다 | https://pnpm.io/package_json | 정확한 버전을 적으면 다른 버전의 pnpm으로 실행할 때 적힌 버전으로 바꿔 실행한다 |
| package.json `engines.node: >=24.16` (루트) | 줄을 지운다 | Windows에서 Node.js 24.15.0은 밖으로 TCP 연결을 많이 여는 프로세스가 가끔 아무 말 없이 꺼진다(종료 코드 3221226505). 직접 시험: 24.15.0에서는 `api-events.test.ts`가 108번 중 10번쯤 꺼졌고 26.15.1에서는 40번 중 0번이다. 비밀번호 해시의 `crypto.argon2`(24.7.0에 추가)도 포함한다. 이 PC는 LTS인 26.15.1을 쓰지만 26을 요구하지는 않는다. 없으면 낮은 버전에서 설치해도 알려 주지 않는다. 부작용: `engineStrict`를 켜지 않았으므로 낮은 버전에서는 설치를 막지 않고 경고만 한다. 확인 2026-12-26 | https://github.com/nodejs/node/issues/63620 , https://github.com/nodejs/node/pull/62561 , https://nodejs.org/docs/latest-v24.x/api/crypto.html#cryptoargon2algorithm-parameters-callback , https://pnpm.io/package_json | 짧은 TCP 연결을 많이 열면 24.0~24.15의 Windows에서 프로세스가 꺼지고 24.16.0에서는 나지 않는다. 고친 변경은 Windows 버전을 읽는 구조체를 초기화하며 v24.x에도 들어갔다. `engineStrict`가 꺼져 있으면 `engines.node`가 맞지 않을 때 경고만 한다 |
| `packages/protocol`과 `apps/hub`의 package.json `exports: ./src/index.ts` | 줄을 지운다 | 빌드 없이 원본을 다른 패키지가 가져다 쓰게 함. 지우면 `@hub/protocol`, `@hub/hub`를 이름으로 가져올 수 없다. 부작용: `exports`에 없는 파일은 가져올 수 없고, TypeScript를 해석하는 도구(Vitest 등)가 필요하다 | https://nodejs.org/api/packages.html | `exports`는 패키지의 진입점을 정하며 `main`보다 우선한다 |
| `apps/runner`의 package.json `devDependencies`의 `@hub/hub: workspace:*` | 줄을 지우고 `pnpm install` | Runner의 테스트가 실제 `RunnerClient`로 요청함(실행에는 쓰지 않음). 지우면 `server-start.test.ts`와 `server.test.ts`가 실패한다. 부작용: Hub가 Runner 패키지에 의존하면 순환이 되므로, Hub는 `main.ts`를 경로로 띄운다 | https://pnpm.io/workspaces | `workspace:`로 적으면 작업 공간의 패키지만 쓰고, 없으면 설치가 실패한다. 순환 의존성이 있으면 경고하고 스크립트의 실행 순서를 보장하지 않는다 |
| Hub와 Runner를 빌드 없이 `node apps/hub/src/main.ts`, `node apps/runner/src/main.ts`로 실행 | 빌드 단계를 만들고 결과 파일을 실행한다 | 원본과 실행 파일이 어긋나지 않음(자체 결정). 부작용: `enum`처럼 JavaScript를 만들어야 하는 문법을 쓸 수 없고, 실행할 때 타입을 검사하지 않는다 | https://nodejs.org/docs/latest-v24.x/api/typescript.html#type-stripping | Node.js는 지울 수 있는 타입 문법만 쓴 `.ts` 파일을 그대로 실행하며 타입은 검사하지 않는다. v24.12.0부터 안정 기능이다 |
| `pnpm-workspace.yaml`의 `packages: apps/*, packages/*` | 항목을 지우고 `pnpm install` | `phase0/`를 작업 공간 밖에 둠. 지우면 루트 패키지만 작업 공간에 들어가 `@hub/*`의 의존성이 설치되지 않는다. 부작용: 다른 위치의 패키지는 직접 추가해야 한다 | https://pnpm.io/pnpm-workspace_yaml | 이 파일이 작업 공간의 루트를 정하고 `packages`로 포함할 폴더를 고른다. 생략하면 루트 패키지만 포함한다 |
| `pnpm-workspace.yaml`의 `allowBuilds: better-sqlite3: true` | 항목을 지우고 `pnpm install` | 빌드 스크립트 허용은 이것만 함. 13.2.0은 미리 빌드한 파일이 들어 있어 없어도 동작한다(직접 시험). 빌드가 필요한 버전에서 없으면 설치가 실패한다. 부작용: 허용한 패키지의 스크립트는 내 PC에서 실행된다 | https://pnpm.io/settings/build#allowbuilds , https://github.com/WiseLibs/better-sqlite3 | `allowBuilds`는 빌드 스크립트 실행을 허용하거나 막는 목록이고, `strictDepBuilds`(기본값 true)면 검토하지 않은 스크립트가 있을 때 설치가 실패한다. better-sqlite3는 주요 플랫폼용 빌드 파일을 제공한다 |
| 루트 `scripts.typecheck: pnpm -r typecheck`, `packages/protocol`, `apps/hub`, `apps/runner`의 `scripts.typecheck: tsc --noEmit` | 줄을 지운다. 파일을 만들거나 바꾸지 않으므로 되돌릴 결과물은 없다 | 패키지마다 타입만 검사함. 지우면 타입 오류가 테스트에서 드러나지 않는다. 부작용: `typecheck` 스크립트가 없는 패키지는 검사하지 않고 넘어간다 | https://pnpm.io/cli/recursive , https://www.typescriptlang.org/tsconfig/noEmit.html | `-r`은 작업 공간의 각 패키지에서 명령을 실행한다. `noEmit`은 결과 파일을 만들지 않는다 |
| 루트 `scripts.test:all: pnpm -r typecheck && vitest run` | 줄을 지운다. 파일을 바꾸지 않는다 | 타입 검사와 테스트를 한 번에 실행. 없으면 두 명령을 따로 실행해야 한다. 부작용: 타입 검사가 실패하면 테스트를 실행하지 않는다 | https://pnpm.io/cli/recursive | `-r`은 작업 공간의 각 패키지에서 명령을 실행한다 |
| `tsconfig.base.json` `target: es2024` | 줄을 지우면 기본값(es2026) | Node.js 24를 대상으로 언어 수준을 고정(자체 결정). 지우면 TypeScript를 올릴 때 기준이 함께 바뀐다. 부작용: 더 새 문법은 낮춰서 해석한다 | https://www.typescriptlang.org/tsconfig/target.html | `target`은 낮춰서 변환할 JS 기능을 정한다. TypeScript 7.1의 기본값은 es2026이다 |
| `lib: ["es2024"]` | 줄을 지우면 `target`에 맞춘 기본 목록(브라우저 타입 포함) | 서버 코드에서 `document` 같은 브라우저 API를 타입 오류로 잡음. 부작용: 브라우저 패키지를 만들면 `dom`을 따로 더해야 한다 | https://www.typescriptlang.org/tsconfig/lib.html | 기본으로 JS 내장 API와 브라우저 타입이 포함되며, 브라우저에서 실행하지 않으면 `lib`로 바꿀 수 있다 |
| `module: nodenext` | 줄을 지우면 기본값을 쓴다 | Node.js의 ESM 규칙대로 해석. 지우면 실제 실행 방식과 타입 검사가 어긋날 수 있다. 부작용: 상대 경로 import에 확장자를 적어야 한다 | https://www.typescriptlang.org/tsconfig/module.html | Node.js의 ESM 지원에 맞춰 파일 확장자와 `type` 값에 따라 모듈 형식을 정한다 |
| `strict: true` | `false`로 바꾼다 | `null` 확인 같은 엄격한 검사를 켬. TypeScript 6.0부터 기본값이지만 의도를 적어 둠. 끄면 검사가 느슨해진다. 부작용: TypeScript를 올리면 새 오류가 생길 수 있다 | https://www.typescriptlang.org/tsconfig/strict.html | `strict`는 엄격 검사 모음을 켜며 6.0부터 기본으로 켜져 있다 |
| `noUncheckedIndexedAccess: true` | 줄을 지운다 | 없는 항목 접근을 타입 검사에서 잡음. 지우면 `undefined`일 수 있는 값을 그냥 쓰게 된다. 부작용: 확인 코드가 늘어난다 | https://www.typescriptlang.org/tsconfig/noUncheckedIndexedAccess.html | 선언하지 않은 항목의 타입에 `undefined`를 더한다 |
| `verbatimModuleSyntax: true` | 줄을 지운다 | 타입 전용 import를 드러냄. 지우면 TypeScript가 import를 임의로 생략한다. 부작용: 타입은 `import type`으로 적어야 한다 | https://www.typescriptlang.org/tsconfig/verbatimModuleSyntax.html | TypeScript의 import 생략 동작 대신, 적은 대로 남기거나 지운다 |
| `isolatedModules: true` | 줄을 지운다 | 파일 하나씩 변환하는 도구(Vitest)가 잘못 해석할 코드를 경고로 잡음. 지우면 타입 검사는 통과하고 실행에서 다를 수 있다. 부작용: 타입 다시 내보내기는 `export type`을 써야 한다 | https://www.typescriptlang.org/tsconfig/isolatedModules.html | 파일 단위 변환으로 올바르게 해석할 수 없는 코드를 경고한다. 코드 동작은 바꾸지 않는다 |
| `allowImportingTsExtensions: true`, `noEmit: true` | 두 줄을 지우고 import의 `.ts` 확장자를 바꾼다 | 패키지를 빌드 없이 TypeScript 원본으로 씀. 지우면 `.ts` import가 타입 오류다. 부작용: `tsc`가 JavaScript를 만들지 않는다 | https://www.typescriptlang.org/tsconfig/allowImportingTsExtensions.html , https://www.typescriptlang.org/tsconfig/noEmit.html | `.ts` 확장자 import를 허용하며 `noEmit`이나 `emitDeclarationOnly`일 때만 쓸 수 있다. `noEmit`은 결과 파일을 만들지 않는다 |
| `skipLibCheck: true` | `false`로 바꾼다 | 의존성의 `.d.ts`까지 검사하지 않아 검사 시간을 줄이고 외부 타입 충돌에 막히지 않음. 끄면 느려지고 의존성 타입 오류로 실패할 수 있다. 부작용: 선언 파일의 오류를 놓칠 수 있다 | https://www.typescriptlang.org/tsconfig/skipLibCheck.html | 선언 파일의 타입 검사를 건너뛴다. 시간을 아끼는 대신 타입 정확도가 낮아진다 |
| `types: ["node"]` | 줄을 지우면 기본값(`[]`) | Node.js 전역 타입(`process` 등)을 씀. 지우면 7.x 기본값이 빈 목록이라 `node` 전역이 타입 오류가 된다. 부작용: 다른 `@types` 전역은 목록에 더해야 한다 | https://www.typescriptlang.org/tsconfig/types.html | 6.0부터 `types`의 기본값은 `[]`이고, 적으면 그 패키지만 전역에 포함한다 |
| `packages/protocol`, `apps/hub`, `apps/runner`의 tsconfig.json `extends`, `include: ["src", "test"]` | 파일을 지운다 | 공통 설정을 이어받고 원본과 테스트를 검사함. 지우면 `typecheck`가 설정을 찾지 못한다. 부작용: 두 폴더 밖의 파일은 검사하지 않는다(다른 파일이 가져오는 것은 제외) | https://www.typescriptlang.org/tsconfig/extends.html , https://www.typescriptlang.org/tsconfig/#include | `extends`는 다른 설정 파일을 먼저 읽고 덮어쓴다. `include`는 `tsconfig.json` 위치를 기준으로 검사할 파일 패턴을 정한다 |
| `.gitattributes`의 `* text=auto eol=lf` | 파일을 지운다. 그 뒤 새로 꺼내는 파일은 PC의 `core.autocrlf`를 따른다 | 저장소의 글자 파일을 어느 PC에서나 LF로 꺼냄. 없으면 `core.autocrlf=true`인 PC에서 CRLF로 꺼내져 예시 파일을 글자로 비교하는 테스트가 실패한다. 부작용: CRLF가 필요한 파일이 생기면 따로 적어야 한다. 이미 꺼낸 파일의 줄 끝은 다시 꺼낼 때까지 그대로다 | https://git-scm.com/docs/gitattributes#_text , https://git-scm.com/docs/gitattributes#_eol | `text=auto`면 Git이 글자 파일인지 판단해 저장소에는 LF로 넣는다. `eol=lf`면 꺼낼 때 작업 폴더에도 LF를 쓰며, `core.autocrlf`보다 우선한다 |
| `.claude/launch.json`의 `hub`: `node scripts/dev.mjs C:/hub-test`, `port: 47801`, `autoPort: false` | 파일을 지운다 | 데스크톱 앱에서 Hub를 띄워 화면을 확인함. 없으면 터미널에서 직접 띄워야 한다. 포트를 바꾸면 `web.origins`와 달라져 요청이 403이므로 빈 포트를 고르지 않게 했다. 부작용: 47801을 이미 쓰고 있으면 뜨지 않는다. 확인 2026-12-27 | https://code.claude.com/docs/en/desktop#configure-preview-servers | `runtimeExecutable`과 `runtimeArgs`가 실행할 명령, `port`가 여는 포트다. `autoPort`가 `false`면 포트가 겹칠 때 오류로 알린다 |
| `scripts/dev.mjs <시험용 운영 폴더>` | 파일을 지운다. 만든 폴더(`C:/hub-test`)도 지운다 | Hub는 Runner가 있어야 준비되고 `launch.json`은 항목마다 명령 하나만 실행하므로 둘을 묶음(자체 결정). 없으면 창 두 개에서 따로 띄운다. 만드는 것: 설정 파일이 없을 때 `config/settings.yaml`. 부작용: 하나가 끝나면 다른 것도 끈다 | 공식 문서에 없음 | 직접 시험(2026-12-27): 둘이 차례로 준비됐고, 끈 뒤 남은 프로세스가 없었다 |
| `scripts/dev-api.mjs <시험용 운영 폴더> ...` | 파일을 지운다. 만든 것은 시험용 폴더와 함께 지운다 | 화면이 없는 동안 로그인이 필요한 API를 명령으로 부름(자체 결정). 없으면 로그인과 헤더를 손으로 맞춰야 한다. 만드는 것: `dev-test-folder`(표시), `dev-login.json`(비밀번호와 인증 앱의 비밀값), DB의 사용자, `dev-results/`. 표시가 없는 폴더와 `C:/hub`는 거절한다. 부작용: 로그인 정보가 글자 그대로 남는다 | 공식 문서에 없음 | 자체 결정. `apps/hub/test/dev-api.test.ts`가 검사한다 |
| `scripts/measure-cli.ts <결과 파일>`과 그것이 알려 주는 `CLAUDE_CODE_ENABLE_TELEMETRY`, `OTEL_*` | 창을 닫으면 환경 변수가 사라진다. 결과 파일을 지운다 | 업무 세션과 일반 CLI의 토큰을 같은 방법으로 비교함. 이 PC의 포트 하나를 열고 합계만 파일에 쓴다. 부작용: 그 창의 다른 수집기 설정을 덮는다. 확인 2026-12-27 | https://code.claude.com/docs/en/monitoring-usage | 환경 변수로 켜고 받을 주소를 정한다. API 요청마다 토큰 수를 이벤트로 보내며 지시문은 기본으로 넣지 않는다 |
| `vitest.config.ts`의 `include: {apps,packages}/*/test/**/*.test.ts` | 파일을 지운다 | `phase0/`를 제외함. 지우면 Vitest 기본 패턴으로 저장소 전체에서 테스트를 찾는다. 부작용: `test/` 밖의 테스트 파일은 실행되지 않는다 | https://vitest.dev/config/include | 테스트 파일로 볼 경로 패턴을 정한다 |

### 사용자 만들기 명령 (`apps/hub/src/auth/create-user.ts`)

확인 날짜: 2026-12-26. 만드는 것은 `<운영 폴더>/data/hub.db`(없으면 폴더까지)와 그 안의 사용자다. 마이그레이션을 적용하고 `leases` 행을 쓴다. 레지스트리, 작업 스케줄러, 권한은 바꾸지 않는다. 처음 만든 것을 되돌리려면 `data/` 폴더를 지운다(다른 기록이 없을 때만). 비밀번호를 다시 정한 것은 되돌릴 수 없다. 해시 값의 근거는 [functional-spec.md](functional-spec.md)에 있다.

| 내용 | 이유, 없을 때, 부작용 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|
| Hub의 lease를 10초로 얻고 3초마다 갱신, 끝나면 바로 만료 (자체 결정) | Hub가 떠 있는 동안 DB를 바꾸지 않고, 끝나면 Hub가 기다리지 않는다. 부작용: 강제로 끄면 Hub가 최대 10초 기다린다 | 공식 문서에 없음 | 직접 시험: `apps/hub/test/create-user.test.ts` |
| `readline`의 `terminal: true`, 출력을 가린 스트림으로 넘김, `historySize: 0` | 비밀번호를 화면에 보이지 않게 받는다. 이력을 남기면 다음 질문에서 위쪽 화살표로 비밀번호가 나온다. 부작용: 질문 사이에 미리 친 글자는 버려진다 | https://nodejs.org/docs/latest-v24.x/api/readline.html#readlinepromisescreateinterfaceoptions | `historySize`를 0으로 하면 이력을 끈다. `terminal`이 참이면 TTY처럼 다룬다 |
| `SIGINT`, `SIGTERM`, `SIGHUP`, `SIGBREAK`를 받으면 lease를 만료시키고 끝냄 | 창을 닫거나 Ctrl+C를 눌러도 lease가 남지 않는다 | https://nodejs.org/docs/latest-v24.x/api/process.html#signal-events | Windows에서 콘솔 창을 닫으면 `SIGHUP`, Ctrl+Break는 `SIGBREAK`가 온다. `SIGHUP` 뒤에는 Windows가 곧 프로세스를 끝낸다 |
| 입력과 출력이 터미널이 아니면 거절 (자체 결정) | 답을 기다리며 멈추지 않고, 비밀값이 파일에 남지 않는다 | https://nodejs.org/docs/latest-v24.x/api/tty.html | 터미널에 붙어 있으면 표준 입출력이 TTY 스트림이 되며 `process.stdout.isTTY`가 참인지로 확인한다 |

