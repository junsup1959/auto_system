// 일반 CLI 세션이 쓴 토큰을 받아 더하는 작은 수신기: node scripts/measure-cli.ts <결과 파일> [--port <포트>]
// 세션을 연 때부터 끝날 때까지를 모두 더한다. Hub의 실행 사용량은 agent 단계의 것만이라 바로 비교할 수 없다.
// 업무 세션 쪽은 단계 밖의 것까지 더하는 `scripts/dev-api.mjs <폴더> usage <업무 id>`와 비교한다. 세션 하나마다 새로 띄운다.
// 받은 기록에는 계정 정보가 있다. 합계만 파일에 쓰고 나머지는 저장하지도 보여 주지도 않는다.
import { existsSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { usageEnv } from '../apps/bridge/src/launch.ts'
import { type Call, readUsage, usageGroup } from '../apps/hub/src/session/usage.ts'

const PATH = '/v1/logs'
const MAX_BODY = 16 * 1024 * 1024

export interface Sum {
  requests: number
  input: number
  cacheWrite: number
  cacheRead: number
  output: number
}
export interface Sums {
  main: Sum
  subagents: Sum
  other: Sum
}
export interface Totals extends Sums {
  /** 번호가 비어 있는 이벤트의 수. 늦게 오면 줄어든다. 마지막 묶음이 오지 않은 것은 알 수 없다. */
  missingEvents: number
  /** 비어 있지 않으면 합계를 그대로 믿을 수 없다. */
  warnings: string[]
}

/** 받은 묶음을 더한다. 같은 묶음이 다시 와도 한 번만 센다. */
export class Meter {
  private readonly sums = noSums()
  private readonly requests = new Set<string>()
  /** 이벤트의 번호 -> 시각 */
  private readonly seen = new Map<number, number>()
  private last = -1
  private rejected = 0
  private unreadable = 0
  private unnumbered = false
  private restarted = false

  /** 읽지 못한 기록의 수를 돌려준다. 본문을 읽을 수 없으면 던진다. */
  add(body: unknown, now = Date.now()): number {
    let batch: ReturnType<typeof readUsage>
    try {
      batch = readUsage(body, now)
    } catch (error) {
      this.unreadable++
      throw error
    }
    for (const { seq, at } of batch.numbered) {
      // 같은 번호가 다른 시각에 왔으면 다시 보낸 것이 아니라 처음부터 다시 센 것이다.
      if ((this.seen.get(seq) ?? at) !== at) this.restarted = true
      this.seen.set(seq, at)
      this.last = Math.max(this.last, seq)
    }
    for (const call of batch.calls) {
      if (this.requests.has(call.requestId)) continue
      this.requests.add(call.requestId)
      addCall(this.sums, call)
    }
    this.rejected += batch.rejected
    this.unnumbered ||= batch.unnumbered
    return batch.rejected
  }

  /** 본문이 JSON도 아니었다. */
  broken(): void {
    this.unreadable++
  }

  totals(): Totals {
    const missingEvents = this.last + 1 - this.seen.size
    const warnings = [
      this.requests.size === 0 && '받은 요청이 없습니다. 환경 변수를 준 창에서 claude를 열었는지 확인하세요',
      missingEvents > 0 && `이벤트 ${missingEvents}개가 오지 않았습니다. 합계가 실제보다 작을 수 있습니다`,
      this.restarted && '이벤트의 번호를 처음부터 다시 셌습니다. 세션을 둘 이상 연 것이면 합계가 섞였고, 빠진 이벤트의 수도 맞지 않습니다',
      this.unnumbered && '번호가 없는 요청이 있어 빠진 것이 있는지 알 수 없습니다',
      this.rejected > 0 && `읽을 수 없는 기록이 ${this.rejected}개 있습니다`,
      this.unreadable > 0 && `읽을 수 없는 묶음이 ${this.unreadable}개 있습니다`,
    ].filter((text) => text !== false)
    return { ...structuredClone(this.sums), missingEvents, warnings }
  }
}

export function noSums(): Sums {
  const none = (): Sum => ({ requests: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0 })
  return { main: none(), subagents: none(), other: none() }
}

/** 요청 하나를 더한다. dev-api의 usage도 이것으로 더해 두 쪽의 기준이 같다. */
export function addCall(sums: Sums, { source, input, cacheCreation, cacheRead, output }: Pick<Call, 'source' | 'input' | 'cacheCreation' | 'cacheRead' | 'output'>): void {
  const sum = sums[usageGroup(source)]
  sum.requests++
  sum.input += input
  sum.cacheWrite += cacheCreation
  sum.cacheRead += cacheRead
  sum.output += output
}

/** 묶음을 받을 때마다 결과 파일을 고쳐 쓴다. 창을 닫아도 그때까지의 합계가 남는다. 앞의 측정을 덮어쓰지 않게 있는 파일은 거절한다. */
export async function startReceiver(file: string, port = 0): Promise<{ server: Server; url: string; meter: Meter }> {
  const meter = new Meter()
  const text = () => `${JSON.stringify(meter.totals(), null, 2)}\n`
  if (existsSync(file)) throw new Error(`이미 있는 파일입니다. 다른 이름을 적으세요: ${file}`)
  const server = createServer((req, res) => {
    const answer = (status: number, body: object = {}) =>
      void res.writeHead(status, { 'content-type': 'application/json', ...(status >= 400 && { connection: 'close' }) }).end(JSON.stringify(body))
    if (req.method !== 'POST' || req.url !== PATH) return answer(404)
    // 브라우저로 연 다른 사이트는 이 형식을 허락 없이 보내지 못한다.
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return answer(415)
    const chunks: Buffer[] = []
    let size = 0
    req.on('error', () => {})
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= MAX_BODY) chunks.push(chunk)
    })
    req.on('end', () => {
      let rejected: number
      try {
        if (size > MAX_BODY) throw new RangeError()
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        rejected = meter.add(body)
      } catch (error) {
        // add가 읽지 못한 것은 이미 셌다.
        if (error instanceof SyntaxError || error instanceof RangeError) meter.broken()
        writeFileSync(file, text())
        return answer(400)
      }
      writeFileSync(file, text())
      answer(200, rejected > 0 ? { partialSuccess: { rejectedLogRecords: String(rejected) } } : {})
    })
  })
  await new Promise<void>((done, fail) => server.once('error', fail).listen(port, '127.0.0.1', done))
  try {
    writeFileSync(file, text(), { flag: 'wx' })
  } catch (error) {
    server.close()
    throw error
  }
  return { server, meter, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${PATH}` }
}

function show({ main, subagents, other, warnings }: Totals): void {
  console.table({ main, subagents, other })
  for (const warning of warnings) console.log(`주의: ${warning}`)
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { port: { type: 'string', default: '0' } } })
  const port = Number(values.port)
  if (positionals.length !== 1 || !/^\d+$/.test(values.port) || port > 65535) {
    throw new Error('사용법: node scripts/measure-cli.ts <결과 파일> [--port <포트>]')
  }
  const file = resolve(positionals[0]!)
  const { url, meter } = await startReceiver(file, port)
  console.log('세션을 열 PowerShell 창에 아래를 붙여 넣고 그 창에서 claude를 여세요. 이 창에만 적용됩니다.\n')
  for (const [name, value] of Object.entries(usageEnv(url))) console.log(`$env:${name} = '${value}'`)
  console.log(`\n합계: ${file}\n마지막 사용량은 claude를 끝낼 때 옵니다. /exit로 먼저 끝낸 뒤 여기서 Ctrl+C를 누르세요.`)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) {
    process.on(signal, () => {
      show(meter.totals())
      process.exit(0)
    })
  }
}

if (import.meta.main) {
  try {
    await main()
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 1
  }
}
