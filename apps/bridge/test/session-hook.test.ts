import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'

const HOOK = join(import.meta.dirname, '../src/session-hook.ts')
const TOKEN = 'd'.repeat(64)
const INPUT = JSON.stringify({ session_id: 's1', source: 'startup', model: 'm', note: '비밀 내용' })

let tmp: string
let dir: string
let server: Server | undefined
let got: { url?: string | undefined; window?: unknown; auth?: string | undefined; type?: string | undefined; body: string }[]

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'hub hook '))
  dir = join(tmp, '운영 폴더', '.run', 'w')
  mkdirSync(dir, { recursive: true })
  got = []
})
afterEach(async () => {
  server?.closeAllConnections()
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  server = undefined
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

/** status가 없으면 답하지 않는다. */
async function listen(status?: number): Promise<string> {
  server = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8').on('data', (text) => (body += text)).on('end', () => {
      got.push({ url: req.url, window: req.headers['x-hub-window'], auth: req.headers.authorization, type: req.headers['content-type'], body })
      if (status !== undefined) res.writeHead(status).end('답의 내용')
    })
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** Node가 뜨는 데 걸린 시간을 정한다. 실제 시간을 쓰면 PC가 바쁠 때 결과가 달라진다. */
const startedAfter = (ms: number, more = ''): string[] =>
  ['--import', `data:text/javascript,${encodeURIComponent(`performance.now = () => ${ms}\n${more}`)}`]
/** 늦게 뜬 것으로 하고, 스크립트가 정한 기한(ms)을 stderr에 적는다. */
const SLOW_MS = 2500
const SLOW_START = startedAfter(SLOW_MS, `import { writeSync } from 'node:fs'
const real = setTimeout
globalThis.setTimeout = (work, ms) => { writeSync(2, 'limit ' + ms); return real(work, ms) }`)

/** endInput이 false면 stdin을 닫지 않는다. */
async function run(args: string[], { token = TOKEN, windowId = 'v1', endInput = true, node = startedAfter(0) }: { token?: string; windowId?: string; endInput?: boolean; node?: string[] } = {}) {
  const child = spawn(process.execPath, [...node, HOOK, ...args], { env: { ...process.env, HUB_HOOK_TOKEN: token, HUB_WINDOW_ID: windowId }, windowsHide: true })
  let [stdout, stderr] = ['', '']
  child.stdout.on('data', (text) => (stdout += text))
  child.stderr.on('data', (text) => (stderr += text))
  child.stdin.on('error', () => {})
  child.stdin.write(INPUT)
  if (endInput) child.stdin.end()
  const code = await new Promise((resolve) => child.on('close', resolve))
  child.stdin.destroy()
  expect([code, stdout]).toEqual([0, ''])
  return stderr
}
const log = () => (existsSync(join(dir, 'session-hook.log')) ? readFileSync(join(dir, 'session-hook.log'), 'utf8') : '')

test.each(['SessionStart', 'SessionEnd'])('%s를 Hub에 그대로 전하고 아무것도 출력하지 않는다', async (event) => {
  const url = await listen(200)
  await run([event, url, dir])
  expect(got).toEqual([{ url: `/hooks/${event}`, window: 'v1', auth: `Bearer ${TOKEN}`, type: 'application/json', body: INPUT }])
  expect(log()).toBe('')
})

test('Hub가 없거나 거절하거나 답하지 않아도, 늦게 떴어도 5초 안에 0으로 끝나고 이유만 남긴다', async () => {
  const url = await listen(401)
  await run(['SessionStart', url, dir])
  expect(log()).toContain('401')
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = undefined
  await run(['SessionStart', url, dir])
  expect(log()).toContain('ECONNREFUSED')
  const silent = await listen()
  const slow = { node: SLOW_START }
  const said = await Promise.all([run(['SessionEnd', silent, dir], slow), run(['SessionStart', url, dir], { ...slow, endInput: false })])
  for (const text of said) expect(SLOW_MS + Number(/limit (\d+)/.exec(text)?.[1])).toBeLessThan(5000)
  expect(log().match(/timeout/g)).toHaveLength(2)
  expect(log()).not.toMatch(new RegExp(`${TOKEN}|비밀|답의 내용`))
}, 20_000)

// 한 시험에 프로세스 하나만 띄운다. PC가 바쁘면 Node가 뜨는 데만 몇 초가 걸린다.
test.each<[string, string, { token?: string; windowId?: string }]>([
  ['토큰이 없음', 'SessionStart', { token: '' }],
  ['헤더에 넣을 수 없는 토큰', 'SessionStart', { token: '한글\ntoken' }],
  ['창 id가 없음', 'SessionStart', { windowId: '' }],
  ['모르는 이벤트', 'Stop', {}],
])('받은 것이 틀리면(%s) 보내지 않고 이유를 남기며 0으로 끝난다', async (_, event, options) => {
  await run([event, await listen(200), dir], options)
  expect(log().trim().split('\n')).toHaveLength(1)
  expect(log()).toContain('session_hook_failed')
  expect(log()).not.toContain('한글')
  expect(got).toEqual([])
})

test('Hub의 주소가 틀려도 이유를 남기고 0으로 끝난다', async () => {
  await run(['SessionStart', '주소 아님', dir])
  expect(log().trim().split('\n')).toHaveLength(1)
})

test('인자가 없으면 stderr에 이유를 쓰고 0으로 끝난다', async () => {
  expect(await run([])).not.toBe('')
})

test('기록할 폴더가 없으면 토큰 없이 stderr에 이유를 쓰고 0으로 끝난다', async () => {
  const said = await run(['SessionStart', 'http://127.0.0.1:1', join(tmp, '없는 폴더')])
  expect(said).toContain('session_hook_failed')
  expect(said).not.toContain(TOKEN)
})
