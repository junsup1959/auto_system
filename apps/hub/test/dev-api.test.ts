import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RunDetail, Snapshot } from '@hub/protocol'
import { expect, test, vi } from 'vitest'
import { hubPaths } from '../src/index.ts'
import { Proc, until } from './processes.ts'
import { makeUser } from './server-client.ts'
import { inPlace, type Place } from './session-place.ts'

// 명령마다 프로세스를 하나 띄운다.
vi.setConfig({ testTimeout: 60_000 })

const REPO = join(import.meta.dirname, '../../..')
const WORKS = join(REPO, 'scripts', 'dev-works')

/** 명령을 끝까지 돌리고 종료 코드, 상태, 본문을 돌려준다. */
async function dev(root: string, ...args: string[]): Promise<{ code: number | null; status: number; body: any; text: string }> {
  const proc = new Proc([join(REPO, 'scripts', 'dev-api.mjs'), root, ...args])
  const code = await proc.exit()
  const [first = '', ...rest] = proc.stdout.trim().split('\n')
  const body = rest.join('\n')
  return { code, status: Number(first), body: body.startsWith('{') ? JSON.parse(body) : body, text: proc.stdout + proc.stderr }
}
const ok = async (root: string, ...args: string[]) => {
  const { code, body, text } = await dev(root, ...args)
  expect([code, code === 0 ? '' : text]).toEqual([0, ''])
  return body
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

async function finishSample(place: Place, id: string): Promise<void> {
  const { root } = place
  await ok(root, 'POST', `api/works/${id}/activate`)
  const { runId } = await ok(root, 'POST', `api/works/${id}/runs`)
  const session = await place.openSession(id, `window-${id}`)
  const { meta } = await session.take('instruction')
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
}

test.concurrent('견본 업무 둘을 등록하고 켜서 가짜 세션으로 끝낸다. 로그인 정보는 보여 주지 않는다', inPlace(async (place) => {
  const { root } = place
  const made = await dev(root, 'init')
  expect(made).toMatchObject({ code: 0 })
  const { password, secret } = JSON.parse(readFileSync(join(root, 'dev-login.json'), 'utf8'))
  const again = await dev(root, 'init')
  expect(again).toMatchObject({ code: 1, text: expect.stringContaining('이미') })
  const off = await dev(root, 'GET', 'api/snapshot')
  expect(off).toMatchObject({ code: 1, text: expect.stringContaining('Hub를 먼저') })

  await Promise.all([place.startRunner(), place.startHub()])
  // 명령을 만든 것과 같은 30초 안이어도 로그인된다.
  for (const id of ['doc-note', 'doc-research']) expect(await ok(root, 'register', join(WORKS, id))).toEqual({ workId: id, version: 1 })
  const { cookie } = JSON.parse(readFileSync(join(root, 'dev-login.json'), 'utf8'))
  for (const value of [password, secret, cookie.split('=')[1]]) place.secrets.add(value)
  await Promise.all(['doc-note', 'doc-research'].map((id) => finishSample(place, id)))

  const running = await dev(root, 'init')
  expect(running).toMatchObject({ code: 1, text: expect.stringContaining('Hub를 끄고') })
  const missing = await dev(root, 'GET', '/api/runs/none')
  expect(missing).toMatchObject({ code: 1, status: 404, body: { error: expect.any(String) } })
  const snapshot = await dev(root, 'GET', '/api/snapshot')
  expect((snapshot.body as Snapshot).works.map(({ id, status }) => [id, status])).toEqual([['doc-note', 'active'], ['doc-research', 'active']])
  for (const { text } of [made, again, off, running, missing, snapshot]) for (const value of place.secrets) expect(text).not.toContain(value)
}))

test.concurrent('시험용으로 표시하지 않은 폴더, 사용자나 업무가 있는 폴더, C:/hub는 거절한다', inPlace(async ({ root, tmp }) => {
  const refused = async (folder: string, args: string[], why: string) => {
    expect(await dev(folder, ...args)).toMatchObject({ code: 1, text: expect.stringContaining(why) })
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
