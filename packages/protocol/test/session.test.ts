import { describe, expect, test } from 'vitest'
import { bridgeMessageSchema, hookInputSchema, hubMessageSchema, SESSION_PROTOCOL, TOOL_INPUTS } from '../src/index.ts'

const hello = { type: 'hello', protocol: 1, instanceId: 'i1', sessionId: 's1', windowId: 'v1', pid: 10, negotiated: '2025-11-25' }
const permission = {
  type: 'permission_request', id: '2', requestId: 'abcde', toolName: 'Bash', description: '명령 실행', inputPreview: '{"command":"dir"}',
}

test('규격의 번호는 1이다', () => {
  expect(SESSION_PROTOCOL).toBe(1)
})

describe.each([
  ['bridge가 보내는 메시지', bridgeMessageSchema, [
    hello,
    { type: 'call', id: '1', tool: 'ack', args: { message_id: 'm1' } },
    permission,
  ]],
  ['Hub가 보내는 메시지', hubMessageSchema, [
    { type: 'result', id: '1', ok: false, text: '이미 끝난 실행입니다' },
    { type: 'message', content: '확인', meta: { message_id: 'm1', kind: 'probe' } },
    { type: 'message', content: '지시', meta: { message_id: 'm1', kind: 'instruction', run_id: 'r1', step_id: 's1' } },
    { type: 'verdict', requestId: 'abcde', behavior: 'deny' },
  ]],
] as const)('%s', (_name, schema, messages) => {
  test.each(messages.map((m) => [m.type, m] as const))('%s를 읽고 모르는 키는 버린다', (_type, message) => {
    expect(schema.parse(message)).toEqual(message)
    expect(schema.parse({ ...message, added: 1 })).toEqual(message)
  })

  test('빠진 항목과 틀린 type은 거절한다', () => {
    for (const message of messages) {
      expect(schema.safeParse({ ...message, type: 'other' }).success).toBe(false)
      for (const key of Object.keys(message)) {
        expect(schema.safeParse({ ...message, [key]: undefined }).success, key).toBe(false)
      }
    }
    for (const odd of [null, 'hello', [], {}]) expect(schema.safeParse(odd).success).toBe(false)
  })
})

test('hello에 hook 토큰의 해시가 없어도 읽어서, Hub가 이유를 알리고 거절할 수 있게 한다', () => {
  expect(bridgeMessageSchema.parse({ ...hello, hookTokenHash: 'h' })).toEqual({ ...hello, hookTokenHash: 'h' })
  expect(bridgeMessageSchema.safeParse({ ...hello, hookTokenHash: 1 }).success).toBe(false)
})

test('서로 다른 방향의 메시지는 받지 않는다', () => {
  expect(hubMessageSchema.safeParse(hello).success).toBe(false)
  expect(bridgeMessageSchema.safeParse({ type: 'verdict', requestId: 'a', behavior: 'allow' }).success).toBe(false)
})

test('meta의 값은 글자이고 모르는 키는 버리며, 새 종류의 메시지도 전달한다', () => {
  const message = (meta: object) => ({ type: 'message', content: 'c', meta })
  const meta = { message_id: 'm', kind: 'newer' }
  expect(hubMessageSchema.parse(message({ ...meta, 'bad-key': 'x' }))).toEqual(message(meta))
  expect(hubMessageSchema.safeParse(message({ ...meta, run_id: 1 })).success).toBe(false)
})

test('판정은 allow와 deny뿐이다', () => {
  expect(hubMessageSchema.safeParse({ type: 'verdict', requestId: 'a', behavior: 'always' }).success).toBe(false)
})

test('도구는 5개이고 입력의 이름은 설계와 같다', () => {
  const inputs = {
    ack: { message_id: 'm' },
    reply: { message_id: 'm', text: '답' },
    request_decision: { run_id: 'r', step_id: 's', question: '무엇?', options: ['가', '나'] },
    complete_step: { run_id: 'r', step_id: 's', outputs: ['report.md'], summary: '끝' },
    fail_step: { run_id: 'r', step_id: 's', reason: '자료 없음' },
  }
  expect(Object.keys(TOOL_INPUTS).sort()).toEqual(Object.keys(inputs).sort())
  for (const [name, input] of Object.entries(inputs)) {
    const schema = TOOL_INPUTS[name as keyof typeof TOOL_INPUTS]
    expect(schema.parse({ ...input, extra: 1 })).toEqual(input)
    for (const key of Object.keys(input)) expect(schema.safeParse({ ...input, [key]: 1 }).success, `${name}.${key}`).toBe(false)
  }
})

test('hook 입력은 session_id만 있으면 되고 쓰지 않는 키는 버린다', () => {
  expect(hookInputSchema.parse({ session_id: 's', transcript_path: 'C:/x' })).toEqual({ session_id: 's' })
  const full = {
    session_id: 's', agent_id: 'a', agent_type: '', tool_name: 'Bash', tool_input: { command: 'dir' }, tool_response: ['x'],
    tool_use_id: 'u', error: 'rate_limit', duration_ms: 12.5, background_tasks: [{ type: 'subagent', id: 't' }], source: 'clear', reason: 'other',
  }
  expect(hookInputSchema.parse(full)).toEqual(full)
  for (const odd of [{}, { session_id: 1 }, { session_id: '' }, null]) expect(hookInputSchema.safeParse(odd).success).toBe(false)
})
