// 업무 세션의 bridge, hook과 Hub 사이의 규격. WebSocket의 메시지와 도구, hook의 입력이다.
// 모르는 키는 버린다. 세션은 연 때의 bridge를 계속 쓰므로 새 버전의 Hub와도 이어져야 한다.
import { z } from 'zod'

export const SESSION_PROTOCOL = 1
/** 설정에 hub.port가 없을 때의 포트. Hub와 시작 스크립트가 같은 값을 쓴다. */
export const DEFAULT_HUB_PORT = 47801
/** hook이 어느 창(HUB_WINDOW_ID)에서 왔는지 알리는 헤더 */
export const WINDOW_HEADER = 'x-hub-window'

/** Hub가 /session 연결을 닫을 때의 코드. 1001은 Hub가 꺼지는 중, 1009는 1MB를 넘은 메시지, 1011은 내부 오류다. */
export const SESSION_CLOSE = {
  /** 읽을 수 없거나 순서가 틀린 메시지(hello 앞의 call 등) */
  unreadable: 4400,
  /** 토큰이 더는 통하지 않는다. 다시 연결하기 전에 토큰 파일을 새로 읽는다. */
  revoked: 4401,
  /** 창을 열 때의 hook 토큰이 더는 통하지 않는다. 창의 환경 변수는 바꿀 수 없으므로 창을 새로 열어야 한다. */
  outdated: 4403,
  /** 연결하고 hello를 보내지 않았다. */
  noHello: 4408,
  /** 다른 세션이 이 업무를 맡고 있다. */
  taken: 4409,
  /** 같은 bridge의 새 연결로 바뀌었다. */
  replaced: 4410,
  /** Hub가 모르는 SESSION_PROTOCOL이다. */
  protocol: 4426,
} as const

const id = z.string().min(1)

/** bridge -> Hub */
export const bridgeMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    protocol: z.int(),
    /** bridge 프로세스마다 다르다. */
    instanceId: id,
    /** 창을 열 때의 id. /clear와 /resume 뒤에는 옛것이다. */
    sessionId: id,
    /** 창을 열 때마다 새로 만든 id(HUB_WINDOW_ID). 그 안에서 다시 뜬 bridge도 같다. */
    windowId: id,
    pid: z.int(),
    /** Claude와 협상한 MCP 개정판 */
    negotiated: z.string(),
    /** 창을 열 때 받은 hook 토큰(HUB_HOOK_TOKEN)의 SHA-256 해시(16진수). 없으면 Hub가 outdated로 거절한다. */
    hookTokenHash: z.string().optional(),
  }),
  z.object({
    type: z.literal('call'),
    /** 다시 연결하면 같은 id로 다시 보낸다. */
    id,
    // 모르는 도구와 틀린 입력은 연결을 끊지 않고 result로 답하도록 여기서 거르지 않는다.
    tool: z.string(),
    args: z.record(z.string(), z.unknown()),
  }),
  z.object({
    type: z.literal('permission_request'),
    id,
    requestId: id,
    toolName: z.string(),
    description: z.string(),
    inputPreview: z.string(),
  }),
])

/** Hub -> bridge */
export const hubMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('result'), id, ok: z.boolean(), text: z.string() }),
  z.object({
    type: z.literal('message'),
    content: z.string(),
    // 채널의 meta로 그대로 넘긴다. 키는 영문자, 숫자, 밑줄만, 값은 글자만 된다(9.2).
    meta: z.object({
      message_id: id,
      // 새 버전의 Hub가 종류를 더해도 세션에 전해야 하므로 글자로 받는다.
      kind: z.string(),
      run_id: id.optional(),
      step_id: id.optional(),
    }),
  }),
  z.object({ type: z.literal('verdict'), requestId: id, behavior: z.enum(['allow', 'deny']) }),
])

const step = { run_id: id, step_id: id }

/** bridge의 도구와 입력(9.2). 만들지 않은 도구는 넣지 않는다. */
export const TOOL_INPUTS = {
  ack: z.object({ message_id: id }),
  reply: z.object({ message_id: id, text: z.string() }),
  request_decision: z.object({ ...step, question: z.string(), options: z.array(z.string()) }),
  complete_step: z.object({ ...step, outputs: z.array(z.string()), summary: z.string() }),
  fail_step: z.object({ ...step, reason: z.string() }),
}

/** Claude Code가 bridge의 도구에 붙이는 이름의 앞부분. plugin_<플러그인>_<서버>다(apps/bridge/marketplace). */
export const BRIDGE_TOOL_PREFIX = 'mcp__plugin_hub-bridge_bridge__'

/** hook이 보내는 입력에서 Hub가 쓰는 것. 이벤트마다 있는 항목이 달라 session_id 외에는 없을 수 있다. */
export const hookInputSchema = z.object({
  session_id: id,
  agent_id: z.string().optional(),
  agent_type: z.string().optional(),
  tool_name: z.string().optional(),
  tool_input: z.unknown().optional(),
  tool_response: z.unknown().optional(),
  tool_use_id: z.string().optional(),
  error: z.string().optional(),
  duration_ms: z.number().optional(),
  background_tasks: z.array(z.looseObject({ type: z.string().optional() })).optional(),
  source: z.string().optional(),
  reason: z.string().optional(),
})

/** GET /hooks/launch의 답. 세션을 여는 스크립트가 쓴다. */
export const launchSchema = z.object({
  /** 세션의 작업 폴더. 아직 없을 수 있다. */
  workspace: z.string().min(1),
  /** 이어서 열 세션. 연 적이 없으면 null */
  sessionId: z.string().nullable(),
  model: z.string().min(1),
  maxSubagents: z.int().positive(),
  /** 업무의 상태(active, paused) */
  state: z.string(),
  /** 지금 버전에 agent 단계가 있다. */
  agent: z.boolean(),
  /** 이 세션까지 넣어 더 열 수 있는 수 */
  free: z.int(),
})
/** GET /hooks/launch의 409. open은 이미 열려 있는 것, limit은 maxOpenSessions를 채운 것이다. */
export const launchRefusalSchema = z.object({ error: z.string(), reason: z.enum(['open', 'limit']) })

/** GET /internal/sessions의 답. missing은 토큰이 없어 세션을 열 수 없는 활성 업무의 수다. */
export const hubSessionsSchema = z.object({ missing: z.int().nonnegative() })

export type HubSessions = z.infer<typeof hubSessionsSchema>
export type Launch = z.infer<typeof launchSchema>
export type LaunchRefusal = z.infer<typeof launchRefusalSchema>
export type BridgeMessage = z.infer<typeof bridgeMessageSchema>
export type HubMessage = z.infer<typeof hubMessageSchema>
export type ToolName = keyof typeof TOOL_INPUTS
export type HookInput = z.infer<typeof hookInputSchema>
