// Claude Code를 대신해 bridge를 플러그인과 같은 방법(boot.mjs)으로 띄우는 MCP 클라이언트. Hub의 시험도 쓴다.
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { Notification, Request, Result } from '@modelcontextprotocol/sdk/types.js'

export const MAIN = join(import.meta.dirname, '../src/main.ts')
export const BOOT = join(import.meta.dirname, '../marketplace/plugins/hub-bridge/boot.mjs')

export interface ChannelMessage {
  content: string
  meta: { message_id: string; kind: string; run_id?: string; step_id?: string }
}
export interface Verdict {
  request_id: string
  behavior: 'allow' | 'deny'
}
/** Claude Code가 채널에 보내는 승인 요청의 모양 */
export interface PermissionParams {
  request_id: string
  tool_name: string
  description: string
  input_preview: string
}

export interface FakeClaude {
  /** 세션에 온 채널 메시지를 온 순서대로 */
  messages: ChannelMessage[]
  verdicts: Verdict[]
  /** 읽지 못한 것. stdout에 MCP가 아닌 글이 나오면 여기에 남는다. */
  errors: Error[]
  pid: number
  /** SDK의 클라이언트. 도구 목록처럼 아래에 없는 것을 볼 때 쓴다. */
  client: Client<Request, Notification, Result>
  /** 도구를 부르고 세션이 보는 답을 돌려준다. */
  call(tool: string, args: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<{ ok: boolean; text: string }>
  requestPermission(params: PermissionParams): Promise<void>
  /** 세션을 닫는다. Claude Code처럼 stdin을 닫고 bridge가 끝나기를 기다린다. */
  close(): Promise<void>
}

/** env에는 HUB_URL, HUB_SESSION_ID, HUB_WINDOW_ID, WORK_ID, WORK_TOKEN_FILE, HUB_HOOK_TOKEN이 있어야 한다. MCP 초기화까지 마치고 돌려준다. */
export async function startFakeClaude(env: Record<string, string>, cwd?: string): Promise<FakeClaude> {
  const transport = new StdioClientTransport({
    command: process.execPath, args: [BOOT], env: { HUB_BRIDGE_ENTRY: MAIN, ...env }, stderr: 'pipe', ...(cwd !== undefined && { cwd }),
  })
  let stderr = ''
  transport.stderr?.on('data', (chunk) => (stderr += String(chunk)))
  const client = new Client<Request, Notification, Result>({ name: 'fake-claude', version: '1.0.0' })
  const messages: ChannelMessage[] = []
  const verdicts: Verdict[] = []
  const errors: Error[] = []
  client.onerror = (error) => void errors.push(error)
  client.fallbackNotificationHandler = async ({ method, params }) => {
    if (method === 'notifications/claude/channel') messages.push(params as unknown as ChannelMessage)
    if (method === 'notifications/claude/channel/permission') verdicts.push(params as unknown as Verdict)
  }
  try {
    await client.connect(transport)
  } catch (cause) {
    throw new Error(`bridge가 뜨지 않았다: ${stderr}`, { cause })
  }
  return {
    messages, verdicts, errors, client, pid: transport.pid!,
    async call(tool, args, options) {
      const { isError, content } = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 120_000, ...options })
      return { ok: isError !== true, text: (content as { text: string }[]).map((c) => c.text).join('\n') }
    },
    requestPermission: (params) =>
      client.notification({ method: 'notifications/claude/channel/permission_request', params: { ...params } }),
    close: () => client.close(),
  }
}
