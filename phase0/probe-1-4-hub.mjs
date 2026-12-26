// 1-4 작업 1의 버릴 시험 코드. 0단계 Hub(47800)와 OpenTelemetry 로그 수신(47802).
// 이름과 숫자만 남긴다. 계정 정보는 적지 않는다.
import { createServer } from 'node:http'
import { join } from 'node:path'
import { startHub } from './hub.mjs'
import { createLogger, DEFAULT_RUN_DIR, readToken, tokenPath, tokenState } from './lib.mjs'

const hub = await startHub()
const log = createLogger(join(DEFAULT_RUN_DIR, 'log', 'probe-otel.jsonl'))
const KEEP = /^(event\.|.*tokens$|query_source$|agent|model$|request_id$|prompt\.id$|session\.id$|skill|plugin|effort$)/
createServer(async (req, res) => {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const token = tokenState(req.headers.authorization, readToken(tokenPath(DEFAULT_RUN_DIR, 'hook')))
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    for (const r of body.resourceLogs ?? []) for (const s of r.scopeLogs ?? []) for (const l of s.logRecords ?? []) {
      const all = Object.fromEntries((l.attributes ?? []).map((a) => [a.key, Object.values(a.value)[0]]))
      log({
        path: req.url, token, name: l.body?.stringValue, time: l.timeUnixNano, all_keys: Object.keys(all),
        ...Object.fromEntries(Object.entries(all).filter(([k]) => KEEP.test(k))),
      })
    }
  } catch (e) {
    log({ path: req.url, token, type: req.headers['content-type'], error: e.message, size: Buffer.concat(chunks).length })
  }
  res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
}).listen(47802, '127.0.0.1', () => console.log(`Hub ${hub.port}, OTel 47802`))
