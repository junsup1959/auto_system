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

/** endInput이 false면 stdin을 닫지 않는다. */
async function run(args: string[], { token = TOKEN, windowId = 'v1', endInput = true }: { token?: string; windowId?: string; endInput?: boolean } = {}) {
  const child = spawn(process.execPath, [HOOK, ...args], { env: { ...process.env, HUB_HOOK_TOKEN: token, HUB_WINDOW_ID: windowId }, windowsHide: true })
  let [stdout, stderr] = ['', '']
  child.stdout.on('data', (text) => (stdout += text))
  child.stderr.on('data', (text) => (stderr += text))
  child.stdin.on('error', () => {})
  child.stdin.write(INPUT)
  if (endInput) child.stdin.end()
  const began = performance.now()
  const code = await new Promise((resolve) => child.on('close', resolve))
  child.stdin.destroy()
  expect([code, stdout]).toEqual([0, ''])
  expect(performance.now() - began).toBeLessThan(5000)
  return stderr
}
const log = () => (existsSync(join(dir, 'session-hook.log')) ? readFileSync(join(dir, 'session-hook.log'), 'utf8') : '')

test.each(['SessionStart', 'SessionEnd'])('%s를 Hub에 그대로 전하고 아무것도 출력하지 않는다', async (event) => {
  const url = await listen(200)
  await run([event, url, dir])
  expect(got).toEqual([{ url: `/hooks/${event}`, window: 'v1', auth: `Bearer ${TOKEN}`, type: 'application/json', body: INPUT }])
  expect(log()).toBe('')
})

test('Hub가 없거나 거절하거나 답하지 않아도 5초 안에 0으로 끝나고 이유만 남긴다', async () => {
  const url = await listen(401)
  await run(['SessionStart', url, dir])
  expect(log()).toContain('401')
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = undefined
  await run(['SessionStart', url, dir])
  expect(log()).toContain('ECONNREFUSED')
  const silent = await listen()
  await Promise.all([run(['SessionEnd', silent, dir]), run(['SessionStart', url, dir], { endInput: false })])
  expect(log().match(/timeout/g)).toHaveLength(2)
  expect(log()).not.toMatch(new RegExp(`${TOKEN}|비밀|답의 내용`))
}, 20_000)

test('받은 것이 틀려도 0으로 끝난다', async () => {
  const url = await listen(200)
  await run(['SessionStart', url, dir], { token: '' })
  await run(['SessionStart', url, dir], { token: '한글\ntoken' })
  await run(['SessionStart', url, dir], { windowId: '' })
  await run(['Stop', url, dir])
  await run(['SessionStart', '주소 아님', dir])
  expect(log().trim().split('\n')).toHaveLength(5)
  expect(log()).not.toContain('한글')
  expect(await run([])).not.toBe('')
  expect(await run(['SessionStart', 'http://127.0.0.1:1', join(tmp, '없는 폴더')])).not.toContain(TOKEN)
  expect(got).toEqual([])
})
