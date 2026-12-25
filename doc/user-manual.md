# 사용 매뉴얼

최종 수정일: 2026-12-26
변경 요약: `apps/runner` 패키지의 설정(`type: module`, `typecheck`, `tsconfig.json`)을 더했다. `private: true`를 적은 파일의 수를 바로잡았다.

아직 실행할 수 있는 프로그램은 없다. 여기에는 개발 환경만 적는다.

## 개발 환경 설치

필요한 것: Windows 11, Node.js 24 LTS, pnpm 12.30.1, Git(PATH의 `git`. Git for Windows 2.54.0에서 시험)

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

강제 종료 시험(`apps/hub/test/e2e-crash*.test.ts`)은 업무 하나를 끝까지 실행하면서 쓰기마다 Hub를 꺼 본다. 실패하면 `n=<몇 번째 쓰기> (<마지막으로 저장한 이벤트>)`와 이유가 나온다. 테스트는 임시 폴더만 쓰고 Claude를 부르지 않는다.

## 문제 해결

| 증상 | 해결 |
|---|---|
| 새 터미널에서 `pnpm`을 찾지 못함 | `%APPDATA%\npm`이 PATH에 있는지 확인한다 |
| `ERR_PNPM_IGNORED_BUILDS` | 의존성의 빌드 스크립트가 막힌 것이다. 필요한 패키지인지 확인한 뒤 `pnpm-workspace.yaml`의 `allowBuilds`에 적는다 |

## 설정과 스크립트의 근거

확인 날짜: 2026-12-25. `apps/runner`를 더한 항목(package.json의 `type: module`, `scripts.typecheck`, tsconfig.json의 `extends`와 `include`)은 2026-12-26에 다시 확인했다.

이 설정들은 저장소의 파일만 바꾼다. 레지스트리, 작업 스케줄러, 권한은 건드리지 않는다. `pnpm install`은 `node_modules/`, `pnpm-lock.yaml`, `%LOCALAPPDATA%\pnpm\store`를 만든다. 되돌리려면 `node_modules/`를 지우고 lockfile은 Git으로 되돌린다(pnpm store는 다른 프로젝트와 함께 쓰므로 그대로 둔다).

| 내용 (파일, 키와 값) | 되돌리는 방법 | 이유, 없을 때, 부작용 | 공식 문서 | 공식 문서 요약 |
|---|---|---|---|---|
| package.json `type: module` (루트, `packages/protocol`, `apps/hub`, `apps/runner`) | 줄을 지운다 | `.js` 파일과 `.ts` 원본을 ESM으로 다룸. 지우면 `import` 문이 CommonJS로 해석되어 타입 검사와 실행이 달라진다. 부작용: `require`를 쓸 수 없다 | https://nodejs.org/api/packages.html | 가장 가까운 `package.json`의 `type`이 `module`이면 `.js` 파일을 ES 모듈로 읽는다 |
| package.json `private: true` (위 네 파일) | 줄을 지운다 | 실수로 npm에 게시하지 않게 함. 지우면 게시할 수 있게 된다. 부작용: 게시할 수 없다 | https://docs.npmjs.com/cli/v11/configuring-npm/package-json | `private: true`는 실수로 게시되는 것을 막는다 |
| package.json `packageManager: pnpm@12.30.1` (루트) | 줄을 지운다 | 설치 결과가 PC마다 달라지지 않게 함. 지우면 각 PC의 pnpm 버전을 그대로 쓴다. 부작용: 버전이 다르면 pnpm이 적힌 버전을 내려받아 실행한다 | https://pnpm.io/package_json | 정확한 버전을 적으면 다른 버전의 pnpm으로 실행할 때 적힌 버전으로 바꿔 실행한다 |
| package.json `engines.node: >=24` (루트) | 줄을 지운다 | Node.js 24 LTS를 기준으로 함(자체 결정). 없으면 낮은 버전에서 설치해도 알려 주지 않는다. 부작용: `engineStrict`를 켜지 않았으므로 낮은 버전에서는 설치를 막지 않고 경고만 한다 | https://pnpm.io/package_json | `engineStrict`가 꺼져 있으면 프로젝트의 `engines.node`가 맞지 않을 때 경고를 출력하고, 켜져 있으면 설치가 실패한다 |
| `packages/protocol`과 `apps/hub`의 package.json `exports: ./src/index.ts` | 줄을 지운다 | 빌드 없이 원본을 다른 패키지가 가져다 쓰게 함. 지우면 `@hub/protocol`, `@hub/hub`를 이름으로 가져올 수 없다. 부작용: `exports`에 없는 파일은 가져올 수 없고, TypeScript를 해석하는 도구(Vitest 등)가 필요하다 | https://nodejs.org/api/packages.html | `exports`는 패키지의 진입점을 정하며 `main`보다 우선한다 |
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
| `vitest.config.ts`의 `include: {apps,packages}/*/test/**/*.test.ts` | 파일을 지운다 | `phase0/`를 제외함. 지우면 Vitest 기본 패턴으로 저장소 전체에서 테스트를 찾는다. 부작용: `test/` 밖의 테스트 파일은 실행되지 않는다 | https://vitest.dev/config/include | 테스트 파일로 볼 경로 패턴을 정한다 |
