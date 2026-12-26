# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 현재 상태

'나의 업무 자동화 구축'(Windows PC 1대, 사용자 1명) 프로젝트의 저장소다. 지금은 엔진, 로그인, API, 실시간 이벤트를 묶은 Hub 프로세스(`apps/hub`)와 스크립트를 실행하는 Runner 프로세스(`apps/runner`), Claude 세션을 Hub에 잇는 bridge와 세션을 여는 명령(`apps/bridge`)까지 있고, 웹과 Supervisor는 아직 없다. `agent` 단계는 사용자가 PC에서 연 세션이 한다. 설계의 기준 문서는 [ARCHITECTURE.md](ARCHITECTURE.md)이며, 이 파일과 다르면 그 문서가 맞다. 작업하는 부분의 장(章)을 먼저 읽는다.

- `[확정]`은 바꾸지 않는다. `[기본값]`을 바꾸려면 이유를 먼저 설명한다. `[검증]`은 0단계에서 실제로 확인한다.
- 유료 서비스와 유료 MCP는 추가하지 않는다.

## 구현 순서 (18장)

각 단계의 완료 기준을 통과한 뒤에만 다음으로 넘어간다. 0단계는 끝났다([결과](doc/phase0-results.md)). 지금 해야 할 단계는 **1단계**이며 [doc/plans/phase1-roadmap.md](doc/plans/phase1-roadmap.md)의 순서대로 한다. 1-1(엔진), 1-2(Runner), 1-3(Hub 서버), 1-4(세션 연결)를 마쳤고 다음은 1-5(웹)다. 단계를 마치면 이 줄을 고친다.

0. 통신 검증 (버릴 코드). 시작 전에 Channels, hooks, 서브에이전트, CLI 공식 문서를 다시 확인하고 달라진 점을 알린다. 결과를 `doc/phase0-results.md`에 남기고 사용자 확인을 받는다. **(필수)** 항목이 하나라도 실패하면 멈추고 알린다.
1. 엔진, 수동 실행. Supervisor, Runner, Caddy, lease, 추가 전용 마이그레이션도 이때 만든다.
2. 개발 업무(bare 저장소, 병합)
3. 자동 실행(트리거, 자동화 수준)
4. 휴대폰 웹, 알림(웹 화면, 웹훅)
5. 자기 수정, 무중단 배포
6. 업무 간 협업
7. 업무 설계, 안정화

추가 개발 영역(선택): Discord와 카카오톡 봇. 사용자가 요청할 때만 만든다.

4단계까지는 직접 배포하고, 5단계부터는 시스템 안의 '시스템 개선' 업무로 옮긴다. 확인 창처럼 사용자가 PC에서 해야 하는 일은 멈추고 요청한다.

## 명령

TypeScript, Node.js LTS, pnpm workspace, Vitest, Playwright를 쓴다(17장). 준비는 Node.js 24.16 이상과 pnpm을 설치한 뒤 `pnpm install`이다.

| 용도 | 명령 |
|---|---|
| 전체 테스트 (`automation-hub`의 `testCommand`) | `pnpm test:all` |
| 테스트 1개 (Vitest 표준) | `pnpm vitest run <파일> -t "<이름>"` |
| 타입 검사만 | `pnpm typecheck` |
| 사용자 만들기 (Hub를 끈 상태, 터미널에서 직접) | `node apps/hub/src/auth/create-user.ts <운영 폴더>` (`--reset`) |
| Runner 띄우기 | `node apps/runner/src/main.ts <운영 폴더>/data` |
| Runner와 Hub를 함께 띄우기 (개발용. `.claude/launch.json`의 `hub`와 같음) | `node scripts/dev.mjs C:/hub-test` |
| Hub 띄우기 | `node apps/hub/src/main.ts <운영 폴더>` |
| 업무 세션 열기 (사용자가 보통 PowerShell 창에서) | `scripts/start-work.ps1 <workId> -Root <운영 폴더>` (`-New`), `scripts/start-work.ps1 -All -Root <운영 폴더>` |
| 채널 허용 (관리자 PowerShell, PC에서 한 번) | `scripts/channel-policy.ps1` (`-Remove`) |
| 화면 없이 시험용 Hub 다루기 (개발용) | `node scripts/dev-api.mjs C:/hub-test <init\|register\|METHOD\|usage> ...` |
| 일반 CLI의 토큰 재기 | `node scripts/measure-cli.ts <결과 파일>` |

아래는 아직 없다. 설계가 정한 이름이므로 만들 때 따르고, 만들면 위 표로 옮긴다.

| 용도 | 명령 |
|---|---|
| 초기 설치, 프로젝트 등록 | `scripts/init.ps1`, `scripts/init-project.ps1` |
| 운영 시작 | `scripts/start-supervisor.ps1` |
| 배포, 상태, 되돌리기 | `hubctl deploy <커밋>`, `hubctl status`, `hubctl rollback` |

## 구조

중심 모델은 **업무**와 **실행**이다. 업무 유형(`types/<type>/`)은 설정 묶음일 뿐이며, 개발도 유형 중 하나다. **엔진에 유형별 분기를 넣지 않는다.**

프로세스는 서로 수명이 다르게 나뉜다(3장, 16장).

- **Supervisor** (`apps/supervisor`, `hubctl` 포함): Caddy, Hub, Runner의 시작과 감시, Hub 버전 전환과 되돌리기. 자동 배포 대상이 아니다.
- **Hub** (`apps/hub`): API, 트리거, 실행 엔진, 승인, 외부 반영, 알림, SQLite. 버전을 바꿔 끼울 수 있어야 한다.
- **Runner** (`apps/runner`): 스크립트와 테스트 프로세스. Hub가 죽거나 바뀌어도 작업이 유지된다.
- **Claude 세션**: 업무 1개 = 세션 1개. 사용자가 PC에서 띄우며, **bridge** (`apps/bridge`, stdio MCP + Channels)가 Hub로 WebSocket을 맺는다. 작업을 직접 할지 `work-*` 서브에이전트에 맡길지는 세션이 정한다.
- `packages/protocol`: 위 프로세스들과 웹이 공유하는 zod 스키마와 타입.

소스 저장소와 운영 폴더(`C:/hub/`, 16.2)는 완전히 분리한다. 업무 정의, 설정, `.run/`의 기준은 운영 폴더이고, 소스의 `works/`, `config/`는 초기값이다.

## 깨면 안 되는 규칙

- 외부 반영(메일, 원본 수정, 병합, 배포)은 승인 규칙을 거쳐 **Hub만** 실행한다. `effects`의 고유 키로 한 번만 실행하고, 결과를 알 수 없는 되돌릴 수 없는 동작은 `needs_check`로 둔다.
- 승인은 보여 준 산출물의 해시에 묶인다. 채팅이나 다른 업무의 메시지는 승인이 아니다.
- 상태 전이는 함수 하나에서만 처리하고, 상태 변경과 이벤트 기록은 한 트랜잭션이다.
- 실행되지 않았거나 실패한 것이 정상으로 보이면 안 된다.
- DB 마이그레이션은 추가만 한다. 직전 버전의 Hub가 같은 DB에서 동작해야 한다(16.4).
- `script`/`check`는 등록된 파일과 명령만 실행한다. 명령은 인자 배열이며 셸 문자열로 합치지 않는다. Windows의 `.cmd`는 `shell: true` 없이 `cmd.exe /d /v:off /s /c`로 인자를 큰따옴표로 감싸 실행하고, 감쌀 수 없는 글자가 있으면 거부한다(7장).
- 세션 통신은 `SessionTransport` 뒤에 둔다. 테스트는 `FakeTransport`를 써서 구독 한도를 쓰지 않는다. 필수 자동 테스트 목록은 18장 끝에 있다.
- bridge의 stdout은 MCP 전용이다. MCP SDK 버전은 고정한다(9.2).
- `claude -p`, 터미널 키 입력 흉내, `bypassPermissions`는 쓰지 않는다.

## 개발 문서 (`doc/`)

개발하거나 수정할 때마다 `doc/`의 문서를 실제 코드와 맞는 최신 상태로 고치고, **코드와 같은 커밋에 넣는다.** 문서가 최신이 아니면 작업이 끝난 것이 아니다.

| 파일 | 내용 |
|---|---|
| `doc/interface-diagram.md` | 인터페이스 다이어그램. 프로세스, 모듈, 외부 시스템 사이의 연결과 호출 순서 (Mermaid) |
| `doc/interface-spec.md` | 인터페이스 정의서. API, WebSocket, bridge 도구, hook, IPC별 요청, 응답, 오류, 인증 |
| `doc/functional-spec.md` | 기능 정의서. 기능별 목적, 입력, 처리, 출력, 예외, 권한 |
| `doc/process-spec.md` | 프로세스 정의서. 업무 흐름, 상태 전이, 승인, 배포, 장애 복구 절차 |
| `doc/user-manual.md` | 사용 매뉴얼. 설치, 설정, 화면별 사용법, 문제 해결 |

- 문서를 고치기 전에 기존 버전을 `doc/old/<파일명>_<YYYY-MM-DD>.md`로 복사한다. 같은 이름이 있으면 `_2`, `_3`을 붙인다. `doc/`에는 최신 버전만 둔다.
- 작업 1건에 문서마다 한 번만 보관한다. 바뀐 내용이 없는 문서는 고치거나 보관하지 않는다.
- 각 문서의 맨 위에 최종 수정일과 이번 변경 요약을 적는다.
- 문서에 나오는 **시스템 설정과 스크립트마다 근거를 적는다.** 문서에 "설정과 스크립트의 근거" 절을 두고 항목별로 아래를 모두 적는다.
  - 내용: 파일 경로, 설정 키와 값, 스크립트가 바꾸는 것(만드는 파일, 레지스트리, 작업 스케줄러, 권한), 되돌리는 방법
  - 이유: 왜 필요한지, 왜 그 위치와 값인지, 하지 않으면 어떻게 되는지, 부작용
  - 공식 문서: 주소(가능하면 해당 절까지)와 확인한 날짜
  - 공식 문서 요약: 근거가 되는 내용을 한국어 1~3문장으로 정리한다. 원문을 길게 옮기지 않는다.
- 공식 문서는 적기 전에 실제로 열어 확인한다. 기억으로 주소나 내용을 쓰지 않는다. 공식 문서에 없는 내용은 "공식 문서에 없음"이라 적고 직접 시험한 결과를 근거로 남긴다. 설계자가 정한 값은 "자체 결정"으로 구분한다.
- 구현된 내용만 적는다. 아직 만들지 않은 설계는 ARCHITECTURE.md에 둔다. 구현이 설계와 달라지면 사용자에게 알리고 ARCHITECTURE.md도 맞춘다.
- `doc/old/`는 과거 기록이다. 현재 동작을 파악할 때 참고하지 않는다.

## 저장소와 원격

이 소스 저장소는 사용자의 GitHub에 올린다. 한편 설계의 `[확정]` 사항은 시스템이 관리하는 프로젝트의 `origin`을 로컬 bare 저장소로 두고 PR 도구를 쓰지 않는 것이다. 따라서 GitHub은 이 저장소의 원격일 뿐이며, Hub의 병합·리뷰 기능을 GitHub에 의존하게 만들지 않는다. 5단계에서 `automation-hub`의 bare `origin`과 GitHub의 관계를 사용자에게 확인한다.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- When graphify-out/graph.json exists, use the graph before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. For a precise structural lookup, run a terse `file:line` command — `graphify def NAME`, `graphify callers NAME` / `graphify callees NAME` (add `--depth 3` for callers of callers), `graphify chain FROM TO`, `graphify importers FILE`, `graphify tests NAME`, or `graphify outline FILE`; `callers` already cross-checks with rg, so do not grep again to confirm. Use `graphify query "<question>"` for a broad question about how a feature spans files. Read raw files only for the lines these commands point to. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. When the answer is under a Markdown heading, `graphify section "<heading>"` prints that section's text, so the .md need not be opened. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.
