import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { RunDetail, Snapshot } from '@hub/protocol'
import { expect, test, vi } from 'vitest'
import { eventsAfter, hubPaths, openDb } from '../src/index.ts'
import { Proc, until } from './processes.ts'
import { Meter, type Totals } from '../../../scripts/measure-cli.ts'
import { call, makeUser } from './server-client.ts'
import { inPlace, type Place } from './session-place.ts'

vi.setConfig({ testTimeout: 60_000 })

const SCRIPT = join(import.meta.dirname, '../../../scripts/dev-api.mjs')
const WORKS = join(import.meta.dirname, '../../../scripts/dev-works')

const { run } = (await import(pathToFileURL(SCRIPT).href)) as { run(args: string[]): Promise<{ ok: boolean; text: string }> }

/** 명령 하나를 이 프로세스에서 하고 성공했는지, 상태, 본문을 돌려준다. */
async function dev(root: string, ...args: string[]): Promise<{ ok: boolean; status: number; body: any; text: string }> {
  const { ok, text } = await run([root, ...args]).catch((error: Error) => ({ ok: false, text: error.message }))
  const [first = '', ...rest] = text.split('\n')
  const body = rest.join('\n')
  return { ok, status: Number(first), body: body.startsWith('{') ? JSON.parse(body) : body, text }
}
const ok = async (root: string, ...args: string[]) => {
  const { ok, body, text } = await dev(root, ...args)
  expect([ok, ok ? '' : text]).toEqual([true, ''])
  return body
}

/** 상태 없이 본문만 보여 주는 명령 */
async function usage(root: string, ...args: string[]) {
  const { ok, text } = await run([root, 'usage', ...args])
  expect(ok).toBe(true)
  return JSON.parse(text) as Totals & { outsideRuns: Omit<Totals, 'missingEvents' | 'warnings'>; partialRuns: string[] }
}

/** 견본마다 검사를 통과하는 글 */
const WRITE: Record<string, (materials: string[]) => string> = {
  'doc-note': (texts) => {
    expect(texts).toHaveLength(3)
    return '# 회의 정리\n\n## 결정\n게시판에 올린다\n\n## 할 일\n박서연, 3월 17일\n\n## 일정\n4월 3일 이전\n'
  },
  'doc-research': (texts) => {
    expect(texts).toHaveLength(10)
    const rows = texts.map((text) => `| ${/^(\S+) 소개/.exec(text)![1]} | ${/([\d,]+)원/.exec(text)![1]}원 |`)
    return ['| 서비스 | 요금 |', '|---|---|', ...rows, '', '## 추천', '사랑방', ''].join('\n')
  },
}

/** 세션 하나가 보낸 요청. Hub와 measure-cli에 똑같이 준다. */
class Reported {
  readonly meter = new Meter()
  private seq = 0
  private readonly place: Place
  private readonly id: string

  constructor(place: Place, id: string) {
    this.place = place
    this.id = id
  }

  async send(...sources: string[]): Promise<void> {
    const logRecords = sources.map((query_source) => {
      const seq = this.seq++
      const attributes = {
        'event.name': 'api_request', 'event.sequence': seq, 'event.timestamp': new Date().toISOString(), request_id: `${this.id}-${seq}`, query_source,
        input_tokens: 1, output_tokens: 10 + seq, cache_read_tokens: 100 * seq, cache_creation_tokens: seq === 0 ? 28_600 : 7,
      }
      return { attributes: Object.entries(attributes).map(([key, v]) => ({ key, value: typeof v === 'number' ? { intValue: v } : { stringValue: v } })) }
    })
    const body = { resourceLogs: [{ scopeLogs: [{ logRecords }] }] }
    const { root, port } = this.place
    const token = readFileSync(join(root, '.run', this.id, 'hook.token'), 'utf8')
    const headers = { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}`, 'x-hub-window': `window-${this.id}` }
    expect(await call(port, 'POST', '/hooks/usage', headers, body)).toMatchObject({ status: 200 })
    this.meter.add(body)
  }
}

async function finishSample(place: Place, id: string): Promise<void> {
  const { root } = place
  await ok(root, 'POST', `api/works/${id}/activate`)
  const session = await place.openSession(id, `window-${id}`)
  const reported = new Reported(place, id)
  // 확인 메시지에 답하는 첫 턴은 어느 실행의 것도 아니다.
  await reported.send('repl_main_thread', 'quota_check')
  const before = reported.meter.totals()
  const { runId } = await ok(root, 'POST', `api/works/${id}/runs`)
  const { meta } = await session.take('instruction')
  const since = new Date().toISOString()
  await reported.send('repl_main_thread', 'agent:custom:work-writer', 'repl_main_thread')
  const dir = place.runDir(id, runId)
  const input = join(dir, 'in', 'materials')
  const output = id === 'doc-note' ? 'note.md' : 'compare.md'
  writeFileSync(join(dir, 'out', output), WRITE[id]!(readdirSync(input).sort().map((name) => readFileSync(join(input, name), 'utf8'))))
  expect(await session.claude.call('complete_step', { run_id: runId, step_id: meta.step_id, outputs: [output], summary: '썼습니다' })).toMatchObject({ ok: true })

  const detail = (): Promise<RunDetail> => ok(root, 'GET', `api/runs/${runId}`)
  const { id: approvalId, artifactHash } = await until('승인 요청', async () => {
    const { run, approvals } = await detail()
    expect(run.status).not.toBe('failed')
    return approvals[0]
  })
  const file = join(place.tmp, `${id}.json`)
  // PowerShell 5.1이 만드는 파일처럼 BOM을 붙인다.
  writeFileSync(file, `\uFEFF${JSON.stringify({ verdict: 'approve', artifactHash })}`)
  expect(await ok(root, 'POST', `api/approvals/${approvalId}/decision`, file)).toEqual({ applied: true, state: 'approved' })
  await until('실행 성공', async () => (await detail()).run.status === 'succeeded')
  expect(readdirSync(join(root, 'dev-results', id))).toEqual([output])

  const sums = ({ main, subagents, other }: Pick<Totals, 'main' | 'subagents' | 'other'>) => ({ main, subagents, other })
  const [used, later] = await Promise.all([usage(root, id), usage(root, id, '--since', since)])
  expect(sums(used)).toEqual(sums(reported.meter.totals()))
  expect(used.outsideRuns).toEqual(sums(before))
  expect(used).toMatchObject({ main: { requests: 3 }, partialRuns: [], warnings: [] })
  expect(later).toMatchObject({ main: { requests: 2 }, subagents: { requests: 1 }, other: { requests: 0 }, outsideRuns: { main: { requests: 0 } } })
}

test.concurrent('견본 업무 둘을 등록하고 켜서 가짜 세션으로 끝낸다. 로그인 정보는 보여 주지 않는다', inPlace(async (place) => {
  const { root } = place
  const made = await dev(root, 'init')
  expect(made).toMatchObject({ ok: true })
  const { password, secret } = JSON.parse(readFileSync(join(root, 'dev-login.json'), 'utf8'))
  const again = await dev(root, 'init')
  expect(again).toMatchObject({ ok: false, text: expect.stringContaining('이미') })
  const off = await dev(root, 'GET', 'api/snapshot')
  expect(off).toMatchObject({ ok: false, text: expect.stringContaining('Hub를 먼저') })

  await Promise.all([place.startRunner(), place.startHub()])
  // 명령을 만든 것과 같은 30초 안이어도 로그인된다.
  for (const id of ['doc-note', 'doc-research']) expect(await ok(root, 'register', join(WORKS, id))).toEqual({ workId: id, version: 1 })
  const { cookie } = JSON.parse(readFileSync(join(root, 'dev-login.json'), 'utf8'))
  for (const value of [password, secret, cookie.split('=')[1]]) place.secrets.add(value)
  await Promise.all(['doc-note', 'doc-research'].map((id) => finishSample(place, id)))

  // 읽지 못한 기록이 있으면 알린다. 방금 끝난 실행의 것일 수 있어 그 실행에 표시된다.
  const token = readFileSync(join(root, '.run', 'doc-note', 'hook.token'), 'utf8')
  const bad = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: [{ key: 'event.name', value: { stringValue: 'api_request' } }] }] }] }] }
  await call(place.port, 'POST', '/hooks/usage', { host: `127.0.0.1:${place.port}`, authorization: `Bearer ${token}`, 'x-hub-window': 'window-doc-note' }, bad)
  expect((await usage(root, 'doc-note')).warnings).toEqual([expect.stringContaining('실행이 1개'), expect.stringContaining('unreadable')])
  expect(await dev(root, 'usage', 'none')).toMatchObject({ ok: false, text: expect.stringContaining('없는 업무') })

  // 포트가 같은 다른 폴더의 Hub에는 로그인 정보를 보내지 않는다.
  const stranger = join(place.tmp, 'stranger')
  cpSync(join(root, 'config'), join(stranger, 'config'), { recursive: true })
  expect(await dev(stranger, 'init')).toMatchObject({ ok: true })
  expect(await dev(stranger, 'GET', 'api/snapshot')).toMatchObject({ ok: false, text: expect.stringContaining('이 폴더의 것이 아니라') })
  // 보냈으면 Hub가 실패한 로그인으로 남긴다.
  const db = openDb(hubPaths(root).db)
  try {
    expect(eventsAfter(db, 0).filter(({ type }) => type === 'auth.login_failed')).toEqual([])
  } finally {
    db.close()
  }

  const [running, missing, snapshot] = await Promise.all([dev(root, 'init'), dev(root, 'GET', '/api/runs/none'), dev(root, 'GET', '/api/snapshot')])
  expect(running).toMatchObject({ ok: false, text: expect.stringContaining('Hub를 끄고') })
  expect(missing).toMatchObject({ ok: false, status: 404, body: { error: expect.any(String) } })
  expect((snapshot.body as Snapshot).works.map(({ id, status }) => [id, status])).toEqual([['doc-note', 'active'], ['doc-research', 'active']])
  for (const { text } of [made, again, off, running, missing, snapshot]) for (const value of place.secrets) expect(text).not.toContain(value)
}))

test.concurrent('시험용으로 표시하지 않은 폴더, 사용자나 업무가 있는 폴더, C:/hub는 거절한다', inPlace(async ({ root, tmp }) => {
  const refused = async (folder: string, args: string[], why: string) => {
    expect(await dev(folder, ...args)).toMatchObject({ ok: false, text: expect.stringContaining(why) })
  }
  await Promise.all([
    refused(root, ['GET', 'api/snapshot'], 'init'),
    ...['C:/hub', 'c:\\HUB\\data', 'C:/x/../hub'].map((path) => refused(path, ['init'], '실제 운영 폴더')),
    refused('\\\\localhost\\c$\\hub', ['init'], '드라이브'),
    refused('relative', ['init'], '절대 경로'),
  ])
  mkdirSync(join(hubPaths(root).works, 'w'), { recursive: true })
  await refused(root, ['init'], '업무가 있는')
  const other = join(tmp, 'other')
  mkdirSync(other)
  await makeUser(other)
  symlinkSync(other, join(tmp, 'link'), 'junction')
  await refused(join(tmp, 'link'), ['init'], '사용자가 있는')
  for (const folder of [root, other]) for (const name of ['dev-test-folder', 'dev-login.json']) expect(existsSync(join(folder, name))).toBe(false)
}))

test.concurrent('명령은 보여 줄 것을 출력하고 실패하면 1로 끝난다', inPlace(async ({ root }) => {
  const command = async (...args: string[]) => {
    const proc = new Proc([SCRIPT, root, ...args])
    return [await proc.exit(), proc.stdout, proc.stderr]
  }
  expect(await command('init')).toEqual([0, expect.stringContaining('dev-login.json'), ''])
  expect(await command('GET', 'api/snapshot')).toEqual([1, '', expect.stringContaining('Hub를 먼저')])
}))
