// Claude Code가 띄우는 stdio MCP 서버. 플러그인의 boot.mjs가 불러온다. stdout은 MCP 전용이라 console.log를 쓰지 않는다.
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join } from 'node:path'
import { TOOL_INPUTS, type ToolName } from '@hub/protocol'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  type CallToolResult, CallToolRequestSchema, type JSONRPCMessage, ListToolsRequestSchema, type Notification, type Request, type Result, type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { type Answer, HubLink } from './hub-link.ts'
import { bridgeLog, kindOf } from './log.ts'

const DESCRIPTIONS: Record<ToolName, string> = {
  ack: '채널로 온 Hub의 메시지를 받았다고 알린다. 메시지를 받으면 가장 먼저 부른다.',
  reply: '메시지에 답한다. 터미널에 쓴 글은 보낸 사람에게 보이지 않는다.',
  request_decision: '사용자가 정해야 할 것을 묻는다. 바로 끝나고 답은 나중에 채널로 온다. 선택지가 없으면 options는 빈 목록이다.',
  complete_step: '지시받은 단계를 끝냈다고 보고한다. outputs는 만든 파일의 경로다.',
  fail_step: '지시받은 단계를 할 수 없다고 이유와 함께 보고한다.',
}

const permissionRequest = z.object({
  method: z.literal('notifications/claude/channel/permission_request'),
  params: z.object({
    request_id: z.string().min(1),
    tool_name: z.string().default(''),
    description: z.string().default(''),
    input_preview: z.string().default(''),
  }),
})

/** 시작 스크립트가 준 환경 변수. 바뀌지 않은 `${이름}`이 그대로 올 수 있다. */
function readEnv(): { url: string; sessionId: string; windowId: string; hookTokenHash: string; workId: string; tokenFile: string } {
  const read = (name: string, valid: (value: string) => boolean): string => {
    const value = process.env[name] ?? ''
    if (value === '' || value.startsWith('${') || !valid(value)) {
      throw new Error(`환경 변수 ${name}이(가) 없거나 틀렸습니다. scripts/start-work.ps1로 세션을 여세요`)
    }
    return value
  }
  return {
    url: read('HUB_URL', (value) => /^wss?:\/\//.test(value) && URL.canParse(value)),
    sessionId: read('HUB_SESSION_ID', () => true),
    windowId: read('HUB_WINDOW_ID', () => true),
    // Hub는 이 창의 hook이 통하는지 알아야 한다. 값은 보내지 않는다.
    hookTokenHash: createHash('sha256').update(read('HUB_HOOK_TOKEN', () => true)).digest('hex'),
    workId: read('WORK_ID', () => true),
    tokenFile: read('WORK_TOKEN_FILE', isAbsolute),
  }
}

async function main({ url, sessionId, windowId, hookTokenHash, workId, tokenFile }: ReturnType<typeof readEnv>): Promise<void> {
  const log = bridgeLog(join(dirname(tokenFile), 'bridge.log'))
  const notify = (method: string, params: Record<string, unknown>): void => {
    mcp.notification({ method, params }).catch((error: unknown) => log('notification_failed', { method, error: kindOf(error) }))
  }
  const link = new HubLink({
    url, tokenFile, sessionId, windowId, hookTokenHash, log,
    onMessage: (content, meta) => {
      log('message', { ...meta })
      notify('notifications/claude/channel', { content, meta })
    },
    onVerdict: (requestId, behavior) => {
      log('verdict', { request_id: requestId, behavior })
      notify('notifications/claude/channel/permission', { request_id: requestId, behavior })
    },
  })

  // Claude Code는 stdin을 닫고 곧 프로세스를 강제로 끝내므로 기다리지 않고 나간다. Hub는 연결이 끊긴 것으로 안다.
  let exiting = false
  const exit = (reason: string, code = 0): void => {
    if (exiting) return
    exiting = true
    log('exit', { reason, waiting: link.waiting })
    process.exit(code)
  }
  // 상태를 믿을 수 없는 bridge가 연결된 채로 남으면 정상으로 보인다.
  process.on('uncaughtException', (error: unknown) => {
    const stack = error instanceof Error ? (error.stack ?? '').replace(error.message, '').split('\n').filter((line) => /^\s+at /.test(line)) : []
    log('uncaught', { error: kindOf(error), stack: stack.slice(0, 10).map((line) => line.trim()) })
    exit('uncaught', 1)
  })
  process.stdin.on('end', () => exit('stdin_end'))
  process.stdin.on('close', () => exit('stdin_close'))
  process.stdout.on('error', () => exit('stdout_error'))

  // 규칙은 세션의 시스템 지침(config/common-prompt.md)에 있다. 여기에 또 적으면 토큰만 든다.
  const mcp = new Server<Request, Notification, Result>({ name: 'bridge', version: '0.1.0' }, {
    capabilities: { experimental: { 'claude/channel': {}, 'claude/channel/permission': {} }, tools: {} },
    instructions: 'Hub의 메시지가 <channel> 태그로 온다. 태그의 message_id, run_id, step_id를 도구에 그대로 쓴다.',
  })
  mcp.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Object.entries(TOOL_INPUTS).map(([name, input]) => {
      const { $schema, ...inputSchema } = z.toJSONSchema(input)
      return { name, description: DESCRIPTIONS[name as ToolName], inputSchema: inputSchema as Tool['inputSchema'] }
    }),
  }))
  mcp.setRequestHandler(CallToolRequestSchema, async ({ params: { name, arguments: args = {} } }, { signal }): Promise<CallToolResult> => {
    if (!isTool(name)) return toolResult({ ok: false, text: `없는 도구입니다: ${name}` })
    const input = TOOL_INPUTS[name].safeParse(args)
    if (!input.success) return toolResult({ ok: false, text: `입력이 맞지 않습니다. 고쳐서 다시 부르세요.\n${z.prettifyError(input.error)}` })
    return toolResult(await link.call(name, input.data, signal))
  })
  mcp.setNotificationHandler(permissionRequest, ({ params }) => {
    link.ask({ requestId: params.request_id, toolName: params.tool_name, description: params.description, inputPreview: params.input_preview })
  })
  mcp.onerror = (error) => log('mcp_error', { error: kindOf(error) })
  mcp.onclose = () => exit('mcp_closed')

  const transport = new StdioServerTransport()
  // SDK에는 서버가 고른 개정판을 알려 주는 함수가 없어 initialize의 답에서 꺼낸다.
  let revision = ''
  const send = transport.send.bind(transport)
  transport.send = (message: JSONRPCMessage) => {
    if ('result' in message && 'serverInfo' in message.result) revision = String(message.result.protocolVersion)
    return send(message)
  }
  mcp.oninitialized = () => {
    log('mcp_initialized', { revision, client: mcp.getClientVersion()?.version })
    link.start(revision)
  }

  log('start', { node: process.version, work_id: workId, session_id: sessionId, hub_url: url })
  await mcp.connect(transport)
}

const isTool = (name: string): name is ToolName => Object.hasOwn(TOOL_INPUTS, name)
const toolResult = ({ ok, text }: Answer): CallToolResult => ({ isError: !ok, content: [{ type: 'text', text }] })

let env: ReturnType<typeof readEnv> | undefined
try {
  env = readEnv()
} catch (error) {
  // 바로 끝내면 이유가 잘릴 수 있다. stdin을 읽지 않으므로 다 쓰면 스스로 끝난다.
  console.error((error as Error).message)
  process.exitCode = 1
}
if (env) await main(env)
