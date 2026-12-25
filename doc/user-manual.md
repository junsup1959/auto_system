# 사용 매뉴얼

최종 수정일: 2026-12-25
변경 요약: 새 문서. 개발 환경 설치와 테스트 실행을 적었다.

아직 실행할 수 있는 프로그램은 없다. 여기에는 개발 환경만 적는다.

## 개발 환경 설치

필요한 것: Windows 11, Node.js 24 LTS, pnpm 12.30.1

```powershell
node -v          # v24.x
pnpm -v          # 12.30.1
pnpm install     # 저장소 루트에서
```

## 테스트

| 용도 | 명령 |
|---|---|
| 타입 검사와 전체 테스트 | `pnpm test:all` |
| 테스트 1개 | `pnpm vitest run <파일> -t "<이름>"` |

`phase0/`는 별도 npm 프로젝트라 위 명령에 포함되지 않는다.

## 문제 해결

| 증상 | 해결 |
|---|---|
| 새 터미널에서 `pnpm`을 찾지 못함 | `%APPDATA%\npm`이 PATH에 있는지 확인한다 |
| `ERR_PNPM_IGNORED_BUILDS` | 의존성의 빌드 스크립트가 막힌 것이다. 필요한 패키지인지 확인한 뒤 `pnpm-workspace.yaml`의 `allowBuilds`에 적는다 |

## 설정과 스크립트의 근거

확인 날짜: 2026-12-25

| 내용 | 이유 | 공식 문서 | 요약 |
|---|---|---|---|
| `package.json`의 `packageManager: pnpm@12.30.1` | 설치 결과가 PC마다 달라지지 않게 함 | https://pnpm.io/package_json | 정확한 버전을 적으면 다른 버전의 pnpm으로 실행할 때 적힌 버전으로 바꿔 실행한다 |
| `pnpm-workspace.yaml`의 `packages: apps/*, packages/*` | `phase0/`를 작업 공간 밖에 둠 | https://pnpm.io/pnpm-workspace_yaml | 이 파일이 작업 공간의 루트를 정하고 `packages`로 포함할 폴더를 고른다 |
| `allowBuilds: better-sqlite3: true` | 빌드 스크립트는 이것만 허용. 13.2.0은 미리 빌드한 파일이 들어 있어 이 설정 없이도 동작하지만, 빌드가 필요한 버전이나 환경에 대비해 둠 | https://pnpm.io/settings/build#allowbuilds , https://github.com/WiseLibs/better-sqlite3 | `allowBuilds`는 빌드 스크립트 실행을 허용하거나 막는 패키지 목록이다. `strictDepBuilds`(기본값 true)면 검토하지 않은 빌드 스크립트가 있을 때 설치가 실패한다. better-sqlite3는 주요 플랫폼용 빌드 파일을 제공한다 |
| `scripts.test:all`: `pnpm -r typecheck && vitest run` | 타입 검사와 테스트를 한 번에 실행 | https://pnpm.io/cli/recursive | `-r`은 작업 공간의 각 패키지에서 명령을 실행한다 |
| tsconfig `noUncheckedIndexedAccess` | 없는 항목 접근을 타입 검사에서 잡음 | https://www.typescriptlang.org/tsconfig/noUncheckedIndexedAccess.html | 선언하지 않은 항목의 타입에 `undefined`를 더한다 |
| tsconfig `module: nodenext`, `package.json` `type: module` | ESM 사용 | https://www.typescriptlang.org/tsconfig/module.html | Node.js의 ESM 지원에 맞춰 `type` 값에 따라 모듈 형식을 정한다 |
| tsconfig `allowImportingTsExtensions`, `noEmit` | 패키지를 빌드 없이 TypeScript 원본으로 씀 | https://www.typescriptlang.org/tsconfig/allowImportingTsExtensions.html | `.ts` 확장자 import를 허용한다. `noEmit`일 때만 쓸 수 있다 |
| tsconfig `verbatimModuleSyntax` | 타입 전용 import를 드러냄 | https://www.typescriptlang.org/tsconfig/verbatimModuleSyntax.html | TypeScript가 import를 임의로 지우지 않게 한다 |
| `vitest.config.ts`의 `include` | `apps/`, `packages/`의 테스트만 실행해 `phase0/`를 제외 | https://vitest.dev/config/include | 테스트 파일로 볼 경로 패턴을 정한다 |
