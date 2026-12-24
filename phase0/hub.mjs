import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { createLogger, DEFAULT_PORT, DEFAULT_RUN_DIR, ensureTokens, tokenState, truncate } from './lib.mjs'

const MAX_BODY = 32 * 1024 * 1024
const RING = 2000
const LOGGED_HOOK_VALUES = [
  'session_id', 'source', 'reason', 'agent_id', 'agent_type', 'tool_name', 'tool_use_id', 'tool_input', 'error', 'permission_mode',
]

export async function startHub({ port = DEFAULT_PORT, runDir = DEFAULT_RUN_DIR } = {}) {
  const tokens = ensureTokens(runDir)
  const write = createLogger(join(runDir, 'log', 'events.jsonl'), Object.values(tokens))
  const ring = []
  let seq = 0
  const log = entry => {
    const saved = { seq: ++seq, ...write(entry) }
    ring.push(saved)
    if (ring.length > RING) ring.shift()
    return saved
  }

  const startedAt = Date.now()
  let bridge = null // { ws, info }
  let block = false
  let dropUntil = 0
  let lastSession = null
  const messages = new Map()
  const permissions = new Map()
  const handled = new Map() // 요청 id -> 결과. 재전송된 같은 id는 다시 처리하지 않는다.
  const steps = []

  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body))
  }
  const empty = res => {
    res.writeHead(200, { 'content-length': '0' })
    res.end()
  }

  // 브라우저와 DNS rebinding을 막는다. 토큰보다 먼저 검사한다.
  function badOrigin(req) {
    const actual = server.address().port
    const host = (req.headers.host ?? '').toLowerCase()
    if (host !== `127.0.0.1:${actual}` && host !== `localhost:${actual}`) return 'host'
    if (req.headers.origin !== undefined) return 'origin'
    return null
  }

  function reject(req, reason, token) {
    log({ type: 'rejected', reason, token, method: req.method, path: truncate(req.url.split('?')[0], 100) })
  }

  async function readBody(req) {
    const chunks = []
    let size = 0
    for await (const c of req) {
      size += c.length
      if (size > MAX_BODY) throw new Error('본문이 너무 큽니다')
      chunks.push(c)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  }

  async function onHook(req, res, event, token) {
    let input = {}
    let parseError
    try {
      input = await readBody(req)
      if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('객체가 아닙니다')
    } catch (e) {
      input = {}
      parseError = e.message
    }
    const denied = block && event === 'PreToolUse'
    const values = {}
    for (const k of LOGGED_HOOK_VALUES) if (k in input) values[k] = truncate(input[k])
    log({
      type: 'hook',
      event,
      via: req.headers['x-phase0-via'] === 'command' ? 'command' : 'http',
      token,
      fields: Object.keys(input).sort(),
      ...values,
      has_background_tasks: 'background_tasks' in input,
      background_tasks_count: Array.isArray(input.background_tasks) ? input.background_tasks.length : undefined,
      denied: denied || undefined,
      parse_error: parseError,
    })
    if (input.session_id && input.session_id !== lastSession) {
      log({ type: 'session_id_changed', from: lastSession, to: truncate(input.session_id), at_event: event })
      lastSession = String(input.session_id)
    }
    if (denied) {
      return json(res, 200, {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: '사용자가 업무를 정지했습니다. 다시 시도하지 말고 턴을 끝내세요.',
        },
      })
    }
    empty(res)
  }

  function send(content, meta) {
    const message_id = `m_${randomBytes(6).toString('hex')}`
    const msg = { message_id, content, state: 'sent', sent_at: new Date().toISOString(), replies: [] }
    messages.set(message_id, msg)
    bridge.ws.send(JSON.stringify({ type: 'message', content, meta: { ...meta, message_id } }))
    log({ type: 'message_sent', message_id, content: truncate(content), meta })
    return msg
  }

  async function onControl(req, res, url) {
    const cmd = url.pathname.slice('/control/'.length)
    if (req.method === 'GET') {
      if (cmd === 'status') {
        return json(res, 200, {
          hub: { pid: process.pid, uptime_s: Math.round((Date.now() - startedAt) / 1000), last_seq: seq },
          bridge: bridge ? { connected: true, ...bridge.info } : { connected: false },
          drop_remaining_s: Math.max(0, Math.ceil((dropUntil - Date.now()) / 1000)),
          block,
          last_session_id: lastSession,
          pending_permissions: [...permissions.values()].filter(p => p.state === 'pending').length,
          messages: [...messages.values()].slice(-10),
          steps: steps.slice(-10),
        })
      }
      if (cmd === 'permissions') {
        const all = url.searchParams.has('all')
        return json(res, 200, [...permissions.values()].filter(p => all || p.state === 'pending'))
      }
      if (cmd === 'events') {
        const since = Number(url.searchParams.get('since') ?? 0)
        const last = Number(url.searchParams.get('last') ?? RING)
        return json(res, 200, ring.filter(e => e.seq > since).slice(-last))
      }
      return json(res, 404, { error: '없는 명령입니다' })
    }

    if (req.method !== 'POST') return json(res, 405, { error: 'GET 또는 POST만 됩니다' })
    let body
    try {
      body = await readBody(req)
    } catch (e) {
      return json(res, 400, { error: e.message })
    }

    if (cmd === 'send') {
      const { text, meta = {} } = body
      if (typeof text !== 'string' || text === '') return json(res, 400, { error: 'text가 필요합니다' })
      const badKey = Object.keys(meta).find(k => !/^[A-Za-z0-9_]+$/.test(k) || k === 'message_id')
      if (badKey) return json(res, 400, { error: `쓸 수 없는 meta 키입니다: ${badKey}` })
      if (!bridge) return json(res, 409, { error: 'bridge가 연결되어 있지 않아 보내지 않았습니다' })
      return json(res, 200, send(text, Object.fromEntries(Object.entries(meta).map(([k, v]) => [k, String(v)]))))
    }
    if (cmd === 'verdict') {
      const { request_id, behavior } = body
      if (behavior !== 'allow' && behavior !== 'deny') return json(res, 400, { error: 'allow 또는 deny만 됩니다' })
      const p = permissions.get(request_id)
      if (!p) return json(res, 404, { error: '없는 승인 요청입니다' })
      if (p.state !== 'pending') {
        log({ type: 'verdict_refused', request_id: p.request_id, state: p.state })
        return json(res, 409, { error: `이미 처리한 요청입니다 (${p.state})` })
      }
      if (!bridge) return json(res, 409, { error: 'bridge가 연결되어 있지 않아 보내지 않았습니다' })
      p.state = behavior
      p.decided_at = new Date().toISOString()
      bridge.ws.send(JSON.stringify({ type: 'verdict', request_id: p.request_id, behavior }))
      log({ type: 'verdict_sent', request_id: p.request_id, behavior, tool_name: p.tool_name })
      return json(res, 200, p)
    }
    if (cmd === 'block') {
      if (typeof body.on !== 'boolean') return json(res, 400, { error: 'on은 true 또는 false입니다' })
      block = body.on
      log({ type: 'block', on: block })
      return json(res, 200, { block })
    }
    if (cmd === 'drop') {
      const seconds = Number(body.seconds)
      if (!(seconds > 0 && seconds <= 3600)) return json(res, 400, { error: '초는 0보다 크고 3600 이하여야 합니다' })
      dropUntil = Date.now() + seconds * 1000
      const had = bridge !== null
      log({ type: 'drop', seconds, was_connected: had })
      for (const c of wss.clients) c.terminate()
      return json(res, 200, { dropped: had, refuse_seconds: seconds })
    }
    json(res, 404, { error: '없는 명령입니다' })
  }

  const server = createServer(async (req, res) => {
    try {
      const bad = badOrigin(req)
      if (bad) {
        reject(req, bad)
        return json(res, 403, { error: 'forbidden' })
      }
      const url = new URL(req.url, 'http://127.0.0.1')
      const hook = /^\/hooks\/([A-Za-z]{1,40})$/.exec(url.pathname)
      const kind = hook ? 'hook' : url.pathname.startsWith('/control/') ? 'control' : null
      if (!kind) return json(res, 404, { error: 'not found' })
      const token = tokenState(req.headers.authorization, tokens[kind])
      if (token !== 'expected') {
        reject(req, 'token', token)
        return json(res, 401, { error: 'unauthorized' })
      }
      if (kind === 'control') return await onControl(req, res, url)
      if (req.method !== 'POST') return json(res, 405, { error: 'POST만 됩니다' })
      await onHook(req, res, hook[1], token)
    } catch (e) {
      log({ type: 'hub_error', error: truncate(e.message) })
      if (!res.headersSent) json(res, 500, { error: 'internal' })
      else res.end()
    }
  })

  // --- bridge WebSocket ---
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY })
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {})
    const refuse = (status, text) => socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    const bad = badOrigin(req)
    if (bad) {
      reject(req, bad)
      return refuse(403, 'Forbidden')
    }
    if (req.url !== '/session') return refuse(404, 'Not Found')
    const token = tokenState(req.headers.authorization, tokens.session)
    if (token !== 'expected') {
      reject(req, 'token', token)
      return refuse(401, 'Unauthorized')
    }
    if (Date.now() < dropUntil) return refuse(503, 'Service Unavailable')
    wss.handleUpgrade(req, socket, head, onBridge)
  })

  function onBridge(ws) {
    ws.on('error', e => log({ type: 'bridge_error', error: truncate(e.message) }))
    ws.on('close', code => {
      if (bridge?.ws !== ws) return
      log({ type: 'bridge_disconnected', code, instance_id: bridge.info.instance_id })
      bridge = null
    })
    ws.on('message', raw => {
      let m
      try {
        m = JSON.parse(raw.toString('utf8'))
      } catch {
        return log({ type: 'bridge_error', error: 'JSON이 아닌 메시지' })
      }
      if (m.type === 'hello') {
        const info = {
          work_id: m.work_id, pid: m.pid, instance_id: m.instance_id,
          protocol_requested: m.protocol_requested, protocol_negotiated: m.protocol_negotiated,
          client: m.client, connected_at: new Date().toISOString(),
        }
        // 새 세션의 bridge가 이전 것을 대신한다. 4001을 받은 쪽은 다시 연결하지 않는다.
        const old = bridge
        bridge = { ws, info }
        if (old && old.ws !== ws) {
          log({ type: 'bridge_replaced', old: old.info.instance_id, new: m.instance_id })
          old.ws.close(4001, 'replaced')
        }
        return log({ type: 'bridge_connected', ...info })
      }
      if (bridge?.ws !== ws) return
      if (m.type === 'call' || m.type === 'permission_request') {
        let result = handled.get(m.id)
        if (result) {
          log({ type: 'duplicate_request', id: m.id, kind: m.type })
        } else {
          result = m.type === 'call' ? onCall(m) : onPermissionRequest(m)
          handled.set(m.id, result)
        }
        ws.send(JSON.stringify({ type: 'result', id: m.id, ...result }))
      }
    })
  }

  function onCall({ id, tool, args }) {
    log({ type: 'tool_call', id, tool, args: truncate(args, 1000) })
    if (tool === 'complete_step') {
      steps.push({ ...args, at: new Date().toISOString() })
      return { ok: true, text: '단계 완료를 기록했습니다.' }
    }
    const msg = messages.get(args.message_id)
    if (!msg) return { ok: false, text: `모르는 message_id입니다: ${args.message_id}` }
    if (tool === 'ack') {
      if (!msg.acked_at) {
        msg.acked_at = new Date().toISOString()
        msg.ack_ms = Date.parse(msg.acked_at) - Date.parse(msg.sent_at)
        msg.state = 'acked'
      }
      return { ok: true, text: '수신을 확인했습니다.' }
    }
    if (tool === 'reply') {
      msg.replies.push(args.text)
      return { ok: true, text: '답변을 전달했습니다.' }
    }
    return { ok: false, text: `모르는 도구입니다: ${tool}` }
  }

  function onPermissionRequest({ params }) {
    const reused = permissions.has(params.request_id)
    log({
      type: 'permission_request', request_id: params.request_id, tool_name: params.tool_name,
      description: truncate(params.description), input_preview: truncate(params.input_preview, 1000),
      fields: Object.keys(params).sort(), id_reused: reused || undefined,
    })
    // 같은 id가 다시 쓰이면 Claude Code도 원격 답변을 버리므로 터미널에서 답해야 한다.
    if (!reused) {
      permissions.set(params.request_id, { ...params, state: 'pending', received_at: new Date().toISOString() })
    }
    return { ok: true }
  }

  await new Promise((resolve, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, '127.0.0.1', resolve)
  })
  const actualPort = server.address().port
  log({ type: 'hub_started', port: actualPort, pid: process.pid })

  return {
    port: actualPort,
    async close() {
      for (const c of wss.clients) c.terminate()
      await new Promise(r => wss.close(r))
      server.closeAllConnections()
      await new Promise(r => server.close(r))
    },
  }
}

if (import.meta.main) {
  const port = Number(process.env.PHASE0_PORT ?? DEFAULT_PORT)
  const runDir = process.env.PHASE0_RUN_DIR ?? DEFAULT_RUN_DIR
  try {
    const hub = await startHub({ port, runDir })
    console.log(`Hub 실행 중: http://127.0.0.1:${hub.port} (pid ${process.pid})`)
    console.log(`이벤트 기록: ${join(runDir, 'log', 'events.jsonl')}`)
    console.log('다른 창에서 node ctl.mjs status 로 확인합니다. 끝내려면 Ctrl+C를 누릅니다.')
  } catch (e) {
    console.error(e.code === 'EADDRINUSE' ? `포트 ${port}를 이미 쓰고 있습니다. Hub가 이미 실행 중인지 확인하세요.` : e.message)
    process.exit(1)
  }
}
