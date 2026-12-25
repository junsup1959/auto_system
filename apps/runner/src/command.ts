// 스크립트를 띄울 프로그램, 명령줄, 환경 변수를 만든다.
import { lstatSync, statSync } from 'node:fs'
import { win32 } from 'node:path'

export interface Launch {
  file: string
  args: string[]
  /** spawn의 windowsVerbatimArguments로 넘긴다 */
  verbatim: boolean
}

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD'

// Runner의 토큰이나 API 키가 스크립트로 새지 않게, 이 이름만 넘긴다.
const PASSED = new Set(
  [
    'PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'USERNAME',
    'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
    'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  ].map((name) => name.toLowerCase()),
)

export function childEnv(base: NodeJS.ProcessEnv, extra: Record<string, string>): Record<string, string> {
  // Windows는 환경 변수 이름의 대소문자를 가리지 않으므로 소문자 이름마다 하나만 남긴다.
  const merged = new Map<string, [string, string]>()
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && PASSED.has(name.toLowerCase())) merged.set(name.toLowerCase(), [name, value])
  }
  // 없으면 cmd.exe가 이름만 적은 프로그램을 PATH보다 작업 폴더에서 먼저 찾는다.
  merged.set('nodefaultcurrentdirectoryinexepath', ['NoDefaultCurrentDirectoryInExePath', '1'])
  for (const [name, value] of Object.entries(extra)) merged.set(name.toLowerCase(), [name, value])
  return Object.fromEntries(merged.values())
}

function lookup(env: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase()
  return Object.entries(env).find(([key]) => key.toLowerCase() === wanted)?.[1]
}

/** 현재 폴더나 현재 드라이브에 따라 달라지지 않는 경로 */
const isFull = (path: string) => /^([a-z]:[\\/]|\\\\)/i.test(path)

function isProgram(path: string): boolean {
  try {
    const entry = lstatSync(path)
    if (!entry.isSymbolicLink()) return !entry.isDirectory()
  } catch {
    return false
  }
  try {
    return !statSync(path).isDirectory()
  } catch {
    // Microsoft Store 연결용 python.exe는 있어도 stat이 실패한다.
    return true
  }
}

/** 프로그램의 절대 경로. 작업 폴더의 가짜 프로그램이 실행되지 않게 PATH의 절대 경로에서만 찾는다. */
export function resolveProgram(name: string, env: Record<string, string>): string | undefined {
  if (name === '') return undefined
  const extensions = win32.extname(name)
    ? ['']
    : (lookup(env, 'PATHEXT') || DEFAULT_PATHEXT).split(';').filter(Boolean).map((extension) => extension.toLowerCase())
  let candidates: string[]
  if (/[\\/:]/.test(name)) {
    // 드라이브 문자 뒤의 :은 같은 파일의 스트림(echo.cmd::$DATA)을 가리켜 .cmd 검사를 비껴간다.
    candidates = isFull(name) && !name.includes(':', 2) ? [win32.normalize(name)] : []
  } else {
    candidates = (lookup(env, 'PATH') ?? '')
      .split(';')
      .map((folder) => folder.replace(/^"(.*)"$/, '$1'))
      .filter(isFull)
      .map((folder) => win32.join(folder, name))
  }
  for (const candidate of candidates) {
    for (const extension of extensions) {
      if (isProgram(candidate + extension)) return candidate + extension
    }
  }
  return undefined
}

// 큰따옴표 앞의 \는 따옴표를 글자로 만들므로, 끝의 \는 두 배로 적는다.
const quote = (arg: string) => `"${arg.replace(/(\\+)$/, '$1$1')}"`

export function buildLaunch(command: string[], env: Record<string, string>): Launch | { problem: string } {
  const [name = '', ...rest] = command
  const file = resolveProgram(name, env)
  if (file === undefined) return { problem: `프로그램을 PATH에서 찾을 수 없습니다: ${name || '(빈 명령)'}` }
  if (!/\.(cmd|bat)$/i.test(file)) return { file, args: rest, verbatim: false }

  // cmd.exe에서는 따옴표로 감싸도 "는 뒤의 명령을 실행시키고 %는 변수 값으로 바뀐다.
  if ([file, ...rest].some((part) => /["%\r\n\0]/.test(part))) {
    return { problem: `.cmd, .bat의 경로와 인자에는 큰따옴표, %, 줄바꿈, NUL을 쓸 수 없습니다: ${file}` }
  }
  const systemRoot = lookup(env, 'SystemRoot')
  if (!systemRoot) return { problem: `SystemRoot 환경 변수가 없어 cmd.exe를 찾을 수 없습니다: ${file}` }
  return {
    // cmd.exe는 /로 적은 자기 경로를 구문 오류로 본다. win32.join은 \로 적는다.
    file: win32.join(systemRoot, 'System32', 'cmd.exe'),
    args: ['/d', '/v:off', '/s', '/c', `"${[file, ...rest].map(quote).join(' ')}"`],
    verbatim: true,
  }
}
