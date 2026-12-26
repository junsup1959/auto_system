import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SESSION_CLOSE } from '@hub/protocol'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { WebSocket } from 'ws'
import { HubLink, type LinkOptions } from '../src/hub-link.ts'
import { FakeHub, until } from './fake-hub.ts'

const TOKEN = 'a'.repeat(64)
const TAKEN = '다른 세션이 이 업무를 맡고 있다'
const UNKNOWN = '처리됐는지 알 수 없다'

let dir: string
let tokenFile: string
let hub: FakeHub
let links: HubLink[]
let logged: { event: string; [key: string]: unknown }[]
let messages: { content: string; meta: object }[]
let verdicts: [string, string][]

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hub 연결 '))
  tokenFile = join(dir, 'bridge.token')
  writeFileSync(tokenFile, TOKEN)
  hub = await new FakeHub(TOKEN).start()
  links = []
  logged = []
  messages = []
  verdicts = []
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const link of links) link.close()
  await hub.stop()
  rmSync(dir, { recursive: true, force: true })
})

/** 시험에서는 간격을 줄인다. */
function start(opts: Partial<LinkOptions> = {}, revision = '2025-11-25'): HubLink {
  const link = new HubLink({
    url: hub.url, tokenFile, sessionId: 's1', windowId: 'v1', hookTokenHash: 'h1', holdMs: 5000, minDelayMs: 20, maxDelayMs: 100, slowDelayMs: 300,
    log: (event, extra) => void logged.push({ event, ...extra }),
    onMessage: (content, meta) => void messages.push({ content, meta }),
    onVerdict: (requestId, behavior) => void verdicts.push([requestId, behavior]),
    ...opts,
  })
  links.push(link)
  link.start(revision)
  return link
}
const ack = (link: HubLink, id = 'm1') => link.call('ack', { message_id: id })
const ask = (link: HubLink, requestId = 'abcde') => link.ask({ requestId, toolName: 'Bash', description: 'd', inputPreview: '{}' })
/** 답이 왔는지 함께 본다. */
function watch<T>(promise: Promise<T>): { done: boolean; promise: Promise<T> } {
  const seen = { done: false, promise }
  void promise.then(() => (seen.done = true))
  return seen
}

describe('연결', () => {
  test('hello를 먼저 보내고 메시지와 판정을 넘긴다', async () => {
    start()
    const hello = await hub.joined()
    expect(hello).toEqual({ type: 'hello', protocol: 1, instanceId: hello.instanceId, sessionId: 's1', windowId: 'v1', pid: process.pid, negotiated: '2025-11-25', hookTokenHash: 'h1' })
    hub.send({ type: 'message', content: '확인', meta: { message_id: 'm1', kind: 'probe' } })
    hub.send({ type: '모르는 종류' })
    hub.conns[0]!.ws.send('JSON이 아님')
    hub.send({ type: 'message', content: '지시', meta: { message_id: 'm2', kind: 'instruction', run_id: 'r', step_id: 's' } })
    hub.send({ type: 'verdict', requestId: 'abcde', behavior: 'deny' })
    await until('판정', () => verdicts.length === 1)
    expect(verdicts).toEqual([['abcde', 'deny']])
    expect(messages).toEqual([
      { content: '확인', meta: { message_id: 'm1', kind: 'probe' } },
      { content: '지시', meta: { message_id: 'm2', kind: 'instruction', run_id: 'r', step_id: 's' } },
    ])
    expect(logged.filter((l) => l.event === 'hub_message_unreadable')).toHaveLength(2)
    expect(hub.conns).toHaveLength(1)
  })

  test('채널이 등록되지 않는 MCP 개정판이면 연결하지 않고 이유를 남긴다', async () => {
    const link = start({}, '2026-07-28')
    expect(await ack(link)).toMatchObject({ ok: false, text: expect.stringContaining('2026-07-28') })
    expect(logged[0]).toEqual({ event: 'revision_unusable', revision: '2026-07-28' })
    expect(hub.conns).toHaveLength(0)
  })

  test('토큰 파일이 없으면 한 번만 남기고 계속 시도하며, 연결할 때마다 새로 읽는다', async () => {
    rmSync(tokenFile)
    start()
    await until('기록', () => logged.length > 0)
    expect(logged).toEqual([{ event: 'hub_unreachable', reason: '토큰 파일을 읽을 수 없습니다', code: 'ENOENT' }])
    writeFileSync(tokenFile, '')
    await until('빈 파일', () => logged.some((l) => l.reason === '토큰 파일이 비어 있습니다'))
    writeFileSync(tokenFile, 'old')
    await until('401', () => hub.refused.length >= 3)
    expect(logged.filter((l) => l.code === 401)).toHaveLength(1)
    writeFileSync(tokenFile, `${TOKEN}\n`)
    await hub.joined()

    // 새로 발급한 토큰
    hub.token = 'b'.repeat(64)
    writeFileSync(tokenFile, hub.token)
    hub.conns[0]!.ws.close(SESSION_CLOSE.revoked)
    await hub.joined(2)
    expect(JSON.stringify(logged)).not.toContain(TOKEN)
  })
})

describe('도구 호출', () => {
  test('결과를 돌려주고 요청 id는 겹치지 않는다', async () => {
    const link = start()
    hub.onCall = ({ args }) => ({ ok: args.message_id !== 'm2', text: String(args.message_id) })
    expect(await Promise.all([ack(link), ack(link, 'm2')])).toEqual([{ ok: true, text: 'm1' }, { ok: false, text: 'm2' }])
    const other = start()
    await ack(other)
    expect(new Set(hub.calls.map((c) => c.id)).size).toBe(3)
  })

  test('Hub가 꺼진 동안 부른 것은 다시 연결되면 한 번 가고, 답을 받지 못한 것은 같은 id로 다시 간다', async () => {
    const link = start()
    await hub.joined()
    hub.onCall = () => undefined
    const unanswered = watch(ack(link, 'm1'))
    await until('첫 요청', () => hub.calls.length === 1)
    await hub.stop()
    const held = watch(ack(link, 'm2'))
    await until('재시도', () => logged.some((l) => l.event === 'hub_unreachable'))
    expect([unanswered.done, held.done]).toEqual([false, false])

    hub.onCall = ({ args }) => ({ ok: true, text: `${args.message_id} 처리` })
    await hub.start()
    expect(await unanswered.promise).toEqual({ ok: true, text: 'm1 처리' })
    expect(await held.promise).toEqual({ ok: true, text: 'm2 처리' })
    const [first, again, second] = hub.calls
    expect(hub.calls).toHaveLength(3)
    expect(again).toEqual(first)
    expect(second!.id).not.toBe(first!.id)
    expect(hub.hellos.map((h) => h.instanceId)).toEqual([hub.hellos[0]!.instanceId, hub.hellos[0]!.instanceId])
    expect(hub.conns[1]!.got[0]!.type).toBe('hello')
  })

  test('기한 안에 답이 없으면 처리 여부를 알 수 없다고 알리고, 늦은 답과 재전송은 없다', async () => {
    const link = start({ holdMs: 100 })
    await hub.joined()
    hub.onCall = () => undefined
    const answer = await ack(link)
    expect(answer).toMatchObject({ ok: false, text: expect.stringContaining(UNKNOWN) })
    expect(answer.text).toContain('다시 불러도 된다')
    hub.send({ type: 'result', id: hub.calls[0]!.id, ok: true, text: '늦은 답' })
    hub.conns[0]!.ws.close(1001)
    await hub.joined(2)
    hub.onCall = () => ({ ok: true, text: '새 답' })
    expect(await ack(link, 'm2')).toEqual({ ok: true, text: '새 답' })
    expect(hub.calls.map((c) => c.args.message_id)).toEqual(['m1', 'm2'])
  })

  test('세션이 취소한 호출은 다시 연결돼도 보내지 않는다', async () => {
    await hub.stop()
    const link = start()
    const cancel = new AbortController()
    const cancelled = link.call('ack', { message_id: 'm1' }, cancel.signal)
    const kept = ack(link, 'm2')
    cancel.abort()
    expect((await cancelled).ok).toBe(false)
    await hub.start()
    await kept
    expect(hub.calls.map((c) => c.args.message_id)).toEqual(['m2'])
  })

  test('Hub가 받지 않을 크기의 요청은 연결을 끊지 않고 바로 거절한다', async () => {
    const link = start()
    await hub.joined()
    expect(await link.call('reply', { message_id: 'm1', text: '가'.repeat(400_000) })).toMatchObject({ ok: false, text: expect.stringContaining('1MB') })
    expect((await ack(link)).ok).toBe(true)
    expect(hub.calls).toHaveLength(1)
  })
})

describe('Hub가 닫은 이유', () => {
  test('다른 세션이 맡고 있으면 붙잡은 것과 새 호출에 바로 답하고, 간격을 늘리며 다시 시도한다', async () => {
    hub.onHello = () => SESSION_CLOSE.taken
    const began = performance.now()
    const link = start()
    const held = await ack(link)
    expect(held).toMatchObject({ ok: false, text: expect.stringContaining(TAKEN) })
    const later = await ack(link)
    expect(later).toMatchObject({ ok: false, text: expect.stringContaining(TAKEN) })
    expect(later.text).not.toContain(UNKNOWN)
    expect(performance.now() - began).toBeLessThan(2000)
    // 20, 40, 80, 100, 100ms. 늘리지 않으면 100ms 만에 온다.
    const from = performance.now()
    await hub.joined(6)
    expect(performance.now() - from).toBeGreaterThan(200)
    expect(hub.calls.every((c) => c.args.message_id === 'm1')).toBe(true)

    // 앞의 세션이 떠났다. Hub는 새로 맡은 세션에 확인 메시지를 보낸다.
    hub.onHello = () => {
      setImmediate(() => hub.send({ type: 'message', content: '확인', meta: { message_id: 'p', kind: 'probe' } }))
      return undefined
    }
    await until('확인 메시지', () => messages.length === 1)
    expect((await ack(link, 'p')).ok).toBe(true)
  })

  test('규격이 다르면 바로 이유를 알리고 천천히 다시 시도한다', async () => {
    hub.onHello = () => SESSION_CLOSE.protocol
    const link = start()
    expect(await ack(link)).toMatchObject({ ok: false, text: expect.stringContaining('버전') })
    expect((await ack(link)).text).toContain('버전')
    expect(logged).toContainEqual({ event: 'hub_closed', code: 4426 })
    const from = performance.now()
    await hub.joined(2)
    expect(performance.now() - from).toBeGreaterThan(150)
  })

  test('창의 hook 토큰이 바뀌었으면 다시 연결하지 않고, 도구와 기록에 창을 다시 열라고 알린다', async () => {
    hub.onHello = () => SESSION_CLOSE.outdated
    const link = start()
    expect(await ack(link)).toMatchObject({ ok: false, text: expect.stringContaining('다시 열') })
    expect((await ack(link)).text).toContain('다시 열')
    expect(logged).toContainEqual({ event: 'hub_closed', code: 4403 })
    expect(logged).toContainEqual({ event: 'window_outdated', reason: expect.stringContaining('다시 열') })
    // 가장 긴 간격(300ms)의 두 배 동안 연결이 없다. 없는 일이라 기다릴 조건이 없다.
    await expect(until('두 번째 연결', () => hub.conns.length > 1, 600)).rejects.toThrow('제한 시간')
  })

  test.each([SESSION_CLOSE.taken, SESSION_CLOSE.protocol, SESSION_CLOSE.outdated])('답을 받지 못한 호출은 %i로 거절돼도 처리됐는지 알 수 없다고 알린다', async (code) => {
    const link = start()
    await hub.joined()
    hub.onCall = () => undefined
    const sent = ack(link)
    await until('첫 요청', () => hub.calls.length === 1)
    hub.onHello = () => code
    hub.conns[0]!.ws.terminate()
    const answer = await sent
    expect(answer).toMatchObject({ ok: false, text: expect.stringContaining(UNKNOWN) })
    expect((await ack(link)).text).not.toContain(UNKNOWN)
  })

  test.each([SESSION_CLOSE.unreadable, 1009])('%i로 닫히는 중에 부른 것은 붙잡아 두었다가 다음 연결로 보낸다', async (code) => {
    const link = start()
    await hub.joined()
    let during: ReturnType<typeof ack> | undefined
    const close = WebSocket.prototype.close
    // bridge 쪽 ws는 닫는다는 알림을 받으면 close를 부르고, 'close' 이벤트는 그 뒤에 온다.
    vi.spyOn(WebSocket.prototype, 'close').mockImplementation(function (this: WebSocket, ...args) {
      close.apply(this, args)
      if (!this.url || during) return
      expect(this.readyState).toBe(WebSocket.CLOSING)
      during = ack(link, 'm2')
    })
    hub.onCall = (_call, { ws }) => void ws.close(code)
    expect((await ack(link)).ok).toBe(false)
    hub.onCall = () => ({ ok: true, text: '받음' })
    expect(await until('닫히는 중의 호출', () => during)).toEqual({ ok: true, text: '받음' })
    expect(hub.conns.map((c) => c.got.flatMap((m) => (m.type === 'call' ? [m.args.message_id] : [])))).toEqual([['m1'], ['m2']])
  })

  test.each([SESSION_CLOSE.unreadable, 1009])('읽을 수 없는 요청(%i)은 다시 보내지 않고 알린다', async (code) => {
    const link = start()
    await hub.joined()
    hub.onCall = (_call, { ws }) => void ws.close(code)
    expect(await ack(link)).toMatchObject({ ok: false, text: expect.stringContaining('읽지 못했다') })
    hub.onCall = () => ({ ok: true, text: '' })
    // 그 사이에 부른 것은 다음 연결로 간다.
    expect((await ack(link, 'm2')).ok).toBe(true)
    expect(hub.calls.map((c) => c.args.message_id)).toEqual(['m1', 'm2'])
  })

  test('연결 뒤에 바로 끊기기를 되풀이하면 간격이 늘어난다', async () => {
    hub.onHello = () => 1011
    start()
    await hub.joined()
    const from = performance.now()
    await hub.joined(6)
    expect(performance.now() - from).toBeGreaterThan(200)
  })

  test('받아들여진 연결이 끊기면 간격을 처음부터 센다', async () => {
    hub.onHello = () => 1011
    start({ maxDelayMs: 5000 })
    // 20, 40, 80, 160, 320ms를 기다렸다. 다음은 640, 1280ms다.
    await hub.joined(6)
    hub.onHello = () => undefined
    await hub.joined(7)
    hub.send({ type: 'message', content: '확인', meta: { message_id: 'p', kind: 'probe' } })
    await until('확인 메시지', () => messages.length === 1)
    const from = performance.now()
    hub.conns.at(-1)!.ws.terminate()
    await hub.joined(8)
    expect(performance.now() - from).toBeLessThan(900)
  })
})

describe('도구 승인 요청', () => {
  test('바로 보내고, 답이 없어도 기한 안에 다시 연결되면 같은 id로 다시 보낸다', async () => {
    const link = start()
    await hub.joined()
    ask(link)
    const first = await until('요청', () => hub.asks[0])
    expect(first).toEqual({ type: 'permission_request', id: first.id, requestId: 'abcde', toolName: 'Bash', description: 'd', inputPreview: '{}' })
    hub.conns[0]!.ws.terminate()
    expect(await until('다시 온 요청', () => hub.asks[1])).toEqual(first)
    // Hub가 받았다고 답하면 더 보내지 않는다.
    hub.send({ type: 'result', id: first.id, ok: true, text: '' })
    await ack(link)
    hub.conns[1]!.ws.terminate()
    await hub.joined(3)
    await ack(link)
    expect(hub.asks).toHaveLength(2)
  })

  test('판정이 온 요청은 다시 보내지 않는다', async () => {
    const link = start()
    await hub.joined()
    ask(link, 'a')
    ask(link, 'b')
    await until('요청', () => hub.asks.length === 2)
    hub.send({ type: 'verdict', requestId: 'a', behavior: 'allow' })
    await until('판정', () => verdicts.length === 1)
    hub.conns[0]!.ws.terminate()
    await hub.joined(2)
    await ack(link)
    expect(hub.asks.map((a) => a.requestId)).toEqual(['a', 'b', 'b'])
  })

  test('Hub가 없는 동안의 요청은 기한이 지나면 보내지 않는다', async () => {
    await hub.stop()
    const link = start({ holdMs: 100 })
    ask(link, 'old')
    await until('기한', () => logged.some((l) => l.event === 'request_expired'))
    await hub.start()
    await hub.joined()
    ask(link, 'new')
    await until('요청', () => hub.asks.length > 0)
    expect(hub.asks.map((a) => a.requestId)).toEqual(['new'])
  })

  test('붙잡아 두는 수에 한도가 있고, 승인 요청이 도구 호출의 자리를 쓰지 않는다', async () => {
    await hub.stop()
    const link = start()
    for (let i = 0; i < 300; i++) ask(link, `a${i}`)
    const calls = Array.from({ length: 201 }, (_, i) => ack(link, `m${i}`))
    expect(await calls[200]).toMatchObject({ ok: false, text: expect.stringContaining('너무 많다') })
    await hub.start()
    expect((await Promise.all(calls)).filter((r) => r.ok)).toHaveLength(200)
    expect(hub.asks).toHaveLength(200)
    expect(logged.filter((l) => l.event === 'too_many_requests')).toHaveLength(101)
  })
})
