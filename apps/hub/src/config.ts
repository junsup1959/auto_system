// 운영 폴더(16.2)의 경로와 설정. 작업 공간은 운영 폴더 밖이라(8장) 설정에만 있다.
import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { absolutePath, DEFAULT_HUB_PORT, jobDir, parseYaml } from '@hub/protocol'
import { z } from 'zod'
import { contains } from './artifacts/store.ts'
import type { Limits } from './engine/engine.ts'
import { Refused } from './errors.ts'

export interface Settings {
  hub: { port: number }
  /** 브라우저가 Origin으로 보내는 모양 그대로다. */
  web: { origins: string[] }
  workspaceRoot: string
  limits: Limits & { maxOpenSessions: number; maxSubagentsPerWork: number }
  sessions: { model: string }
}

/** 적힌 그대로 Origin 헤더와 비교하므로 브라우저가 보내는 모양이어야 한다. */
const isWebOrigin = (text: string): boolean => /^https?:/.test(text) && URL.canParse(text) && new URL(text).origin === text

const settingsSchema: z.ZodType<Settings> = z.strictObject({
  hub: z.strictObject({ port: z.int().min(0).max(65535).default(DEFAULT_HUB_PORT) }).prefault({}),
  web: z.strictObject({
    origins: z
      .array(z.string().refine(isWebOrigin, '주소는 https://이름:포트 모양이어야 합니다. 소문자로 적고 끝의 /, 경로, 기본 포트(443, 80)는 뺍니다'))
      .min(1)
      .default(['http://localhost:47801']),
  }).prefault({}),
  workspaceRoot: absolutePath.default('C:/work/hub-workspaces'),
  limits: z.strictObject({
    maxOpenSessions: z.int().positive().default(6),
    maxActiveSessions: z.int().positive().default(2),
    maxSubagentsPerWork: z.int().positive().default(2),
    ackTimeoutSec: z.int().positive().default(120),
  }).prefault({}),
  sessions: z.strictObject({ model: z.string().trim().min(1).default('opus') }).prefault({}),
})

/** 링크를 푼 경로. 아직 없는 부분은 적은 그대로 붙인다. */
function realPath(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : join(realPath(parent), basename(path))
  }
}

/** <root>/config/settings.yaml을 읽는다. 파일이 없거나 모르는 키, 틀린 값이 있으면 이유를 모두 적어 던진다. */
export function loadSettings(root: string): Settings {
  const file = join(resolve(root), 'config', 'settings.yaml')
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    // 기본값으로 뜨면 운영 폴더를 잘못 적은 것을 알 수 없다.
    throw new Refused(`설정 파일을 읽을 수 없습니다. 운영 폴더가 맞는지 확인하고, 없으면 저장소의 config/settings.yaml을 복사하세요: ${file} (${(error as Error).message})`)
  }
  const refuse = (problems: string[]) => new Refused([`설정이 틀렸습니다: ${file}`, ...problems].join('\n  '))
  const parsed = parseYaml(text, settingsSchema)
  if (!parsed.ok) throw refuse(parsed.problems.map((p) => (p.path ? `${p.path}: ${p.message}` : p.message)))

  const operating = realPath(resolve(root))
  const workspaces = realPath(resolve(parsed.value.workspaceRoot))
  // 운영 폴더를 품은 폴더도 안 된다. 업무 id가 운영 폴더의 이름이면 업무를 지울 때 함께 지워진다.
  if (contains(operating, workspaces) || contains(workspaces, operating)) {
    throw refuse([`workspaceRoot: 운영 폴더와 겹치지 않는 폴더여야 합니다: ${parsed.value.workspaceRoot}`])
  }
  return parsed.value
}

export function hubPaths(root: string): {
  db: string
  artifacts: string
  versions: string
  works: string
  /** 업무마다 만드는 설정과 토큰 */
  run: string
  dataDir: string
  jobs: string
} {
  const base = resolve(root)
  const dataDir = join(base, 'data')
  return {
    db: join(dataDir, 'hub.db'),
    artifacts: join(dataDir, 'artifacts'),
    versions: join(dataDir, 'versions'),
    works: join(base, 'works'),
    run: join(base, '.run'),
    dataDir,
    // Runner가 쓰는 위치와 어긋나지 않게 protocol의 함수로 만든다.
    jobs: dirname(jobDir(dataDir, 'x')),
  }
}
