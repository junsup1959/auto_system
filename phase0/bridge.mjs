// Claude Code가 실행하는 stdio MCP 서버. stdout은 MCP 전용이므로 console.log를 쓰지 않는다.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import WebSocket from 'ws'
import { z } from 'zod'
import { createLogger, DEFAULT_PORT, DEFAULT_RUN_DIR, readToken, tokenPath, truncate } from './lib.mjs'

const HUB_URL = process.env.HUB_URL ?? `ws://127.0.0.1:${DEFAULT_PORT}/session`
const WORK_ID = process.env.WORK_ID ?? 'phase0'
const TOKEN_FILE = process.env.WORK_TOKEN_FILE ?? tokenPath(DEFAULT_RUN_DIR, 'session')
const LOG_FILE = process.env.BRIDGE_LOG ?? join(DEFAULT_RUN_DIR, 'log', 'bridge.log')
const HOLD_MS = Number(process.env.BRIDGE_HOLD_MS ?? 60_000)
const RECONNECT_MIN_MS = 250
const RECONNECT_MAX_MS = 3000

const instanceId = randomUUID()
const write = createLogger(LOG_FILE)
const log = (event, extra) => write({ pid: process.pid, event, ...extra })
log('start', { node: process.version, cwd: process.cwd(), hub_url: HUB_URL, work_id: WORK_ID })

// --- 종료 ---
// Windows의 Claude Code는 stdin을 닫고 300ms 뒤 프로세스를 강제로 끝내므로 바로 나간다.
let exiting = false
function shutdown(reason, code = 0) {
  if (exiting) return
  exiting = true
  log('exit', { reason, pending: pending.size })
  process.exit(code)
}
process.on('uncaughtException', e => {
  log('uncaught', { error: truncate(e.stack, 2000) })
  shutdown('uncaughtException', 1)
})

// --- Hub 연결 ---
let ws = null
let replaced = false
let delay = RECONNECT_MIN_MS
const pending = new Map() // 요청 id -> { frame, resolve, timer }
const mcpInfo = { requested: null, negotiated: null, client: null }

function connect() {
  let token
  try {
    token = readToken(TOKEN_FILE)
  } catch (e) {
    log('token_unreadable', { error: e.code })
    return scheduleReconnect()
  }
  const sock = new WebSocket(HUB_URL, { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 5000 })
  sock.on('open', () => {
    ws = sock
    delay = RECONNECT_MIN_MS
    sock.send(JSON.stringify({
      type: 'hello', work_id: WORK_ID, pid: process.pid, instance_id: instanceId,
      protocol_requested: mcpInfo.requested, protocol_negotiated: mcpInfo.negotiated, client: mcpInfo.client,
    }))
    log('hub_connected', { resend: pending.size })
    for (const p of pending.values()) sock.send(p.frame)
  })
  sock.on('message', raw => onHubMessage(JSON.parse(raw.toString('utf8'))).catch(e => log('hub_message_error', { error: e.message })))
  sock.on('error', e => log('hub_error', { error: truncate(e.message) }))
  sock.on('close', code => {
    if (ws === sock) ws = null
    log('hub_closed', { code })
    if (code === 4001) {
      replaced = true
      for (const [id, p] of pending) settle(id, p, { ok: false, text: '다른 세션이 이 업무에 연결되어 요청을 보낼 수 없습니다.' })
      return
    }
    scheduleReconnect()
  })
}

function scheduleReconnect() {
  setTimeout(connect, delay)
  delay = Math.min(delay * 2, RECONNECT_MAX_MS)
}

function settle(id, p, result) {
  clearTimeout(p.timer)
  pending.delete(id)
  p.resolve(result)
}

// 연결이 없으면 붙잡아 두었다가 다시 연결될 때 같은 id로 보낸다.
function request(body) {
  if (replaced) return Promise.resolve({ ok: false, text: '다른 세션이 이 업무에 연결되어 있습니다.' })
  const id = randomUUID()
  return new Promise(resolve => {
    const p = { frame: JSON.stringify({ ...body, id }), resolve }
    p.timer = setTimeout(() => {
      log('request_timeout', { id, type: body.type })
      settle(id, p, { ok: false, text: `Hub가 ${Math.round(HOLD_MS / 1000)}초 안에 응답하지 않았습니다. 처리 여부를 알 수 없습니다.` })
    }, HOLD_MS)
    pending.set(id, p)
    log('request', { id, type: body.type, tool: body.tool, held: ws === null })
    if (ws?.readyState === WebSocket.OPEN) ws.send(p.frame)
  })
}

async function onHubMessage(m) {
  if (m.type === 'result') {
    const p = pending.get(m.id)
    if (p) settle(m.id, p, m)
  } else if (m.type === 'message') {
    log('channel_out', { meta: m.meta })
    await mcp.notification({ method: 'notifications/claude/channel', params: { content: m.content, meta: m.meta } })
  } else if (m.type === 'verdict') {
    log('verdict_out', { request_id: m.request_id, behavior: m.behavior })
    await mcp.notification({
      method: 'notifications/claude/channel/permission',
      params: { request_id: m.request_id, behavior: m.behavior },
    })
  }
}

// --- MCP ---
const tools = {
  ack: {
    description: '채널로 받은 메시지를 확인했다고 알린다. 메시지를 받으면 가장 먼저 호출한다.',
    schema: z.object({ message_id: z.string().min(1) }),
  },
  reply: {
    description: '채널 메시지에 답변을 보낸다. 터미널에 쓴 글은 보낸 사람에게 보이지 않는다.',
    schema: z.object({ message_id: z.string().min(1), text: z.string().min(1) }),
  },
  complete_step: {
    description: '지시받은 단계를 끝냈다고 보고한다.',
    schema: z.object({ run_id: z.string().min(1), step_id: z.string().min(1), summary: z.string() }),
  },
}

const mcp = new Server(
  { name: 'bridge', version: '0.0.0' },
  {
    capabilities: { experimental: { 'claude/channel': {}, 'claude/channel/permission': {} }, tools: {} },
    instructions:
      '메시지는 <channel source="bridge" message_id="..."> 형태로 도착한다. 먼저 태그의 message_id로 ack를 호출하고, ' +
      '답변은 같은 message_id로 reply를 호출해 보낸다. run_id와 step_id가 있으면 끝난 뒤 complete_step을 호출한다.',
  },
)

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: Object.entries(tools).map(([name, t]) => {
    const { $schema, ...inputSchema } = z.toJSONSchema(t.schema)
    return { name, description: t.description, inputSchema }
  }),
}))

mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const tool = Object.hasOwn(tools, params.name) ? tools[params.name] : null
  if (!tool) return { isError: true, content: [{ type: 'text', text: `모르는 도구입니다: ${params.name}` }] }
  const args = tool.schema.safeParse(params.arguments ?? {})
  if (!args.success) return { isError: true, content: [{ type: 'text', text: `입력이 잘못되었습니다: ${z.prettifyError(args.error)}` }] }
  const result = await request({ type: 'call', tool: params.name, args: args.data })
  return { isError: !result.ok, content: [{ type: 'text', text: result.text }] }
})

const PermissionRequest = z.object({
  method: z.literal('notifications/claude/channel/permission_request'),
  params: z.looseObject({
    request_id: z.string(),
    tool_name: z.string().default(''),
    description: z.string().default(''),
    input_preview: z.string().default(''),
  }),
})
mcp.setNotificationHandler(PermissionRequest, async ({ params }) => {
  await request({ type: 'permission_request', params })
})

mcp.onerror = e => log('mcp_error', { error: truncate(e.message) })
mcp.onclose = () => shutdown('mcp_closed')
// 초기화가 끝나기 전에 보낸 채널 알림은 버려질 수 있으므로 그 뒤에 Hub에 연결한다.
mcp.oninitialized = () => {
  mcpInfo.client = mcp.getClientVersion() ?? null
  log('mcp_initialized', { ...mcpInfo, client_capabilities: mcp.getClientCapabilities() })
  connect()
}

const transport = new StdioServerTransport()
// SDK에는 협상 결과를 읽는 함수가 없어 initialize의 요청과 응답에서 직접 꺼낸다.
transport.onmessage = m => {
  if (!m.method) return
  log('mcp_in', { method: m.method })
  if (m.method === 'initialize') mcpInfo.requested = m.params?.protocolVersion ?? null
}
const rawSend = transport.send.bind(transport)
transport.send = m => {
  if (m.result?.protocolVersion && m.result?.serverInfo) mcpInfo.negotiated = m.result.protocolVersion
  return rawSend(m)
}

process.stdin.on('end', () => shutdown('stdin_end'))
process.stdin.on('close', () => shutdown('stdin_close'))
process.stdout.on('error', () => shutdown('stdout_error'))
await mcp.connect(transport)
