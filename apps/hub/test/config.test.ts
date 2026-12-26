import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { hubPaths, loadSettings } from '../src/config.ts'
import { Refused } from '../src/errors.ts'

const DEFAULTS = {
  hub: { port: 47801 },
  web: { origins: ['http://localhost:47801'] },
  workspaceRoot: 'C:/work/hub-workspaces',
  limits: { maxOpenSessions: 6, maxActiveSessions: 2, maxSubagentsPerWork: 2, ackTimeoutSec: 120 },
  sessions: { model: 'opus' },
}

let tmp: string
let root: string

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'hub 설정 '))
  root = join(tmp, 'hub')
  mkdirSync(join(root, 'config'), { recursive: true })
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function load(yaml: string) {
  writeFileSync(join(root, 'config', 'settings.yaml'), yaml)
  return loadSettings(root)
}

test('적지 않은 값은 기본값이다', () => {
  expect(load('')).toEqual(DEFAULTS)
  expect(load('# 설명만 있다\n')).toEqual(DEFAULTS)
  expect(load('hub: {}\nweb: {}\nlimits: { ackTimeoutSec: 5 }\n')).toEqual({ ...DEFAULTS, limits: { ...DEFAULTS.limits, ackTimeoutSec: 5 } })
})

test('적은 값을 쓴다. 포트 0은 빈 포트다', () => {
  const workspaceRoot = join(tmp, '작업 공간')
  const settings = load(`
hub: { port: 0 }
web: { origins: ['https://203.0.113.7:8443', 'https://[2001:db8::1]', 'http://localhost:5173'] }
workspaceRoot: '${workspaceRoot}'
limits: { maxOpenSessions: 3, maxActiveSessions: 1, maxSubagentsPerWork: 4, ackTimeoutSec: 30 }
sessions: { model: sonnet }
`)
  expect(settings).toEqual({
    hub: { port: 0 },
    web: { origins: ['https://203.0.113.7:8443', 'https://[2001:db8::1]', 'http://localhost:5173'] },
    workspaceRoot,
    limits: { maxOpenSessions: 3, maxActiveSessions: 1, maxSubagentsPerWork: 4, ackTimeoutSec: 30 },
    sessions: { model: 'sonnet' },
  })
})

test('저장소의 config/settings.yaml은 기본값과 같다', () => {
  const file = fileURLToPath(new URL('../../../config/settings.yaml', import.meta.url))
  expect(load(readFileSync(file, 'utf8'))).toEqual(DEFAULTS)
})

test.each([
  ['모르는 키', 'port: 1', 'port'],
  ['안쪽의 모르는 키', 'hub: { prot: 1 }', 'hub.prot'],
  ['따로 정할 수 없는 폴더', 'dataDir: C:/data', 'dataDir'],
  ['글자인 포트', "hub: { port: '47801' }", 'hub.port'],
  ['범위를 벗어난 포트', 'hub: { port: 65536 }', 'hub.port'],
  ['빈 값', 'hub:', 'hub'],
  ['빈 주소 목록', 'web: { origins: [] }', 'web.origins'],
  ['빗금으로 끝나는 주소', "web: { origins: ['https://a.example/'] }", 'web.origins.0'],
  ['경로가 있는 주소', "web: { origins: ['http://localhost:47801', 'https://a.example/x'] }", 'web.origins.1'],
  ['기본 포트를 적은 주소', "web: { origins: ['https://a.example:443'] }", 'web.origins.0'],
  ['대문자 주소', "web: { origins: ['https://A.example'] }", 'web.origins.0'],
  ['모든 주소', "web: { origins: ['*'] }", 'web.origins.0'],
  ['null 주소', "web: { origins: ['null'] }", 'web.origins.0'],
  ['웹이 아닌 주소', "web: { origins: ['ftp://a.example'] }", 'web.origins.0'],
  ['상대 경로', 'workspaceRoot: workspaces', 'workspaceRoot'],
  ['드라이브 없는 경로', 'workspaceRoot: /work', 'workspaceRoot'],
  ['0인 한도', 'limits: { maxActiveSessions: 0 }', 'limits.maxActiveSessions'],
  ['0인 세션 수', 'limits: { maxOpenSessions: 0 }', 'limits.maxOpenSessions'],
  ['0인 서브에이전트 수', 'limits: { maxSubagentsPerWork: 0 }', 'limits.maxSubagentsPerWork'],
  ['빈 모델', "sessions: { model: '' }", 'sessions.model'],
  ['빈칸뿐인 모델', "sessions: { model: ' ' }", 'sessions.model'],
])('어느 키가 틀렸는지 알리고 거절한다: %s', (_name, yaml, key) => {
  expect(() => load(yaml)).toThrow(Refused)
  expect(() => load(yaml)).toThrow(`\n  ${key}: `)
  expect(() => load(yaml)).toThrow('settings.yaml')
})

test('YAML 문법 오류, 겹친 키, 파일이 없는 것도 거절한다', () => {
  expect(() => loadSettings(root)).toThrow(/settings\.yaml/)
  expect(() => loadSettings(root)).toThrow(Refused)
  expect(() => load('hub: [')).toThrow(/YAML/)
  expect(() => load('hub: { port: 1 }\nhub: { port: 2 }')).toThrow(/YAML/)
})

test('작업 공간은 운영 폴더와 겹칠 수 없다', () => {
  const at = (path: string) => () => load(`workspaceRoot: '${path}'`)
  expect(at(root)).toThrow(/workspaceRoot: /)
  expect(at(join(root, 'data', '작업'))).toThrow(/workspaceRoot: /)
  expect(at(join(root, 'data').toUpperCase())).toThrow(/workspaceRoot: /)
  // <workspaceRoot>/<workId>가 운영 폴더가 될 수 있다.
  expect(at(tmp)).toThrow(/workspaceRoot: /)
  // 링크로 돌아 들어오는 것도 막는다.
  symlinkSync(root, join(tmp, 'link'), 'junction')
  expect(at(join(tmp, 'link', '아직 없는 폴더'))).toThrow(/workspaceRoot: /)
  expect(at(`${root}-workspaces`)().workspaceRoot).toBe(`${root}-workspaces`)
})

test('작업 공간은 hubPaths에 없고, 나머지는 운영 폴더 아래다', () => {
  expect(hubPaths(root)).toEqual({
    db: join(root, 'data', 'hub.db'),
    artifacts: join(root, 'data', 'artifacts'),
    versions: join(root, 'data', 'versions'),
    works: join(root, 'works'),
    run: join(root, '.run'),
    dataDir: join(root, 'data'),
    jobs: join(root, 'data', 'runner', 'jobs'),
  })
})
