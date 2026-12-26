import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { notedSchema, runDetailSchema, snapshotSchema, startedSchema, workDetailSchema, worksSchema } from '@hub/protocol'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { type Api, refused, setupApi, shaped } from './api-helpers.ts'
import { type Hub, setupHub } from './fakes.ts'
import { asUser, bootSessions, Bridge, bridges, type Sessions, tokenOf } from './session-client.ts'

const yaml = (steps: string, id = 'w') => `id: ${id}
name: 시험
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
steps:
${steps}
`
const DRAFT = '  - { id: draft, kind: agent, goal: 보고서를 쓴다, output: r.md }'
const SCRIPT = '  - { id: collect, kind: script, run: a.py }'
const CONFIRM = '  - { id: confirm, kind: approval, needs: [draft], show: [r.md] }'

describe('지시', () => {
  let api: Api
  beforeEach(() => { api = setupApi() })
  afterEach(() => api.close())

  const tell = (text: unknown, key = 'k', id = 'w') => api.post(`/api/works/${id}/messages`, { text }, { 'idempotency-key': key })
  const count = (table: string) => api.h.db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() as number
  const sent = () => api.h.transport.sent.map(({ msg }) => msg.kind)

  test('실행이 없으면 지시를 request로 넣은 실행을 하나 만들고, 같은 키에는 같은 답을 준다', async () => {
    api.h.register(yaml(DRAFT))
    const { runId } = shaped(startedSchema, await tell('이번에는 짧게'), 201)
    expect(api.kick).toHaveBeenCalledTimes(1)
    await api.h.tick()
    // 실행이 도는 중에 다시 와도 메모가 되지 않는다.
    expect(shaped(startedSchema, await tell('이번에는 짧게'), 201)).toEqual({ runId })
    expect([count('runs'), count('messages')]).toEqual([1, 1])
    expect(api.h.transport.sent[0]!.msg.body).toContain('이번에는 짧게')
    refused(await tell('다른 글'), 409)
  })

  test('진행 중인 실행에는 메모를 보내고 새 실행을 만들지 않는다. 끝난 뒤에 다시 와도 같은 답이다', async () => {
    api.h.register(yaml(DRAFT))
    const runId = await api.run('w', 'run')
    await api.h.tick()
    const { messageId } = shaped(notedSchema, await tell('표도 넣어 줘'), 202)
    await api.h.tick()
    expect(api.h.transport.sent.at(-1)!.msg).toEqual({ messageId, kind: 'note', runId, stepId: undefined, body: '표도 넣어 줘' })
    const detail = shaped(runDetailSchema, await api.get(`/api/runs/${runId}`))
    expect(detail.messages.map((m) => [m.kind, m.body.includes('표도 넣어 줘')])).toEqual([['instruction', false], ['note', true]])
    await api.h.engine.cancelRun(runId, '그만')
    expect(shaped(notedSchema, await tell('표도 넣어 줘'), 202)).toEqual({ messageId })
    refused(await tell('다른 글'), 409)
    expect(count('runs')).toBe(1)
    // 끝난 실행에는 붙이지 않는다.
    expect(shaped(startedSchema, await tell('다시', 'k2'), 201).runId).not.toBe(runId)
  })

  test('세션이 실행의 지시를 받기 전에는 메모를 보내지 않는다', async () => {
    api.h.register(yaml(`${SCRIPT}\n  - { id: draft, kind: agent, needs: [collect], goal: 쓴다 }`))
    await api.run('w', 'run')
    shaped(notedSchema, await tell('시작 전'), 202)
    await api.h.tick()
    shaped(notedSchema, await tell('스크립트 중', 'k2'), 202)
    await api.h.tick()
    expect(sent()).toEqual([])
    api.h.runner.finish(0)
    await api.h.tick()
    await api.h.tick()
    expect(sent()).toEqual(['instruction', 'note', 'note'])
    expect(count('runs')).toBe(1)
  })

  test('새로 열린 세션에는 이어서 진행이 메모보다 먼저 간다', async () => {
    api.h.register(yaml(DRAFT))
    await api.run('w', 'run')
    await api.h.tick()
    api.h.engine.ack('w', api.h.transport.sent[0]!.msg.messageId)
    api.h.transport.keys.set('w', 'i2:s2')
    await tell('메모')
    await api.h.tick()
    await api.h.tick()
    expect(sent()).toEqual(['instruction', 'continue', 'note'])
  })

  test('하고 있는 실행이 대기 중인 실행보다 먼저다', async () => {
    api.h.register(yaml(DRAFT))
    const first = await api.run('w', 'a')
    await api.h.tick()
    await api.run('w', 'b')
    const { messageId } = shaped(notedSchema, await tell('메모'), 202)
    expect(api.h.db.prepare('SELECT run_id FROM messages WHERE id = ?').pluck().get(messageId)).toBe(first)
  })

  test('agent 단계가 없거나 활성이 아닌 업무는 409, 없는 업무는 404다', async () => {
    api.h.register(yaml(SCRIPT, 'plain'))
    refused(await tell('x', 'a', 'plain'), 409, '세션이 하는 단계')
    await api.run('plain', 'run')
    refused(await tell('x', 'a', 'plain'), 409, '세션이 하는 단계')
    api.h.register(yaml(DRAFT))
    await api.run('w', 'r')
    api.h.works.setStatus('w', 'paused')
    refused(await tell('x', 'b'), 409, '활성')
    refused(await tell('x', 'b', 'none'), 404)
    expect([count('messages'), count('runs')]).toEqual([0, 2])
  })

  describe('나가지 못한 메모', () => {
    const NEXT = `${DRAFT}\n  - { id: check, kind: script, needs: [draft], run: a.py }`
    const runs = () => h().db.prepare('SELECT id, request, status, trigger_kind FROM runs ORDER BY rowid').all() as { id: string; request: string | null; status: string }[]
    const noted = async (text: string, key: string) => shaped(notedSchema, await tell(text, key), 202).messageId
    const notes = async (runId: string) => shaped(runDetailSchema, await api.get(`/api/runs/${runId}`)).messages.filter((m) => m.kind === 'note')
    const h = () => api.h
    /** agent 단계의 지시를 보낸 실행 */
    async function begun(): Promise<string> {
      h().register(yaml(NEXT))
      const runId = await api.run('w', 'run')
      h().follow(runId)
      await h().tick()
      return runId
    }
    /** agent 단계를 마치고 스크립트가 도는 실행 */
    async function scripting(): Promise<string> {
      const runId = await begun()
      report()
      await h().tick()
      expect(h().step('check')).toBe('running')
      return runId
    }
    function report(): void {
      const { id: stepId, run_id: runId } = h().stepRow('draft')
      writeFileSync(join(h().runDir('w'), 'out', 'r.md'), 'r')
      expect(h().engine.completeStep('w', { runId, stepId, outputs: [], summary: '' })).toEqual({ ok: true })
    }

    test('세션이 끊긴 동안 온 메모는 실행이 성공하면 순서대로 다음 실행 하나의 request가 된다', async () => {
      const first = await scripting()
      await noted('이미 보낸 것', 'k0')
      await h().tick()
      h().transport.offline('w')
      const ids = [await noted('하나', 'k1'), await noted('둘', 'k2')]
      h().runner.finish(0)
      await h().tick()
      const [done, next, ...more] = runs()
      expect(more).toEqual([])
      expect(done).toMatchObject({ id: first, status: 'succeeded' })
      expect(next).toMatchObject({ request: '하나\n\n둘', trigger_kind: 'manual' })
      expect(await notes(first)).toMatchObject([
        { state: 'sent', nextRunId: null, undelivered: false },
        ...ids.map((id) => ({ id, state: 'cancelled', nextRunId: next!.id, undelivered: false })),
      ])
      // 같은 키에는 처음의 답을 준다.
      expect(await noted('하나', 'k1')).toBe(ids[0])
      refused(await tell('셋', 'k1'), 409)
      h().transport.online('w')
      await h().tick()
      expect(h().transport.sent.at(-1)!.msg).toMatchObject({ kind: 'instruction', runId: next!.id, body: expect.stringContaining('하나\n\n둘') })
      // 넘긴 실행이 끝나도 다시 만들지 않는다.
      h().follow(next!.id)
      report()
      await h().tick()
      h().runner.finish(0)
      await h().tick()
      expect(runs().map((r) => r.status)).toEqual(['succeeded', 'succeeded'])
      // 지울 수 없는 이벤트에는 글이 없다.
      expect(JSON.stringify(h().db.prepare('SELECT payload FROM events').all())).not.toContain('하나')
    })

    test('마지막 단계를 기다리는 사이에 온 메모도 다음 실행이 된다', async () => {
      const first = await scripting()
      h().runner.finish(0)
      let id = ''
      h().runner.beforeReply = () => {
        h().runner.beforeReply = undefined
        id = (h().engine.instruct('w', { text: '끝나기 직전', requestId: 'k' }) as { messageId: string }).messageId
      }
      await h().tick()
      expect(runs().map((r) => r.request)).toEqual([null, '끝나기 직전'])
      expect(await notes(first)).toMatchObject([{ id, nextRunId: runs()[1]!.id }])
    })

    test('합쳐서 한도를 넘으면 자르지 않고 메모 단위로 실행을 나눈다', async () => {
      const first = await scripting()
      h().transport.offline('w')
      // 이모지도 한 글자로 센다. 앞의 둘은 사이의 빈 줄까지 꼭 10,000자다.
      const texts = ['가'.repeat(4_998), '😀'.repeat(5_000), '나', '다'.repeat(10_000)]
      for (const [i, text] of texts.entries()) await noted(text, `k${i}`)
      h().runner.finish(0)
      await h().tick()
      const [, a, b, c, ...more] = runs()
      expect(more).toEqual([])
      expect([a!.request, b!.request, c!.request]).toEqual([`${texts[0]}\n\n${texts[1]}`, texts[2], texts[3]])
      expect((await notes(first)).map((m) => m.nextRunId)).toEqual([a!.id, a!.id, b!.id, c!.id])
    })

    /** 지금 버전을 새 정의로 바꾼다. */
    function revise(definition: string): void {
      h().db.prepare("INSERT INTO work_versions (work_id, version, definition, files_hash) VALUES ('w', 99, ?, 'x')").run(definition)
      h().db.exec("UPDATE works SET current_version = 99 WHERE id = 'w'")
    }
    test.each<[string, () => void]>([
      ['멈춘 업무', () => h().works.setStatus('w', 'paused')],
      ['지금 버전에 세션이 하는 단계가 없는 업무', () => revise(yaml(SCRIPT))],
      ['지금 버전의 정의를 읽을 수 없는 업무', () => revise('x: 1')],
    ])('%s면 실행을 만들지 않고 전하지 못했다고 남긴다', async (_, change) => {
      const first = await scripting()
      h().transport.offline('w')
      const id = await noted('메모', 'k')
      change()
      h().runner.finish(0)
      await h().tick()
      expect(runs().map((r) => r.status)).toEqual(['succeeded'])
      expect(await notes(first)).toMatchObject([{ id, state: 'cancelled', nextRunId: null, undelivered: true, body: '메모' }])
      expect(h().events('message.status').at(-1)).toMatchObject({ id, to: 'cancelled', reason: expect.stringContaining('전하지 못했습니다') })
      expect(await noted('메모', 'k')).toBe(id)
    })

    test.each(['취소', '실패'])('실행이 %s로 끝나면 실행을 만들지 않고 전하지 못했다고 남긴다', async (how) => {
      const first = await scripting()
      await noted('보낸 것', 'k0')
      await h().tick()
      h().transport.offline('w')
      const id = await noted('메모', 'k')
      if (how === '취소') await h().engine.cancelRun(first, '그만')
      else h().runner.finish(1)
      await h().tick()
      expect(runs().map((r) => r.status)).toEqual([how === '취소' ? 'cancelled' : 'failed'])
      expect((await notes(first)).map((m) => [m.state, m.undelivered])).toEqual([['cancelled', false], ['cancelled', true]])
      const told = h().events('message.status').find((e) => (e as { id: string; to: string }).id === id && (e as { to: string }).to === 'cancelled')
      expect(told).toMatchObject({ reason: expect.stringContaining('전하지 못했습니다') })
    })

    test.each(['acked', 'sent', 'queued'])('사용자가 단계를 성공으로 확정하면 지시(%s)도 끝나 새 세션이 메모를 받는다', async (state) => {
      await begun()
      if (state !== 'sent') h().engine.ack('w', h().transport.sent[0]!.msg.messageId)
      h().engine.turnFailed('w', 'server_error')
      expect(h().run()).toBe('needs_check')
      if (state === 'queued') {
        // 이어서 진행을 보내기 전에 다시 확인으로 넘어갔다.
        h().engine.resumeRun(h().stepRow('draft').run_id)
        h().db.exec("UPDATE steps SET status = 'needs_check' WHERE step_key = 'draft'; UPDATE runs SET status = 'needs_check'")
      }
      writeFileSync(join(h().runDir('w'), 'out', 'r.md'), 'r')
      await h().engine.resolveStep(h().stepRow('draft').id, 'succeeded')
      const last = h().db.prepare("SELECT state FROM messages WHERE kind IN ('instruction', 'continue') ORDER BY rowid DESC").pluck().get()
      expect(last).toBe(state === 'acked' ? 'done' : 'cancelled')
      h().transport.keys.set('w', 'i2:s2')
      await h().tick()
      await noted('메모', 'k')
      await h().tick()
      expect(h().run()).toBe('running')
      expect(sent()).toEqual(['instruction', 'note'])
    })

    test('확인되지 않은 지시를 앞 세션에 보냈으면 메모를 새 세션에 먼저 보내지 않는다', async () => {
      await begun()
      h().transport.keys.set('w', 'i2:s2')
      await noted('메모', 'k')
      await h().tick()
      expect(sent()).toEqual(['instruction'])
      h().clock.advance(200_000)
      await h().tick()
      const { id, state } = h().db.prepare("SELECT id, state FROM messages WHERE kind = 'instruction'").get() as { id: string; state: string }
      expect([state, sent()]).toEqual(['unconfirmed', ['instruction']])
      // 사용자가 새 세션에 다시 보내면 메모가 뒤따른다.
      h().engine.resend(id)
      await h().tick()
      expect(sent()).toEqual(['instruction', 'instruction', 'note'])
    })
  })

  test('키와 글의 형식을 본다', async () => {
    api.h.register(yaml(DRAFT))
    refused(await api.post('/api/works/w/messages', { text: 'x' }), 400)
    for (const text of ['', undefined, 1, '가'.repeat(10_001)]) refused(await tell(text), 400)
    expect(count('runs')).toBe(0)
    shaped(startedSchema, await tell('가'.repeat(10_000)), 201)
  })

  test('다른 업무에 쓴 키는 거절한다', async () => {
    api.h.register(yaml(DRAFT))
    api.h.register(yaml(DRAFT, 'w2'))
    await api.run('w', 'run')
    await tell('메모')
    refused(await tell('메모', 'k', 'w2'), 409)
  })

  test('영구 삭제하면 글은 지우고 숫자는 남긴다', async () => {
    api.h.register(yaml(DRAFT))
    const runId = await api.run('w', 'run')
    await api.h.tick()
    await tell('비밀 메모')
    await api.h.tick()
    api.h.engine.reply('w', { messageId: api.h.transport.sent[0]!.msg.messageId, text: '비밀 답' })
    api.h.db.exec("INSERT INTO usage (id, work_id, source, input, output, cache_read, cache_creation, at) VALUES ('u', 'w', 'main', 1, 2, 3, 4, 1)")
    await api.h.engine.cancelRun(runId, '그만')
    api.h.works.setStatus('w', 'archived')
    api.h.works.setStatus('w', 'trashed')
    await api.h.works.purge('w')
    expect(api.h.db.prepare('SELECT DISTINCT body FROM messages').pluck().all()).toEqual([''])
    expect(count('usage')).toBe(1)
    refused(await tell('비밀 메모'), 404)
  })
})

describe('세션의 답과 상태', () => {
  let h: Hub
  let s: Sessions
  let errors: string[]
  beforeEach(async () => {
    errors = []
    h = setupHub()
    h.register(yaml(`${DRAFT}\n${CONFIRM}`))
    h.register(yaml(SCRIPT, 'plain'))
    s = await bootSessions(h, { errors })
  })
  afterEach(async () => {
    for (const { ws } of bridges) ws.terminate()
    bridges.length = 0
    await s.app.close()
    await s.engine.stop()
    h.close()
  })
  const user = (method: string, path: string, body?: unknown) => asUser(h, s.port)(method, path, body)
  const replies = () => h.db.prepare("SELECT * FROM messages WHERE kind = 'reply' ORDER BY rowid").all() as Record<string, any>[]
  async function working() {
    const bridge = new Bridge(s.port, tokenOf(h), tokenOf(h, 'w', 'hook'))
    await bridge.opened()
    bridge.hello()
    await bridge.ack(await bridge.message('probe'))
    const runId = s.engine.startRun('w', { requestId: 'r' })
    h.follow(runId)
    await s.engine.tick()
    const instruction = await bridge.message('instruction')
    await bridge.ack(instruction)
    return { bridge, runId, id: instruction.meta.message_id }
  }

  test('답은 다시 불러도, 새 요청 id로 불러도 한 번만 남고 비밀값을 가린다', async () => {
    const { bridge, runId, id } = await working()
    const answer = { message_id: id, text: '열쇠는 ghp_abcdefghijklmnop 이다' }
    for (const callId of ['c1', 'c1', 'c2']) expect(await bridge.call('reply', answer, callId)).toMatchObject({ ok: true })
    expect(replies()).toMatchObject([{ work_id: 'w', run_id: runId, step_id: h.stepRow('draft').id, direction: 'in', state: 'done', body: '열쇠는 [가림] 이다' }])
    await bridge.call('reply', { message_id: id, text: '다른 답' })
    const { messages } = runDetailSchema.parse((await user('GET', `/api/runs/${runId}`)).body)
    expect(messages.filter((m) => m.kind === 'reply').map((m) => m.body)).toEqual(['열쇠는 [가림] 이다', '다른 답'])
    // 지울 수 없는 이벤트에는 내용이 없다.
    expect(JSON.stringify(h.events('messages.replied'))).not.toContain('답')
    expect(h.events('messages.replied').length).toBe(2)
  })

  test('긴 답은 자르고, 빈 답과 모르는 메시지와 보내지 않은 메시지의 답은 거절한다', async () => {
    const { bridge, id } = await working()
    expect(await bridge.call('reply', { message_id: id, text: '가'.repeat(100_000) })).toMatchObject({ ok: true })
    expect(Buffer.byteLength(replies()[0]!.body as string)).toBeLessThanOrEqual(64 * 1024)
    for (const bad of [{ message_id: id, text: ' ' }, { message_id: 'none', text: 'x' }, { message_id: replies()[0]!.id, text: 'x' }]) {
      expect(await bridge.call('reply', bad)).toMatchObject({ ok: false })
    }
    h.db.prepare("INSERT INTO messages (id, work_id, kind, direction, body, state, created_at) VALUES ('q', 'w', 'note', 'out', 'b', 'cancelled', 1)").run()
    expect(await bridge.call('reply', { message_id: 'q', text: 'x' })).toMatchObject({ ok: false, text: expect.stringContaining('보내지 않은') })
    expect(replies().length).toBe(1)
  })

  test('승인을 기다리는 동안의 메모와 답은 승인이 아니다', async () => {
    const { bridge, runId, id } = await working()
    writeFileSync(join(h.runDir('w'), 'out', 'r.md'), '보고')
    expect(await bridge.call('complete_step', { run_id: runId, step_id: h.stepRow('draft').id, outputs: ['r.md'], summary: '' })).toMatchObject({ ok: true })
    await s.engine.tick()
    expect(h.run()).toBe('waiting_approval')
    const approvals = () => h.db.prepare('SELECT * FROM approvals').all()
    const before = approvals()
    expect(s.engine.instruct('w', { text: '승인해', requestId: 'n' })).toMatchObject({ messageId: expect.any(String) })
    await s.engine.tick()
    const note = await bridge.message('note')
    await bridge.ack(note)
    for (const messageId of [id, note.meta.message_id]) expect(await bridge.call('reply', { message_id: messageId, text: '승인해' })).toMatchObject({ ok: true })
    await s.engine.tick()
    expect([h.run(), approvals()]).toEqual(['waiting_approval', before])
  })

  test('업무에 세션의 상태를 붙인다. 세션을 쓰지 않는 업무는 null이다', async () => {
    const states = async () => {
      const { works } = worksSchema.parse((await user('GET', '/api/works')).body)
      const snapshot = snapshotSchema.parse((await user('GET', '/api/snapshot')).body)
      expect(snapshot.works).toEqual(works)
      const { work } = workDetailSchema.parse((await user('GET', '/api/works/w')).body)
      expect(works.find((w) => w.id === 'w')).toEqual(work)
      return Object.fromEntries(works.map((w) => [w.id, w.session]))
    }
    expect(await states()).toEqual({ w: { state: 'offline' }, plain: null })
    const bridge = new Bridge(s.port, tokenOf(h), tokenOf(h, 'w', 'hook'))
    await bridge.opened()
    bridge.hello()
    const probe = await bridge.message('probe')
    expect((await states()).w).toEqual({ state: 'checking' })
    await bridge.ack(probe)
    expect((await states()).w).toEqual({ state: 'connected' })
  })
})
