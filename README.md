# 업무 자동화 플랫폼

업무를 단위로 등록하면 Claude와 스크립트가 사람이 하던 과정을 대신 실행하고, 사용자는 웹과 휴대폰에서 지시·확인·승인한다. 실행 환경은 Windows PC 1대다.

현재는 1단계를 구현하고 있다. 실행 엔진은 가짜 세션과 가짜 Runner로 시험하며, 아직 실제 업무에 쓸 수는 없다. 진행 순서는 [1단계 계획](doc/plans/phase1-roadmap.md)에 있다.

- [ARCHITECTURE.md](ARCHITECTURE.md): 설계 기준 문서. 구현 순서는 18장
- [doc/](doc/): 인터페이스, 기능, 프로세스 정의서와 사용 매뉴얼
- [CLAUDE.md](CLAUDE.md): Claude Code 작업 지침

## 테스트

Node.js 24 이상과 pnpm이 필요하다.

```powershell
pnpm install
pnpm test:all
```
