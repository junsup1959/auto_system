import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { startHub } from '../hub.mjs'
import { readToken, tokenPath } from '../lib.mjs'

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
export const sleep = ms => new Promise(r => setTimeout(r, ms))

export async function until(fn, what, ms = 10_000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`시간 초과: ${what}`)
    await sleep(25)
  }
}

// t.after는 등록한 순서로 실행되므로, 폴더를 지우기 전에 프로세스가 끝나도록 역순으로 정리한다.
const stacks = new WeakMap()
export function cleanup(t, fn) {
  if (!stacks.has(t)) {
    stacks.set(t, [])
    t.after(async () => {
      for (const f of stacks.get(t).reverse()) await f()
    })
  }
  stacks.get(t).push(fn)
}

export function tempDir(t, name = 'phase0 test-') {
  const dir = mkdtempSync(join(tmpdir(), name))
  cleanup(t, () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  return dir
}

export async function setupHub(t) {
  const runDir = tempDir(t)
  const hub = await startHub({ port: 0, runDir })
  cleanup(t, () => hub.close())
  const token = kind => readToken(tokenPath(runDir, kind))
  const base = `http://127.0.0.1:${hub.port}`
  const control = async (method, path, body) => {
    const res = await fetch(`${base}/control/${path}`, {
      method, headers: { Authorization: `Bearer ${token('control')}` }, body: body && JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }
  const events = () =>
    readFileSync(join(runDir, 'log', 'events.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  return { hub, runDir, token, base, control, events, port: hub.port }
}

export const bridgeEnv = (h, extra) => ({
  HUB_URL: `ws://127.0.0.1:${h.port}/session`,
  WORK_ID: 'test',
  WORK_TOKEN_FILE: tokenPath(h.runDir, 'session'),
  BRIDGE_LOG: join(h.runDir, 'log', 'bridge.log'),
  ...extra,
})

// SDK의 Client가 Claude Code를 대신한다.
export async function startClient(t, h, extraEnv) {
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(ROOT, 'bridge.mjs')], env: bridgeEnv(h, extraEnv), stderr: 'pipe',
  })
  const client = new Client({ name: 'fake-claude', version: '1.2.3' })
  const notifications = []
  client.fallbackNotificationHandler = async n => void notifications.push(n)
  const c = { client, transport, notifications, revision: null }
  transport.setProtocolVersion = v => (c.revision = v)
  await client.connect(transport)
  cleanup(t, () => client.close())
  await until(async () => (await h.control('GET', 'status')).body.bridge.connected, 'bridge 연결')
  c.next = method => until(() => {
    const i = notifications.findIndex(n => n.method === method)
    return i >= 0 && notifications.splice(i, 1)[0]
  }, method)
  c.askPermission = params => client.notification({ method: 'notifications/claude/channel/permission_request', params })
  return c
}

export const run = (file, args, options = {}) =>
  new Promise(resolve => {
    const child = execFile(file, args, { encoding: 'utf8', windowsHide: true, ...options }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, stdout, stderr }))
    child.stdin.end(options.input ?? '')
  })
