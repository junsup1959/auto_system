// 웹 화면(1-5)이 생기기 전까지 시험용 Hub를 명령으로 다룬다. 실제 운영 폴더에는 쓰지 않는다.
//   node scripts/dev-api.mjs <시험용 운영 폴더> init                          Hub를 끈 채로 시험용 사용자를 만든다
//   node scripts/dev-api.mjs <시험용 운영 폴더> register <업무 폴더>          scripts/dev-works의 업무를 등록한다
//   node scripts/dev-api.mjs <시험용 운영 폴더> <METHOD> <경로> [JSON 파일|-]  브라우저처럼 API를 부르고 상태와 본문을 보여 준다
//   node scripts/dev-api.mjs <시험용 운영 폴더> usage <업무 id> [--since <시각>]  업무가 쓴 토큰을 실행 밖의 것까지 모두 더한다
// 실제 운영 폴더로 알고 막는 것은 C:/hub(16.2)뿐이다. 다른 곳에 만든 운영 폴더는 사용자나 업무가 있을 때만 알아본다.
// 로그인은 사용자와 같은 길로 한다. 비밀번호, 인증 앱의 비밀값, 쿠키는 <폴더>/dev-login.json에만 두고 화면에 쓰지 않는다.
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { request } from 'node:http'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { text } from 'node:stream/consumers'
import { setTimeout } from 'node:timers/promises'
import { parseArgs, promisify } from 'node:util'
import {
  acquireLease, Auth, base32Decode, hubPaths, leaseHeld, loadSettings, migrate, newEnrolment, openDb, releaseLease, stepAt, totpCode,
} from '../apps/hub/src/index.ts'
import { addCall, noSums } from './measure-cli.ts'

/** 이 파일이 있는 폴더에서만 일한다. init이 사용자도 업무도 없는 폴더에만 만든다. */
const MARKER = 'dev-test-folder'
const LOGIN = 'dev-login.json'
const USER = 'dev'
const PROJECT = 'dev'
const STEP_MS = 30_000
const LEASE_MS = 30_000
const USAGE = `사용법: node scripts/dev-api.mjs <시험용 운영 폴더> init
        node scripts/dev-api.mjs <시험용 운영 폴더> register <업무 폴더>
        node scripts/dev-api.mjs <시험용 운영 폴더> <METHOD> <api/...> [JSON 파일 또는 -]
        node scripts/dev-api.mjs <시험용 운영 폴더> usage <업무 id> [--since 2026-01-31T09:00:00+09:00]`

/** 사용자가 고칠 수 있는 이유. 위치(stack) 없이 보여 준다. */
class Refuse extends Error {}
const hubOff = (port) => new Refuse(`Hub가 127.0.0.1:${port}에서 답하지 않습니다. Hub를 먼저 띄우세요`)

/** 링크나 다른 대소문자로 적어도 실제 운영 폴더(16.2)를 알아본다. */
function assertNotReal(root) {
  if (!/^[a-z]:\\/i.test(root)) throw new Refuse(`이 PC의 드라이브에 있는 폴더를 적으세요: ${root}`)
  // 아직 없는 폴더는 있는 위 폴더까지만 링크를 푼다.
  const real = (path) => (existsSync(path) || dirname(path) === path ? realpathSync.native(path) : join(real(dirname(path)), basename(path)))
  for (const path of [root, real(root)]) {
    if (/^c:\\hub(\\|$)/i.test(path)) throw new Refuse('C:/hub는 실제 운영 폴더라 쓰지 않습니다')
  }
}

const loginFile = (root) => join(root, LOGIN)
const readLogin = (root) => JSON.parse(readFileSync(loginFile(root), 'utf8'))
const saveLogin = (root, login) => writeFileSync(loginFile(root), `${JSON.stringify(login, null, 2)}\n`)

function count(db, table) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
  return exists ? db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() : 0
}

async function init(root) {
  const paths = hubPaths(root)
  const marker = join(root, MARKER)
  const marked = existsSync(marker)
  // 점으로 시작하는 것은 Hub가 만든 저장소(.git)다.
  const files = existsSync(paths.works) ? readdirSync(paths.works).filter((name) => !name.startsWith('.')) : []
  if (!marked && files.length > 0) throw new Refuse(`업무가 있는 폴더라 시험용으로 표시하지 않습니다: ${root}`)
  if (existsSync(root) && !marked && !existsSync(paths.db) && readdirSync(root).some((name) => !['config', 'data', 'works'].includes(name))) {
    throw new Refuse(`운영 폴더가 아닌 것이 들어 있습니다. 빈 폴더를 적으세요: ${root}`)
  }
  mkdirSync(paths.dataDir, { recursive: true })
  const db = openDb(paths.db)
  try {
    const now = () => Date.now()
    const busy = 'Hub가 이 폴더를 쓰고 있습니다. Hub를 끄고 다시 하세요(방금 껐다면 15초 뒤에 다시 하세요)'
    if (leaseHeld(db, now())) throw new Refuse(busy)
    const assertEmpty = () => {
      if (count(db, 'users') > 0) throw new Refuse(marked ? '시험용 사용자를 이미 만들었습니다' : `사용자가 있는 폴더라 시험용으로 표시하지 않습니다: ${root}`)
      if (!marked && count(db, 'works') > 0) throw new Refuse(`업무가 있는 폴더라 시험용으로 표시하지 않습니다: ${root}`)
    }
    // 거절할 DB는 바꾸지 않는다.
    assertEmpty()
    migrate(db)
    const lease = acquireLease(db, `dev-api-${process.pid}`, LEASE_MS, now())
    if (!lease) throw new Refuse(busy)
    try {
      // lease를 얻기 전에 Hub가 떴다 꺼졌을 수 있다.
      assertEmpty()
      writeFileSync(marker, 'scripts/dev-api.mjs가 만든 시험용 폴더다. 실제 업무에 쓰지 않는다.\n')
      const password = randomBytes(24).toString('base64url')
      const { secret } = newEnrolment(USER)
      const step = stepAt(now())
      // 먼저 저장한다. 사용자만 만들고 꺼지면 들어갈 수 없는 사용자가 남는다.
      saveLogin(root, { name: USER, password, secret, step })
      await new Auth({ db, lease, clock: { now } }).createUser(USER, password, secret, totpCode(base32Decode(secret), step))
    } finally {
      releaseLease(db, lease, now())
    }
  } finally {
    db.close()
  }
  return { ok: true, text: `시험용 사용자를 만들었습니다. 로그인 정보: ${loginFile(root)}` }
}

/** 폴더의 DB를 읽기만 한다. Hub가 떠 있어도 된다. */
function reading(root, work) {
  const { db: file } = hubPaths(root)
  if (!existsSync(file)) throw new Refuse(`DB가 없습니다: ${file}`)
  const db = openDb(file)
  try {
    db.pragma('query_only = ON')
    return work(db)
  } finally {
    db.close()
  }
}

/**
 * 포트를 연 프로세스가 이 폴더의 Hub인지 본다. 다른 폴더의 Hub가 같은 포트에 있으면 로그인 정보가 그리로 간다.
 * 이 폴더의 lease를 쥔 Hub의 PID(holder의 hub-<PID>-)와 포트를 연 PID를 비교한다.
 */
async function assertOwnHub(root, port) {
  const holder = reading(root, (db) => db.prepare('SELECT holder FROM leases WHERE expires_at > ?').pluck().get(Date.now()))
  const pid = /^hub-(\d+)-/.exec(holder ?? '')?.[1]
  const { stdout } = await promisify(execFile)(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'netstat.exe'), ['-ano', '-p', 'TCP'], { windowsHide: true })
  // 상태의 이름은 Windows의 언어에 따라 다를 수 있어, 상대가 없는(0.0.0.0:0) 것으로 연 쪽을 찾는다.
  const owners = stdout.split('\n').map((line) => line.trim().split(/\s+/)).filter(([, local, remote]) => local === `127.0.0.1:${port}` && remote === '0.0.0.0:0').map((parts) => parts.at(-1))
  if (owners.length === 0) throw hubOff(port)
  if (pid === undefined || !owners.includes(pid)) throw new Refuse(`127.0.0.1:${port}의 Hub가 이 폴더의 것이 아니라 로그인하지 않았습니다: ${root}`)
}

/** 업무의 모든 사용량. Hub의 실행 사용량과 달리 단계 밖의 것(세션을 연 직후 등)도 더한다. */
function usage(root, args) {
  let parsed
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { since: { type: 'string' } } })
  } catch {
    throw new Refuse(USAGE)
  }
  const { values: { since: text }, positionals: [workId, ...rest] } = parsed
  const since = text === undefined ? 0 : Date.parse(text)
  if (!workId || rest.length > 0) throw new Refuse(USAGE)
  if (Number.isNaN(since)) throw new Refuse(`시각을 읽을 수 없습니다: ${text}`)
  const found = reading(root, (db) => {
    if (!db.prepare('SELECT 1 FROM works WHERE id = ?').get(workId)) throw new Refuse(`없는 업무입니다: ${workId}`)
    const all = noSums()
    const outsideRuns = noSums()
    const rows = db.prepare('SELECT run_id AS runId, source, input, output, cache_read AS cacheRead, cache_creation AS cacheCreation FROM usage WHERE work_id = ? AND at >= ?').all(workId, since)
    for (const row of rows) {
      addCall(all, row)
      if (row.runId === null) addCall(outsideRuns, row)
    }
    const partialRuns = db.prepare('SELECT id FROM runs WHERE work_id = ? AND usage_partial = 1 AND (ended_at IS NULL OR ended_at >= ?)').pluck().all(workId, since)
    const unchecked = db.prepare("SELECT payload FROM events WHERE type = 'sessions.usage_unchecked' AND work_id = ? AND created_at >= ?").pluck().all(workId, since)
    const warnings = [
      rows.length === 0 && '받은 요청이 없습니다',
      partialRuns.length > 0 && `빠진 사용량이 있을 수 있는 실행이 ${partialRuns.length}개 있습니다`,
      unchecked.length > 0 && `확인하지 못한 사용량이 있습니다: ${unchecked.map((payload) => JSON.parse(payload).reason).join(', ')}`,
    ].filter(Boolean)
    return { ...all, outsideRuns, partialRuns, warnings, note: '실행 밖에서 빠진 이벤트는 Hub가 표시하지 않으므로 여기에 나오지 않습니다' }
  })
  return { ok: true, text: JSON.stringify(found, null, 2) }
}

/** 떠 있는 Hub에 브라우저처럼 요청하는 함수를 만든다. */
function client(root) {
  const { hub: { port }, web: { origins: [origin] } } = loadSettings(root)
  if (port === 0) throw new Refuse('hub.port가 0이면 Hub가 어느 포트를 골랐는지 알 수 없습니다. 정해진 포트를 적으세요')

  const send = (method, path, body, headers = {}) => new Promise((done, fail) => {
    const type = body === undefined ? {} : { 'content-type': 'application/json' }
    const all = { host: new URL(origin).host, origin, ...type, ...headers }
    const req = request({ host: '127.0.0.1', port, method, path, headers: all, agent: false }, (res) => {
      text(res).then((answer) => done({ status: res.statusCode, headers: res.headers, body: answer }), fail)
    })
    req.on('error', (error) => fail(error.code === 'ECONNREFUSED' ? hubOff(port) : error))
    req.end(body)
  })

  async function signIn() {
    await assertOwnHub(root, port)
    const login = readLogin(root)
    // Hub는 한 번 쓴 시간 칸의 코드를 다시 받지 않고, 다음 칸의 코드까지 미리 받는다.
    const step = Math.max(stepAt(Date.now()), login.step + 1)
    const wait = (step - 1) * STEP_MS - Date.now()
    if (wait > 0) await setTimeout(wait + 100)
    const body = JSON.stringify({ name: login.name, password: login.password, code: totpCode(base32Decode(login.secret), step) })
    const res = await send('POST', '/api/auth/login', body)
    if (res.status !== 204) throw new Refuse(`로그인하지 못했습니다(${res.status}): ${res.body}`)
    const cookie = String(res.headers['set-cookie']).split(';')[0]
    saveLogin(root, { ...login, step, cookie })
    return cookie
  }

  return async (method, path, body) => {
    // 다시 로그인해서 또 보내도 같은 요청이다.
    const key = { 'idempotency-key': randomUUID() }
    const { cookie } = readLogin(root)
    if (cookie) {
      const res = await send(method, path, body, { ...key, cookie })
      if (res.status !== 401) return res
    }
    return send(method, path, body, { ...key, cookie: await signIn() })
  }
}

/** 상태와 본문 */
function show({ status, body }) {
  let shown = body
  try {
    shown = JSON.stringify(JSON.parse(body), null, 2)
  } catch {
    // 산출물처럼 JSON이 아닌 것은 그대로 보여 준다.
  }
  return { ok: status >= 200 && status < 300, text: shown === '' ? String(status) : `${status}\n${shown}` }
}

async function callApi(root, [method, path, from, ...rest]) {
  if (!path || rest.length > 0) throw new Refuse(USAGE)
  // Git Bash는 /api/...를 C:/Program Files/Git/api/...로 바꾸므로 앞의 /를 빼고 적을 수 있다.
  const url = path.replace(/^\/?/, '/')
  if (!url.startsWith('/api/')) throw new Refuse(`경로는 api/로 시작해야 합니다(Git Bash에서는 앞의 /를 빼세요): ${path}`)
  let body
  if (from !== undefined) {
    // PowerShell 5.1이 만든 파일에는 BOM이 있다.
    body = (from === '-' ? await text(process.stdin) : readFileSync(from, 'utf8')).replace(/^\uFEFF/, '')
    try {
      JSON.parse(body)
    } catch {
      throw new Refuse(`JSON이 아닙니다: ${from === '-' ? '표준 입력' : from}`)
    }
  }
  return show(await client(root)(method, url, body))
}

/** 업무 폴더의 work.yaml, instructions.md, scripts, templates를 등록한다. 자료와 저장할 폴더의 위치는 PC마다 달라 이때 채운다. */
async function register(root, [from, ...rest]) {
  if (!from || rest.length > 0) throw new Refuse(USAGE)
  const dir = resolve(from)
  if (!existsSync(join(dir, 'work.yaml'))) throw new Refuse(`work.yaml이 없습니다: ${dir}`)
  const posix = (path) => path.replaceAll('\\', '/')
  const results = join(root, 'dev-results', basename(dir))
  const yaml = readFileSync(join(dir, 'work.yaml'), 'utf8').replaceAll('{{업무 폴더}}', posix(dir)).replaceAll('{{저장 폴더}}', posix(results))
  const names = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => posix(join(entry.parentPath, entry.name)).slice(posix(dir).length + 1))
    .filter((name) => /^(instructions\.md$|scripts\/|templates\/)/.test(name))
  const files = Object.fromEntries(names.map((name) => [name, readFileSync(join(dir, name), 'utf8')]))

  const api = client(root)
  const project = await api('POST', '/api/projects', JSON.stringify({ id: PROJECT, name: '시험' }))
  // 409는 앞에서 이미 등록한 것이다.
  if (project.status !== 201 && project.status !== 409) return show(project)
  // Hub는 저장할 폴더를 만들지 않는다.
  mkdirSync(results, { recursive: true })
  return show(await api('POST', '/api/works', JSON.stringify({ yaml, files })))
}

/** 명령 하나를 하고 보여 줄 글과 성공했는지를 돌려준다. 할 수 없으면 던진다. 시험은 프로세스를 띄우지 않고 이것을 부른다. */
export async function run([folder, command, ...rest]) {
  if (!folder || !command) throw new Refuse(USAGE)
  if (!isAbsolute(folder)) throw new Refuse(`운영 폴더는 절대 경로로 적으세요: ${folder}`)
  const root = resolve(folder)
  assertNotReal(root)
  if (command === 'init') {
    if (rest.length > 0) throw new Refuse(USAGE)
    return init(root)
  }
  if (!existsSync(join(root, MARKER)) || !existsSync(loginFile(root))) throw new Refuse(`시험용으로 표시한 폴더가 아닙니다. 먼저 init을 하세요: ${root}`)
  if (command === 'usage') return usage(root, rest)
  if (command === 'register') return register(root, rest)
  if (!/^(GET|POST|PUT|PATCH|DELETE)$/.test(command)) throw new Refuse(USAGE)
  return callApi(root, [command, ...rest])
}

if (import.meta.main) {
  try {
    const { ok, text } = await run(process.argv.slice(2))
    console.log(text)
    if (!ok) process.exitCode = 1
  } catch (error) {
    // Hub의 Refused(설정이 틀린 것 등)도 이유만 보여 준다.
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
