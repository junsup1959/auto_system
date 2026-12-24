import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_PORT = 47800
export const DEFAULT_RUN_DIR = join(dirname(fileURLToPath(import.meta.url)), '.run')
export const TOKEN_KINDS = ['session', 'hook', 'control']

export const tokenPath = (runDir, kind) => join(runDir, 'tokens', `${kind}.token`)
export const readToken = file => readFileSync(file, 'utf8').trim()

// hub.mjs와 start-session.ps1 중 먼저 실행된 쪽이 만든다. 이미 있으면 그대로 쓴다.
export function ensureTokens(runDir) {
  mkdirSync(join(runDir, 'tokens'), { recursive: true })
  const tokens = {}
  for (const kind of TOKEN_KINDS) {
    const file = tokenPath(runDir, kind)
    try {
      writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
    tokens[kind] = readToken(file)
    if (tokens[kind].length < 32) throw new Error(`토큰 파일이 비었거나 너무 짧습니다: ${file}`)
  }
  return tokens
}

const sha = s => createHash('sha256').update(s).digest()

// 기록에는 토큰 값 대신 이 상태만 남긴다.
export function tokenState(header, expected) {
  if (header === undefined) return 'missing'
  const value = /^Bearer(?:\s+(.*))?$/i.exec(header.trim())?.[1]?.trim()
  if (value === undefined) return /^Bearer$/i.test(header.trim()) || header.trim() === '' ? 'empty' : 'wrong'
  if (value === '') return 'empty'
  if (value.startsWith('$')) return 'unexpanded'
  return timingSafeEqual(sha(value), sha(expected)) ? 'expected' : 'wrong'
}

export function truncate(value, max = 300) {
  if (value === undefined || value === null) return value
  const s = typeof value === 'string' ? value : JSON.stringify(value)
  return s.length > max ? `${s.slice(0, max)}...(${s.length}자)` : s
}

// secrets에 있는 값은 어떤 필드에 섞여 들어와도 파일에 남지 않는다.
export function createLogger(file, secrets = []) {
  mkdirSync(dirname(file), { recursive: true })
  return entry => {
    let line = JSON.stringify({ ts: new Date().toISOString(), ...entry })
    for (const s of secrets) if (s) line = line.replaceAll(s, '[TOKEN]')
    appendFileSync(file, line + '\n')
    return JSON.parse(line)
  }
}
