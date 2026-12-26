// API 시험이 함께 쓰는 것. 가짜 Runner와 세션을 쓰는 Hub에 로그인한 서버를 올린다.
import { createHash } from 'node:crypto'
import type { InjectOptions, LightMyRequestResponse } from 'fastify'
import { expect, vi } from 'vitest'
import { buildServer, type ServerDeps } from '../src/api/server.ts'
import { Auth } from '../src/auth/auth.ts'
import { Permissions } from '../src/session/permissions.ts'
import { Records } from '../src/session/records.ts'
import { type Hub, setupHub } from './fakes.ts'

export const ORIGIN = 'http://localhost:47801'
export const COOKIE = 'cookie-secret-value'
export const headers = { host: 'localhost:47801', origin: ORIGIN, cookie: `__Host-hub=${COOKIE}` }

export function setupApi() {
  const h: Hub = setupHub()
  h.clock.advance(1_800_000_000_000)
  const kick = vi.fn()
  const deps: ServerDeps = {
    ctx: h.ctx, auth: new Auth(h.ctx), tokens: h.tokens, works: h.works, engine: h.engine, artifacts: h.artifacts,
    settings: {
      hub: { port: 47801 }, web: { origins: [ORIGIN] }, workspaceRoot: h.dirs.workspaces,
      limits: { maxOpenSessions: 6, maxActiveSessions: 2, maxSubagentsPerWork: 2, ackTimeoutSec: 120 },
      sessions: { model: 'opus' },
    },
    permissions: new Permissions({ ctx: h.ctx, transport: h.transport, engine: h.engine, records: new Records(h.ctx) }),
    kick, ready: async () => ({ problems: [] }),
  }
  const app = buildServer(deps)
  h.db.prepare("INSERT INTO users (id, name, password_hash, created_at, totp_secret) VALUES ('u', 'someone', '-', 0, '-')").run()
  h.db.prepare("INSERT INTO auth_sessions (id, user_id, secret_hash, created_at, expires_at) VALUES ('s', 'u', ?, 0, ?)")
    .run(createHash('sha256').update(COOKIE).digest('hex'), h.clock.now() + 10_000_000_000)

  const send = (method: string, url: string, payload?: unknown, extra: Record<string, string> = {}) =>
    app.inject({ method, url, headers: { ...headers, ...extra }, payload } as InjectOptions) as Promise<LightMyRequestResponse>

  return {
    h, app, deps, kick,
    get: (url: string) => send('GET', url),
    post: (url: string, payload?: unknown, extra?: Record<string, string>) => send('POST', url, payload, extra),
    put: (url: string, payload: unknown) => send('PUT', url, payload),
    patch: (url: string, payload: unknown) => send('PATCH', url, payload),
    del: (url: string) => send('DELETE', url),
    /** 실행을 시작하고 실행 id를 돌려준다. */
    async run(workId: string, key: string): Promise<string> {
      const res = await send('POST', `/api/works/${workId}/runs`, {}, { 'idempotency-key': key })
      expect(res.statusCode).toBe(201)
      return res.json().runId
    },
    async close() {
      await app.close()
      h.close()
    },
  }
}

export type Api = ReturnType<typeof setupApi>

/** 답이 protocol의 규격과 정확히 같은지 본다. 규격에 없는 키가 있으면 실패한다. */
export function shaped<T>(schema: { parse(value: unknown): T }, res: LightMyRequestResponse, status = 200): T {
  expect([res.statusCode, res.statusCode === status ? '' : res.body]).toEqual([status, ''])
  const body = res.json()
  const parsed = schema.parse(body)
  expect(parsed).toEqual(body)
  return parsed
}

export function refused(res: LightMyRequestResponse, status: number, message?: string): { error: string; problems?: { path: string }[] } {
  expect([res.statusCode, res.statusCode === status ? '' : res.body]).toEqual([status, ''])
  const body = res.json()
  expect(body.error).toEqual(expect.stringContaining(message ?? ''))
  return body
}
