// 1-4 작업 1의 버릴 시험 코드. 플러그인이 넘긴 환경 변수를 적고 0단계 bridge를 실행한다.
import { join } from 'node:path'
import { createLogger, DEFAULT_RUN_DIR } from './lib.mjs'

const { WORK_ID, HUB_SESSION_ID, HUB_URL, CLAUDE_PLUGIN_ROOT, CLAUDE_PROJECT_DIR, HUB_HOOK_TOKEN, HUB_PROBE_RAW } = process.env
createLogger(join(DEFAULT_RUN_DIR, 'log', 'probe-env.jsonl'))({
  WORK_ID, HUB_SESSION_ID, HUB_URL, CLAUDE_PLUGIN_ROOT, CLAUDE_PROJECT_DIR, HUB_PROBE_RAW,
  hook_token_inherited: Boolean(HUB_HOOK_TOKEN), cwd: process.cwd(),
  otel: Object.keys(process.env).filter((k) => k.startsWith('OTEL_')),
})
process.env.BRIDGE_LOG = join(DEFAULT_RUN_DIR, 'log', 'bridge.log')
await import('./bridge.mjs')
