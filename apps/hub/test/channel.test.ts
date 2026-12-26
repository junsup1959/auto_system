import { createHash } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { type HubMessage, hubMessageSchema, SESSION_CLOSE } from '@hub/protocol'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { WebSocket } from 'ws'
import { writeTx } from '../src/db/lease.ts'
import type { Engine } from '../src/engine/engine.ts'
import { queueMessage } from '../src/engine/queue.ts'
import { startHub } from '../src/hub.ts'
import { openDb } from '../src/db/open.ts'
import { hubPaths } from '../src/config.ts'
import type { ChannelTransport } from '../src/session/channel.ts'
import { type Hub, setupHub } from './fakes.ts'
import { until } from './processes.ts'
import { call, makeRoot } from './server-client.ts'
import { asUser, bootSessions, Bridge, bridges, type Message, postHook, tokenOf } from './session-client.ts'

const ACK_SEC = 120
const PING_MS = 10_000
const work = (id = 'w', more = '') => `id: ${id}
name: 시험
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
steps:
  - { id: draft, kind: agent, goal: 보고서를 쓴다${more} }
`

let h: Hub
let app: FastifyInstance
let channel: ChannelTransport
let engine: Engine
let port: number
let errors: string[]
let sendMs: number | undefined

/** 지금의 DB로 Hub의 세션 쪽을 띄운다. */
async function boot(): Promise<void> {
  ({ channel, engine, app, port } = await bootSessions(h, { errors, sendMs, ackSec: ACK_SEC }))
}
async function shut(): Promise<void> {
  await app.close()
  await engine.stop()
}
/** Hub를 껐다 켠다. 껐다 켜는 사이에 할 일을 넣을 수 있다. */
async function reboot(between = () => {}): Promise<void> {
  await shut()
  h.restart()
  between()
  await boot()
}

beforeEach(async () => {
  // 10초 간격의 확인만 시험이 돌린다.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  errors = []
  bridges.length = 0
  sendMs = undefined
  h = setupHub()
  h.register(work())
  await boot()
})
afterEach(async () => {
  for (const { ws } of bridges) ws.terminate()
  await shut()
  h.close()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const token = (workId = 'w', kind = 'bridge') => readFileSync(join(h.tokens.folder(workId), `${kind}.token`), 'utf8')
async function connect(workId = 'w', options?: { autoPong?: boolean }): Promise<Bridge> {
  const bridge = new Bridge(port, token(workId), token(workId, 'hook'), options)
  await bridge.opened()
  return bridge
}
/** 연결하고 hello까지 마친 bridge */
async function joined(instanceId = 'i1', sessionId = 's1', workId = 'w', options?: { autoPong?: boolean }): Promise<Bridge> {
  const bridge = await connect(workId, options)
  bridge.hello(instanceId, sessionId)
  await until('hello 처리', () => channel.sessionKey(workId)?.startsWith(`${instanceId}:`), 5000)
  return bridge
}
/** 확인 메시지에 ack까지 한 bridge */
async function ready(instanceId = 'i1', sessionId = 's1', workId = 'w', options?: { autoPong?: boolean }): Promise<Bridge> {
  const bridge = await joined(instanceId, sessionId, workId, options)
  expect(await bridge.ack(await bridge.message('probe'))).toMatchObject({ ok: true })
  expect(channel.detail(workId)).toBe('connected')
  return bridge
}
async function leave(bridge: Bridge, workId = 'w'): Promise<void> {
  bridge.ws.close()
  // detail은 소켓이 닫히는 중에도 offline이다. Hub가 끊긴 것을 처리했는지는 저장한 상태로 안다.
  const stored = h.db.prepare('SELECT status FROM sessions WHERE work_id = ?').pluck()
  await until('끊김', () => channel.detail(workId) === 'offline' && stored.get(workId) === 'offline', 5000)
}
const row = () => h.db.prepare("SELECT * FROM sessions WHERE work_id = 'w'").get() as Record<string, unknown>
const probes = () => h.db.prepare("SELECT id, state, session_key FROM messages WHERE kind = 'probe' ORDER BY rowid").all() as { id: string; state: string; session_key: string }[]
const ping = (times = 1) => vi.advanceTimersByTime(PING_MS * times)
/** Hub가 보낸 ping의 pong까지 받았다. 같은 연결의 답은 순서대로 온다. */
async function settled(bridge: Bridge): Promise<void> {
  const pinged = new Promise((resolve) => bridge.ws.once('ping', resolve))
  ping()
  await pinged
  await bridge.call('없는 도구', {})
}
const eventCount = () => h.db.prepare('SELECT COUNT(*) FROM events').pluck().get() as number
const states = () => h.events('session.status').map((e: { to: string }) => e.to)
const at = () => ({ run_id: h.stepRow('draft').run_id, step_id: h.stepRow('draft').id })
const complete = () => ({ ...at(), outputs: [], summary: '끝' })
const startRun = () => {
  h.follow(engine.startRun('w', { requestId: `r${Math.random()}` }))
  return engine.tick()
}

describe('확인 메시지', () => {
  test('연결하면 확인 메시지만 가고, ack가 오면 기다리던 지시가 나간다', async () => {
    await startRun()
    expect(h.run()).toBe('waiting_session')
    const bridge = await joined()
    const probe = await bridge.message('probe')
    expect([channel.detail('w'), channel.status('w'), channel.sessionKey('w')]).toEqual(['checking', 'offline', 'i1:s1'])
    expect(probe.meta).toEqual({ message_id: probes()[0]!.id, kind: 'probe' })
    expect(probe.content).toContain('ack')
    expect(row()).toMatchObject({ session_id: 's1', instance_id: 'i1', ready_at: null, status: 'checking' })
    await engine.tick()
    await expect(channel.send('w', { messageId: 'x', kind: 'note', body: 'b' })).rejects.toThrow('연결되어 있지')
    expect(bridge.kinds()).toEqual(['probe'])

    expect(await bridge.ack(probe)).toMatchObject({ ok: true })
    expect([channel.detail('w'), channel.status('w')]).toEqual(['connected', 'connected'])
    expect(probes()).toEqual([{ id: probe.meta.message_id, state: 'done', session_key: 'i1:s1' }])
    expect(row()).toMatchObject({ ready_at: h.clock.now(), status: 'connected', last_seen_at: h.clock.now() })
    const instruction = await bridge.message('instruction')
    expect(instruction.meta).toMatchObject(at())
    expect(instruction.content).toContain('보고서를 쓴다')
    expect(await bridge.ack(instruction)).toMatchObject({ ok: true })
    expect(await bridge.call('complete_step', complete())).toMatchObject({ ok: true })
    // 보고를 받으면 시키지 않아도 끝까지 간다.
    await until('실행의 끝', () => h.run() === 'succeeded', 5000)
    expect(states()).toEqual(['checking', 'connected'])
  })

  test('기한 안에 ack가 없으면 채널 미등록으로 알리고, 그 뒤에 와도 연결된다', async () => {
    const bridge = await joined()
    const probe = await bridge.message('probe')
    h.clock.advance(ACK_SEC * 1000 - 1)
    await settled(bridge)
    expect(channel.detail('w')).toBe('checking')
    h.clock.advance(1)
    await settled(bridge)
    await settled(bridge)
    expect([channel.detail('w'), channel.status('w'), row().status, probes()[0]!.state]).toEqual(['no_channel', 'offline', 'no_channel', 'unconfirmed'])
    expect(h.events('sessions.channel_missing')).toEqual([{ id: probe.meta.message_id }])
    expect(await bridge.ack(probe)).toMatchObject({ ok: true })
    expect(channel.detail('w')).toBe('connected')
  })

  test('채널 미등록인 동안 5분마다 같은 확인 메시지를 다시 보내, 다시 연결하지 않아도 풀린다', async () => {
    const bridge = await joined()
    const probe = await bridge.message('probe')
    h.clock.advance(ACK_SEC * 1000)
    await settled(bridge)
    // 처음 보낸 때부터 5분이다.
    h.clock.advance(300_000 - ACK_SEC * 1000 - 1)
    await settled(bridge)
    expect(bridge.kinds()).toEqual(['probe'])
    for (let count = 2; count <= 3; count++) {
      h.clock.advance(count === 2 ? 1 : 300_000)
      await settled(bridge)
      await settled(bridge)
      expect(bridge.messages).toEqual(Array(count).fill(probe))
    }
    expect([channel.detail('w'), h.events('sessions.channel_missing').length, states()]).toEqual(['no_channel', 1, ['checking', 'no_channel']])
    await bridge.ack(probe)
    expect(channel.detail('w')).toBe('connected')
  })

  test('같은 bridge가 다시 연결하면 확인을 되풀이하지 않는다. Hub를 다시 켜도 같다', async () => {
    await leave(await ready())
    expect(channel.sessionKey('w')).toBeUndefined()
    const again = await joined()
    expect(channel.detail('w')).toBe('connected')
    await settled(again)
    expect(again.got.filter((m) => m.type === 'message')).toEqual([])
    await reboot()
    expect(await again.closed()).toBe(1001)
    expect([channel.detail('w'), row().status]).toEqual(['offline', 'offline'])
    await joined()
    expect(channel.detail('w')).toBe('connected')
    expect(probes()).toHaveLength(1)
  })

  test('ack하기 전에 끊기면 사라졌을 수 있어 같은 확인 메시지를 다시 보낸다', async () => {
    const first = await joined()
    const probe = await first.message('probe')
    await reboot(() => h.clock.advance(ACK_SEC * 1000))
    const second = await joined()
    expect(await second.message('probe')).toEqual(probe)
    // 다시 보낸 때부터 기한을 센다.
    await settled(second)
    expect(channel.detail('w')).toBe('checking')
    h.clock.advance(ACK_SEC * 1000)
    await settled(second)
    expect(channel.detail('w')).toBe('no_channel')
    await leave(second)
    const third = await joined()
    expect(await third.message('probe')).toEqual(probe)
    expect(channel.detail('w')).toBe('no_channel')
    expect(h.events('sessions.channel_missing')).toHaveLength(1)
    await third.ack(probe)
    expect([channel.detail('w'), probes().length]).toEqual(['connected', 1])
  })

  test('새 bridge는 새로 확인하고, 앞 세션의 확인 메시지에 ack해도 연결되지 않는다', async () => {
    const first = await joined()
    const old = await first.message('probe')
    await leave(first)
    const second = await joined('i2')
    const probe = await second.message('probe')
    expect(probe.meta.message_id).not.toBe(old.meta.message_id)
    expect(probes().map((p) => p.state)).toEqual(['cancelled', 'sent'])
    expect(await second.ack(old)).toMatchObject({ ok: false })
    expect(channel.detail('w')).toBe('checking')
    await second.ack(probe)
    await leave(second)
    // 이미 끝난 확인도 새 bridge의 것이 아니다.
    const third = await joined('i3')
    expect(await third.ack(probe)).toMatchObject({ ok: true })
    expect(channel.detail('w')).toBe('checking')
  })

  test('새 세션이 연결되면 다시 시작하라는 표시가 없어지고, 같은 세션이 다시 연결된 것이면 그대로다', async () => {
    const flag = () => h.db.prepare("SELECT restart_required FROM works WHERE id = 'w'").pluck().get()
    const need = () => h.db.prepare('UPDATE works SET restart_required = 1').run()
    await leave(await ready())
    need()
    await leave(await joined())
    expect(flag()).toBe(1)
    const second = await joined('i2')
    expect(flag()).toBe(1)
    await second.ack(await second.message('probe'))
    expect(flag()).toBe(0)
  })

  test('세션을 연 뒤에 바꾼 정의는 그 세션에 없으므로 다시 시작하라는 표시를 지우지 않는다', async () => {
    const bridge = await joined()
    h.clock.advance(1)
    h.works.update('w', 1, work().replace('document', 'research'), {})
    expect(h.db.prepare('SELECT restart_required FROM works').pluck().get()).toBe(1)
    await bridge.ack(await bridge.message('probe'))
    expect(channel.detail('w')).toBe('connected')
    expect(h.db.prepare('SELECT restart_required FROM works').pluck().get()).toBe(1)
  })
})

describe('연결의 수명', () => {
  test('먼저 연 세션이 살아 있으면 다른 세션은 4409로 거절하고, 먼저 연 세션은 그대로다', async () => {
    const first = await ready()
    const before = [eventCount(), row()]
    const second = await connect()
    expect(channel.openCount()).toBe(2)
    second.hello('i2', 's2')
    expect(await second.closed()).toBe(SESSION_CLOSE.taken)
    expect([eventCount(), row()]).toEqual(before)
    expect([channel.openCount(), channel.detail('w'), channel.sessionKey('w'), first.code]).toEqual([1, 'connected', 'i1:s1', undefined])
    await channel.send('w', { messageId: 'x', kind: 'note', body: 'b' })
    await first.message('note')
  })

  test('ping에 두 번 답이 없으면 끊고 새 세션을 받는다', async () => {
    await ready('i1', 's1', 'w', { autoPong: false })
    ping(2)
    expect(channel.detail('w')).toBe('connected')
    const early = await connect()
    early.hello('i2', 's2')
    expect(await early.closed()).toBe(SESSION_CLOSE.taken)
    ping()
    expect([channel.detail('w'), row().status]).toEqual(['offline', 'offline'])
    await ready('i2', 's2')
  })

  test('ping에 답하는 세션은 오래 조용해도 끊지 않는다', async () => {
    const bridge = await ready()
    for (let i = 0; i < 5; i++) await settled(bridge)
    expect([channel.detail('w'), bridge.code]).toEqual(['connected', undefined])
  })

  test('같은 bridge의 새 연결은 앞의 연결을 밀어낸다', async () => {
    const first = await ready()
    const second = await connect()
    second.hello()
    expect(await first.closed()).toBe(SESSION_CLOSE.replaced)
    expect([channel.detail('w'), channel.openCount()]).toEqual(['connected', 1])
    await channel.send('w', { messageId: 'x', kind: 'note', body: 'b' })
    await second.message('note')
    expect(states()).toEqual(['checking', 'connected'])
  })

  test('끊기면 하던 실행이 세션을 기다리고, 다시 연결되면 이어 간다', async () => {
    const bridge = await ready()
    await startRun()
    await bridge.ack(await bridge.message('instruction'))
    await leave(bridge)
    expect(h.run()).toBe('waiting_session')
    const again = await joined()
    expect(h.run()).toBe('running')
    await settled(again)
    // 세션을 새로 연 것이 아니다.
    expect(again.kinds()).toEqual([])
  })

  test('상대가 닫기를 보냈으면 소켓이 아직 남아 있어도 지시를 보내지 않는다', async () => {
    const bridge = await ready()
    // 읽지 않으므로 Hub의 닫기에 답하지 않는다.
    bridge.ws.pause()
    bridge.ws.close()
    await until('닫는 중', () => channel.detail('w') === 'offline', 5000)
    expect([channel.openCount(), channel.status('w')]).toEqual([1, 'offline'])
    await expect(channel.send('w', { messageId: 'x', kind: 'note', body: 'b' })).rejects.toThrow('연결되어 있지')
    await startRun()
    expect(h.run()).toBe('waiting_session')
    expect(h.db.prepare("SELECT COUNT(*) FROM messages WHERE kind = 'instruction'").pluck().get()).toBe(0)
  })

  test('hello를 보내지 않는 연결은 닫는다', async () => {
    const bridge = await connect()
    expect([channel.openCount(), channel.detail('w')]).toEqual([1, 'offline'])
    ping(2)
    expect(await bridge.closed()).toBe(SESSION_CLOSE.noHello)
    expect(channel.openCount()).toBe(0)
  })

  test.each<[string, (b: Bridge) => void, number]>([
    ['JSON이 아닌 것', (b) => b.ws.send('{'), SESSION_CLOSE.unreadable],
    ['이진 메시지', (b) => b.ws.send(Buffer.from('{}')), SESSION_CLOSE.unreadable],
    ['모르는 종류', (b) => b.send({ type: '?' }), SESSION_CLOSE.unreadable],
    ['두 번째 hello', (b) => b.hello(), SESSION_CLOSE.unreadable],
    ['너무 긴 요청 id', (b) => b.send({ type: 'call', id: 'x'.repeat(201), tool: 'ack', args: {} }), SESSION_CLOSE.unreadable],
    ['1MB를 넘는 메시지', (b) => b.ws.send('x'.repeat(1024 * 1024 + 1)), 1009],
  ])('읽을 수 없는 메시지는 그 연결만 닫는다: %s', async (_name, send, code) => {
    h.register(work('w2'))
    const other = await ready('i9', 's9', 'w2')
    const bridge = await ready()
    send(bridge)
    expect(await bridge.closed()).toBe(code)
    await until('끊김', () => channel.detail('w') === 'offline')
    expect(await other.call('ack', { message_id: probes()[0]!.id })).toMatchObject({ ok: true })
  })

  test('hello 앞의 요청과 모르는 규격은 받지 않는다', async () => {
    const early = await connect()
    early.send({ type: 'call', id: 'c', tool: 'ack', args: {} })
    expect(await early.closed()).toBe(SESSION_CLOSE.unreadable)
    const newer = await connect()
    newer.hello('i1', 's1', 2)
    expect(await newer.closed()).toBe(SESSION_CLOSE.protocol)
    expect(row()).toBeUndefined()
  })

  test('bridge 토큰이 바뀌거나 폐기되면 곧 4401로 닫고, hook 토큰이 그대로인 창은 새 토큰으로 확인 없이 이어진다', async () => {
    const bridge = await ready()
    rmSync(join(h.tokens.folder('w'), 'bridge.token'))
    h.tokens.ensure('w')
    expect(await bridge.closed()).toBe(SESSION_CLOSE.revoked)
    expect(channel.detail('w')).toBe('offline')
    const again = await joined()
    expect(channel.detail('w')).toBe('connected')
    h.works.setStatus('w', 'archived')
    expect(await again.closed()).toBe(SESSION_CLOSE.revoked)
    expect(channel.openCount()).toBe(0)
  })

  test('업무를 보관했다가 다시 켜면 열려 있던 창은 4403으로 거절하고, 새로 연 창은 지시를 받고 hook도 통한다', async () => {
    const old = await ready()
    const oldHook = token('w', 'hook')
    h.works.setStatus('w', 'archived')
    expect(await old.closed()).toBe(SESSION_CLOSE.revoked)
    h.works.setStatus('w', 'active')
    await startRun()

    const outdated = new Bridge(port, token(), oldHook)
    await outdated.opened()
    outdated.hello()
    expect(await outdated.closed()).toBe(SESSION_CLOSE.outdated)
    expect(outdated.reason).toContain('다시 여세요')
    await engine.tick()
    expect([channel.detail('w'), row().status, outdated.got]).toEqual(['offline', 'offline', []])
    expect((await postHook(h, port, 'Stop', {}, { token: oldHook })).status).toBe(401)

    const reopened = await ready('i2')
    expect(await reopened.message('instruction')).toBeDefined()
    expect((await postHook(h, port, 'PreToolUse', { tool_name: 'Bash', tool_use_id: 't' }, { windowId: 'w-i2' })).status).toBe(200)
  })

  test.each([['없으면', undefined], ['다른 종류의 것이면', 'bridge'], ['다른 업무의 것이면', 'w2'], ['읽을 수 없으면', 'x']])('hello의 hook 토큰 해시가 %s 4403으로 거절한다', async (_name, given) => {
    h.register(work('w2'))
    const hashOf = (text: string) => createHash('sha256').update(text).digest('hex')
    const bridge = await connect()
    bridge.hookTokenHash = given === 'bridge' ? hashOf(token()) : given === 'w2' ? hashOf(token('w2', 'hook')) : given
    bridge.hello()
    expect(await bridge.closed()).toBe(SESSION_CLOSE.outdated)
    expect([row(), channel.detail('w')]).toEqual([undefined, 'offline'])
  })

  test('연결된 채로 hook 토큰만 새로 만들어져도 그 창을 4403으로 끊는다', async () => {
    const bridge = await ready()
    rmSync(join(h.tokens.folder('w'), 'hook.token'))
    h.tokens.ensure('w')
    expect(await bridge.closed()).toBe(SESSION_CLOSE.outdated)
    expect(row().status).toBe('offline')
  })

  test('토큰이 통하지 않게 된 뒤에 온 요청은 처리하지 않는다', async () => {
    const bridge = await joined()
    const probe = await bridge.message('probe')
    // 커밋 알림을 거치지 않은 변경도 요청할 때 안다.
    h.db.prepare('UPDATE work_tokens SET revoked_at = 1').run()
    bridge.send({ type: 'call', id: 'c', tool: 'ack', args: { message_id: probe.meta.message_id } })
    expect(await bridge.closed()).toBe(SESSION_CLOSE.revoked)
    expect(probes()[0]!.state).toBe('sent')
  })

  test('닫는 중에는 1001로 끊고 새 연결은 503이다', async () => {
    const bridge = await ready()
    const before = eventCount()
    channel.close()
    expect([channel.detail('w'), channel.openCount()]).toEqual(['offline', 0])
    const status = await new Promise((resolve, reject) => {
      request({
        host: '127.0.0.1', port, path: '/session', agent: false,
        headers: { authorization: `Bearer ${token()}`, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
      }, (res) => {
        res.resume()
        resolve(res.statusCode)
      }).on('error', reject).end()
    })
    expect(status).toBe(503)
    expect(await bridge.closed()).toBe(1001)
    // 끄는 것은 세션이 떠난 것이 아니다.
    expect(eventCount()).toBe(before)
  })
})

describe('보내기', () => {
  test('상대가 읽지 않아도 기한 안에 끝나고 그 연결을 끊는다', async () => {
    await shut()
    sendMs = 50
    await boot()
    const bridge = await ready()
    bridge.ws.pause()
    // 처음 몇 개는 운영체제가 받아 둔다.
    const sendMany = async () => {
      for (let i = 0; i < 20; i++) await channel.send('w', { messageId: 'x', kind: 'note', body: 'x'.repeat(20 * 1024 * 1024) })
    }
    await expect(sendMany()).rejects.toThrow('시간')
    expect(channel.detail('w')).toBe('offline')
  })

  test('도구 승인의 답을 보낸다', async () => {
    const bridge = await ready()
    await channel.answerPermission('w', 'p1', 'deny')
    await until('승인의 답', () => bridge.got.find((m) => m.type === 'verdict'))
    expect(bridge.got.at(-1)).toEqual({ type: 'verdict', requestId: 'p1', behavior: 'deny' })
  })
})

describe('도구 호출', () => {
  test('같은 id가 다시 오면 처리는 한 번이고 같은 답이 다시 간다', async () => {
    const bridge = await ready()
    await startRun()
    const instruction = await bridge.message('instruction')
    const ack = vi.spyOn(engine, 'ack')
    const first = await bridge.ack(instruction, 'same')
    expect(await bridge.ack(instruction, 'same')).toEqual(first)
    await leave(bridge)
    const again = await joined()
    expect(await again.ack(instruction, 'same')).toEqual(first)
    expect(ack).toHaveBeenCalledTimes(1)
    // 거절한 답도 같다.
    const report = { ...complete(), run_id: '없음' }
    const refused = await again.call('complete_step', report, 'bad')
    expect(refused).toMatchObject({ ok: false, text: expect.stringContaining('이 업무에 없는 단계') })
    expect(await again.call('complete_step', report, 'bad')).toEqual(refused)
    // 같은 id의 다른 요청에는 앞의 답을 주지 않는다.
    expect(await again.call('complete_step', complete(), 'same')).toMatchObject({ ok: false, text: expect.stringContaining('이미 쓴') })
    // bridge가 다르면 같은 id라도 다른 요청이다.
    await leave(again)
    const other = await ready('i2')
    await other.ack(instruction, 'same')
    expect(ack).toHaveBeenCalledTimes(3)
  })

  test('기억하는 답은 업무마다 최근 1,000개다', async () => {
    const bridge = await ready()
    const missing = (id: string) => bridge.send({ type: 'call', id, tool: 'ack', args: { message_id: '없음' } })
    const ack = vi.spyOn(engine, 'ack')
    for (let i = 0; i < 1001; i++) missing(`n${i}`)
    await until('답', () => bridge.results('n1000').length === 1)
    missing('n1')
    await until('답', () => bridge.results('n1').length === 2)
    expect(ack).toHaveBeenCalledTimes(1001)
    missing('n0')
    await until('답', () => bridge.results('n0').length === 2)
    expect(ack).toHaveBeenCalledTimes(1002)
  })

  test('Hub를 다시 켠 뒤 같은 요청이 다시 와도 결과는 하나다', async () => {
    let bridge = await ready()
    const restart = async () => {
      await reboot()
      bridge = await joined()
    }
    await startRun()
    const instruction = await bridge.message('instruction')
    const question = { ...at(), question: '무엇을?', options: ['가', '나'] }
    for (const [tool, args] of [
      ['ack', { message_id: instruction.meta.message_id }], ['request_decision', question],
    ] as const) {
      const first = await bridge.call(tool, args, tool)
      expect(first).toMatchObject({ ok: true })
      // 터미널에 쓴 답은 Hub에 오지 않으므로, 어디서 답하는지 세션이 알아야 한다.
      if (tool === 'request_decision') expect(first.text).toContain('Hub(웹)')
      const before = h.db.prepare('SELECT state FROM messages UNION ALL SELECT state FROM approvals').all()
      await restart()
      expect(await bridge.call(tool, args, tool)).toMatchObject({ ok: true })
      expect(h.db.prepare('SELECT state FROM messages UNION ALL SELECT state FROM approvals').all()).toEqual(before)
    }
    engine.answerDecision(h.db.prepare('SELECT id FROM approvals').pluck().get() as string, '가', { user: 'me' })
    const report = complete()
    expect(await bridge.call('complete_step', report, 'done')).toMatchObject({ ok: true })
    await engine.tick()
    await restart()
    expect(await bridge.call('complete_step', report, 'done')).toMatchObject({ ok: true })
    expect(h.run()).toBe('succeeded')
    await startRun()
    const reason = { ...at(), reason: '없다' }
    await bridge.message('instruction')
    expect(await bridge.call('fail_step', reason, 'fail')).toMatchObject({ ok: true })
    await restart()
    expect(await bridge.call('fail_step', reason, 'fail')).toMatchObject({ ok: true })
    expect([h.run(), h.attempts('draft')]).toEqual(['failed', 1])
  })

  test('질문, 선택지, 요약, 산출물 이름, 실패 이유의 토큰은 가려서 저장한다. 실패 이유는 이벤트에 없고 실행 상세에만 있다', async () => {
    const [bridge, secret] = [await ready(), token('w', 'hook')]
    /** 이벤트까지 모든 표의 내용 */
    const stored = () => {
      const tables = h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[]
      return JSON.stringify(tables.map((table) => h.db.prepare(`SELECT * FROM "${table}"`).all()))
    }
    await startRun()
    await bridge.ack(await bridge.message('instruction'))
    const question = { ...at(), question: `이 값? ${secret}`, options: [`가 ${secret}`, '나'] }
    // 가리면 같아지는 선택지는 어느 것을 골랐는지 알 수 없다.
    const same = await bridge.call('request_decision', { ...question, options: [secret, token()] })
    expect(same).toMatchObject({ ok: false, text: expect.stringContaining('같아집니다') })
    expect(h.db.prepare('SELECT COUNT(*) FROM approvals').pluck().get()).toBe(0)

    expect(await bridge.call('request_decision', question, 'q')).toMatchObject({ ok: true })
    await reboot()
    const again = await joined()
    expect(await again.call('request_decision', question, 'q')).toMatchObject({ ok: true })
    const asked = h.db.prepare('SELECT id, payload FROM approvals').get() as { id: string; payload: string }
    expect(JSON.parse(asked.payload)).toEqual({ question: '이 값? [가림]', options: ['가 [가림]', '나'] })
    expect(engine.answerDecision(asked.id, '가 [가림]', { user: 'me' })).toMatchObject({ applied: true })
    expect(await again.call('complete_step', { ...at(), outputs: [`${secret}.md`], summary: `끝 ${secret}` })).toMatchObject({ ok: true })
    expect(JSON.parse(h.stepRow('draft').result!)).toMatchObject({ summary: '끝 [가림]', reportedOutputs: ['[가림].md'] })
    await engine.tick()

    await startRun()
    await until('두 번째 지시', () => again.kinds().includes('instruction'))
    const run = at().run_id
    expect(await again.call('fail_step', { ...at(), reason: `원본이 비었다 ${secret}` })).toMatchObject({ ok: true })
    expect(stored()).not.toContain(secret)
    expect(JSON.stringify(h.db.prepare('SELECT * FROM events').all())).not.toContain('원본이 비었다')
    const { body } = await asUser(h, port)('GET', `/api/runs/${run}`)
    expect(body.steps[0]).toMatchObject({ status: 'failed', result: { reason: '원본이 비었다 [가림]' } })

    h.works.setStatus('w', 'archived')
    h.works.setStatus('w', 'trashed')
    await h.works.purge('w')
    expect(stored()).not.toContain('원본이 비었다')
  })

  test('다른 업무의 실행, 단계, 메시지는 답으로 거절하고 아무것도 바꾸지 않는다', async () => {
    h.register(work('w2'))
    const [mine, other] = [await ready(), await ready('i2', 's2', 'w2')]
    await startRun()
    const instruction = await mine.message('instruction')
    // last_seen_at만 남을 수 있다.
    const before = eventCount()
    for (const [tool, args] of [
      ['ack', { message_id: instruction.meta.message_id }], ['ack', { message_id: probes()[0]!.id }], ['complete_step', complete()],
      ['reply', { message_id: instruction.meta.message_id, text: '답' }], ['fail_step', { ...at(), reason: 'r' }], ['request_decision', { ...at(), question: 'q', options: [] }],
    ] as const) {
      expect(await other.call(tool, args)).toMatchObject({ ok: false, text: expect.stringContaining('이 업무에 없는') })
    }
    expect([eventCount(), h.run()]).toEqual([before, 'running'])
  })

  test('모르는 도구와 틀린 입력은 연결을 끊지 않고 고칠 점을 알린다', async () => {
    const bridge = await ready()
    for (const tool of ['nope', 'toString']) expect(await bridge.call(tool, { message_id: 'm', text: 't' })).toMatchObject({ ok: false })
    expect(await bridge.call('complete_step', { run_id: 'r' })).toMatchObject({ ok: false, text: expect.stringContaining('step_id') })
    const long = await bridge.call('ack', { message_id: 'x'.repeat(500_000) })
    expect(long.ok).toBe(false)
    expect(long.text.length).toBeLessThan(3000)
    expect(bridge.code).toBeUndefined()
  })

  test('처리하다 난 오류는 실패로 답하고 기억하지 않아 다시 하면 된다', async () => {
    const bridge = await ready()
    vi.spyOn(engine, 'ack').mockImplementationOnce(() => { throw new Error('secret-detail') })
    const failed = await bridge.ack({ meta: { message_id: probes()[0]!.id } } as Message, 'x')
    expect(failed).toMatchObject({ ok: false, text: expect.stringContaining('내부 오류') })
    expect(failed.text).not.toContain('secret')
    expect(errors.join()).toContain('secret-detail')
    expect(await bridge.ack({ meta: { message_id: probes()[0]!.id } } as Message, 'x')).toMatchObject({ ok: true })
  })

  test('lease를 잃었으면 답하지 않고 1001로 끊어, bridge가 새 Hub에 다시 보내게 한다', async () => {
    const bridge = await joined()
    const probe = await bridge.message('probe')
    h.db.prepare("UPDATE leases SET holder = 'other'").run()
    bridge.send({ type: 'call', id: 'c', tool: 'ack', args: { message_id: probe.meta.message_id } })
    expect(await bridge.closed()).toBe(1001)
    expect(bridge.results('c')).toEqual([])
  })

  test('last_seen_at은 10초에 한 번만 쓴다', async () => {
    const bridge = await ready()
    const first = h.clock.now()
    h.clock.advance(9_999)
    await bridge.call('ack', { message_id: '없음' })
    expect(row().last_seen_at).toBe(first)
    h.clock.advance(1)
    await bridge.call('ack', { message_id: '없음' })
    expect(row().last_seen_at).toBe(first + 10_000)
    h.clock.advance(10_000)
    channel.sessionStarted('w', 's1')
    expect(row().last_seen_at).toBe(first + 20_000)
  })
})

describe('세션의 시작과 끝', () => {
  test('/clear로 세션이 바뀌면 키가 바뀌고 이어서 진행을 보낸다. 이전 세션의 늦은 끝은 무시한다', async () => {
    const bridge = await ready()
    await startRun()
    await bridge.ack(await bridge.message('instruction'))
    channel.sessionEnded('w', 's1')
    expect([channel.detail('w'), h.run()]).toEqual(['offline', 'waiting_session'])
    channel.sessionStarted('w', 's2')
    expect([channel.detail('w'), channel.sessionKey('w'), row().session_id]).toEqual(['connected', 'i1:s2', 's2'])
    channel.sessionEnded('w', 's1')
    expect(channel.detail('w')).toBe('connected')
    await bridge.ack(await bridge.message('continue'))
    expect(probes()).toHaveLength(1)
    // bridge는 처음 id를 계속 알리므로 hook이 알린 것을 쓴다.
    await leave(bridge)
    await joined('i1', 's1')
    expect(channel.sessionKey('w')).toBe('i1:s2')
    // 새 bridge가 알린 것은 지금 연 세션의 것이다.
    await leave(bridges.at(-1)!)
    await joined('i2', 's3')
    expect(channel.sessionKey('w')).toBe('i2:s3')
  })

  test('/clear 앞에서 붙잡아 둔 ack는 앞 세션의 것이라 이어서 진행이 간다', async () => {
    const bridge = await ready()
    await startRun()
    const instruction = await bridge.message('instruction')
    channel.sessionStarted('w', 's2')
    expect(await bridge.ack(instruction)).toMatchObject({ ok: true })
    await bridge.message('continue')
  })

  test('ack하기 전에 세션이 바뀌면 새 세션에 같은 확인 메시지를 다시 보내고 기한을 다시 센다', async () => {
    const bridge = await joined()
    const probe = await bridge.message('probe')
    h.clock.advance(ACK_SEC * 1000 - 1)
    channel.sessionEnded('w', 's1')
    channel.sessionStarted('w', 's2')
    expect(channel.detail('w')).toBe('checking')
    await until('두 번째 확인 메시지', () => bridge.kinds().length === 2, 5000)
    expect(bridge.messages[1]).toEqual(probe)
    expect(probes()).toEqual([{ id: probe.meta.message_id, state: 'sent', session_key: 'i1:s2' }])
    h.clock.advance(ACK_SEC * 1000 - 1)
    await settled(bridge)
    expect(channel.detail('w')).toBe('checking')
    await bridge.ack(bridge.messages[1]!)
    expect([channel.detail('w'), channel.sessionKey('w')]).toEqual(['connected', 'i1:s2'])
    // 확인을 마친 뒤의 /clear에는 보내지 않는다.
    channel.sessionStarted('w', 's3')
    await settled(bridge)
    expect(bridge.kinds()).toEqual(['probe', 'probe'])
  })

  test('채널 미등록인 동안 /clear를 해도 새 세션에 다시 묻고, 알림은 되풀이하지 않는다', async () => {
    const bridge = await joined()
    await bridge.message('probe')
    h.clock.advance(ACK_SEC * 1000)
    await settled(bridge)
    channel.sessionStarted('w', 's2')
    await until('두 번째 확인 메시지', () => bridge.kinds().length === 2, 5000)
    expect([channel.detail('w'), h.events('sessions.channel_missing').length]).toEqual(['no_channel', 1])
    await bridge.ack(bridge.messages[1]!)
    expect(channel.detail('w')).toBe('connected')
  })

  /** 10초 확인을 한 번 돌리고, Hub가 그 pong을 처리할 때까지 기다린다. 요청은 보내지 않는다. */
  async function answered(): Promise<void> {
    const ponged = vi.spyOn(channel as unknown as { ponged(): void }, 'ponged')
    ping()
    await until('pong', () => ponged.mock.calls.length > 0, 5000)
    ponged.mockRestore()
  }

  test.each<[string, (bridge: Bridge) => Promise<Bridge>]>([
    ['SessionStart', async (bridge) => {
      channel.sessionStarted('w', 's2')
      return bridge
    }],
    ['새 bridge', async (bridge) => {
      await leave(bridge)
      return ready('i2', 's2')
    }],
  ])('SessionEnd 뒤에는 ping에 답해도 지시를 보내지 않고, %s 뒤에 보낸다', async (_name, back) => {
    const bridge = await ready()
    channel.sessionEnded('w', 's1')
    await answered()
    expect(channel.detail('w')).toBe('offline')
    await startRun()
    h.clock.advance(4_999)
    await answered()
    await engine.tick()
    expect([channel.detail('w'), h.run(), bridge.kinds()]).toEqual(['offline', 'waiting_session', ['probe']])
    const next = await back(bridge)
    await next.message('instruction')
    expect(h.db.prepare("SELECT session_key FROM messages WHERE kind = 'instruction'").pluck().all()).toEqual([channel.sessionKey('w')])
    expect(next.kinds()).toEqual(['probe', 'instruction'])
  })

  test('SessionEnd 뒤 5초가 지나 보낸 ping에 답하거나 요청을 보내면 다시 연결된 것으로 본다', async () => {
    const bridge = await ready()
    channel.sessionEnded('w', 's1')
    await expect(channel.send('w', { messageId: 'x', kind: 'note', body: 'b' })).rejects.toThrow()
    h.clock.advance(5_000)
    await answered()
    await until('다시 연결', () => channel.detail('w') === 'connected', 5000)
    channel.sessionEnded('w', 's1')
    await bridge.call('ack', { message_id: '없음' })
    expect(channel.detail('w')).toBe('connected')
  })

  test('SessionEnd 앞에 보낸 ping의 답은 5초 뒤에 와도 세지 않는다', async () => {
    const bridge = await ready('i1', 's1', 'w', { autoPong: false })
    const pings: Buffer[] = []
    bridge.ws.on('ping', (data) => pings.push(data))
    ping()
    channel.sessionEnded('w', 's1')
    h.clock.advance(5_000)
    ping()
    await until('ping 두 번', () => pings.length === 2, 5000)
    const ponged = vi.spyOn(channel as unknown as { ponged(): void }, 'ponged')
    bridge.ws.pong(pings[0])
    await until('늦은 pong', () => ponged.mock.calls.length === 1, 5000)
    expect(channel.detail('w')).toBe('offline')
    bridge.ws.pong(pings[1])
    await until('다시 연결', () => channel.detail('w') === 'connected', 5000)
  })

  test('같은 창에서 bridge만 다시 뜨면 /clear로 바뀐 세션을 이어받는다', async () => {
    const first = await ready()
    channel.sessionStarted('w', 's2')
    await leave(first)
    const again = await connect()
    // bridge는 창을 열 때의 id만 안다.
    again.hello('i2', 's1', 1, 'w-i1')
    await again.message('probe')
    expect([channel.sessionKey('w'), row()]).toEqual(['i2:s2', expect.objectContaining({ session_id: 's2', window_id: 'w-i1' })])
  })

  test('같은 창에서 띄운 다른 Claude의 bridge도 4409로 거절한다', async () => {
    await ready()
    const nested = await connect()
    nested.hello('i2', 's1', 1, 'w-i1')
    expect(await nested.closed()).toBe(SESSION_CLOSE.taken)
    expect(row()).toMatchObject({ instance_id: 'i1', status: 'connected' })
  })
})

describe('Hub를 켠 직후의 자리', () => {
  const HOLD = 10_000

  test('앞의 세션이 끝났다고 알려지지 않았으면 10초 동안 다른 세션을 4409로 거절한다', async () => {
    await ready()
    await reboot()
    channel.listening()
    const second = await connect()
    second.hello('i2', 's2')
    expect(await second.closed()).toBe(SESSION_CLOSE.taken)
    expect(row()).toMatchObject({ instance_id: 'i1', session_id: 's1' })
    // 앞의 세션은 확인 없이 돌아온다. 그 뒤에 나가면 새 세션을 바로 받는다.
    const first = await joined()
    expect(channel.detail('w')).toBe('connected')
    await leave(first)
    await joined('i2', 's2')
  })

  test('10초가 지나면 받는다', async () => {
    await ready()
    await reboot()
    channel.listening()
    h.clock.advance(HOLD)
    await joined('i2', 's2')
  })

  test('끝났다고 알린 세션의 자리는 바로 내준다. 연결이 먼저 끊겨도, Hub를 켠 뒤에 알려도 같다', async () => {
    await leave(await ready())
    channel.sessionEnded('w', 's1')
    await reboot()
    channel.listening()
    const second = await ready('i2', 's2')
    await reboot()
    channel.listening()
    channel.sessionEnded('w', 's2')
    await joined('i3', 's3')
    expect(second.code).toBe(1001)
  })

  test('/clear 뒤에 이어진 세션은 끝난 것이 아니다', async () => {
    await ready()
    channel.sessionEnded('w', 's1')
    channel.sessionStarted('w', 's2')
    await reboot()
    channel.listening()
    const other = await connect()
    other.hello('i2', 's9')
    expect(await other.closed()).toBe(SESSION_CLOSE.taken)
  })
})

describe('세션을 열기 전에 묻는 것(/hooks/launch)', () => {
  const ask = (workId = 'w', secret = tokenOf(h, workId, 'hook')) =>
    call(port, 'GET', '/hooks/launch', { host: `127.0.0.1:${port}`, authorization: `Bearer ${secret}` })

  test('연 적이 없으면 sessionId가 없고, 열었다 닫았으면 마지막 세션의 id를 준다', async () => {
    const first = { workspace: join(h.dirs.workspaces, 'w'), sessionId: null, model: 'opus', maxSubagents: 2, state: 'active', agent: true, free: 6 }
    expect(await ask()).toMatchObject({ status: 200, body: first })
    const bridge = await ready()
    channel.sessionStarted('w', 's2')
    await leave(bridge)
    expect((await ask()).body).toEqual({ ...first, sessionId: 's2' })
    h.works.setStatus('w', 'paused')
    expect((await ask()).body).toMatchObject({ state: 'paused' })
  })

  test('토큰이 없는 업무는 수만 알리고, 어느 업무인지는 답하지 않는다', async () => {
    const look = () => call(port, 'GET', '/internal/sessions', { host: `127.0.0.1:${port}` })
    expect(await look()).toMatchObject({ status: 200, body: { missing: 0 } })
    rmSync(join(h.tokens.folder('w'), 'hook.token'))
    expect((await look()).body).toEqual({ missing: 1 })
  })

  test('hook 토큰만 받는다', async () => {
    expect((await ask('w', token('w', 'bridge'))).status).toBe(401)
    expect((await ask('w', 'x')).status).toBe(401)
  })

  test('이미 열려 있으면 확인 전이거나 /clear 중이어도 409다', async () => {
    await joined()
    expect(await ask()).toMatchObject({ status: 409, body: { reason: 'open', error: expect.stringContaining('w') } })
    channel.sessionEnded('w', 's1')
    expect((await ask()).status).toBe(409)
  })

  test('Hub를 켠 직후에는 앞의 창이 돌아올 자리도 열린 것으로 본다', async () => {
    await ready()
    await reboot()
    channel.listening()
    expect((await ask()).body).toMatchObject({ reason: 'open' })
    h.clock.advance(10_000)
    expect((await ask()).status).toBe(200)
  })

  test('maxOpenSessions를 채우면 다른 업무는 409다', async () => {
    for (let i = 1; i <= 6; i++) h.register(work(`w${i}`))
    for (let i = 1; i <= 5; i++) await joined(`i${i}`, `s${i}`, `w${i}`)
    expect((await ask()).body).toMatchObject({ free: 1 })
    await joined('i6', 's6', 'w6')
    expect(await ask()).toMatchObject({ status: 409, body: { reason: 'limit', error: expect.stringContaining('maxOpenSessions') } })
    expect((await ask('w6')).body).toMatchObject({ reason: 'open' })
  })
})

test('취소는 멈춘 업무의 세션에도 간다', async () => {
  const bridge = await ready()
  h.works.setStatus('w', 'paused')
  writeTx(h.ctx, () => queueMessage(h.ctx, { workId: 'w', kind: 'cancel', body: '그만' }))
  await engine.tick()
  await bridge.message('cancel')
})

test('실제 Hub에 붙은 세션은 닫을 때 1001을 받고, 다시 켜면 확인 없이 이어진다', async () => {
  vi.useRealTimers()
  const place = makeRoot()
  let hub = await startHub({ root: place.root })
  try {
    const db = openDb(hubPaths(place.root).db)
    db.prepare("INSERT INTO projects (id, name) VALUES ('p', 'p')").run()
    db.close()
    hub.works.create(work(), {})
    hub.works.setStatus('w', 'active')
    const secret = (kind: string) => readFileSync(join(place.root, '.run', 'w', `${kind}.token`), 'utf8')
    const open = async () => {
      const bridge = new Bridge(hub.port, secret('bridge'), secret('hook'))
      await bridge.opened()
      bridge.hello()
      return bridge
    }
    const first = await open()
    await first.ack(await first.message('probe'))
    hub.engine.startRun('w', { requestId: 'r' })
    hub.kick()
    const instruction = await first.message('instruction')
    // 상대가 닫기에 답하지 않아도 기한 안에 끝난다.
    const silent = await open().catch(() => undefined)
    silent?.ws.pause()
    const began = performance.now()
    await hub.close()
    expect(performance.now() - began).toBeLessThan(10_000)
    hub = await startHub({ root: place.root })
    const second = await open()
    expect(await second.ack(instruction)).toMatchObject({ ok: true })
    expect(second.kinds()).toEqual([])

    // Hub가 꺼진 사이에 hook 토큰의 파일을 잃으면 새로 만든다. 열려 있던 창의 hook은 401이 된다.
    const old = secret('hook')
    await hub.close()
    rmSync(join(place.root, '.run', 'w', 'hook.token'))
    hub = await startHub({ root: place.root })
    const outdated = new Bridge(hub.port, secret('bridge'), old)
    await outdated.opened()
    outdated.hello()
    expect(await outdated.closed()).toBe(SESSION_CLOSE.outdated)
    // 자리를 남겨 두지 않아 새로 연 창이 바로 붙는다.
    const reopened = new Bridge(hub.port, secret('bridge'), secret('hook'))
    await reopened.opened()
    reopened.hello('i2')
    await reopened.ack(await reopened.message('probe'))
    expect(outdated.kinds()).toEqual([])
  } finally {
    await hub.close()
    rmSync(place.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
