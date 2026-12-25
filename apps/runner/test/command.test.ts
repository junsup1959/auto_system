import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { buildLaunch, childEnv, type Launch, resolveProgram } from '../src/command.ts'

let root: string
/** 한글과 공백이 든 PATH 폴더 둘 */
let first: string
let second: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'hub 명령 '))
  first = join(root, '첫 폴더')
  second = join(root, '둘째 폴더')
  mkdirSync(first)
  mkdirSync(second)
  for (const file of ['tool.exe', 'tool.cmd', 'exact.txt']) writeFileSync(join(first, file), '')
  for (const file of ['tool.com', 'later.exe', 'exact']) writeFileSync(join(second, file), '')
  mkdirSync(join(first, 'folder.exe'))
  writeFileSync(join(first, 'print.mjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
  writeFileSync(join(first, 'echo.cmd'), `@"${process.execPath}" "%~dp0print.mjs" %*\r\n`)
})

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true })
})

const env = (path: string, pathext = '.COM;.EXE;.BAT;.CMD') => ({ Path: path, PATHEXT: pathext, SystemRoot: process.env.SystemRoot! })
const found = (name: string, e: Record<string, string>) => resolveProgram(name, e)?.toLowerCase()
const at = (...parts: string[]) => join(...parts).toLowerCase()

describe('resolveProgram', () => {
  test('확장자가 없으면 PATH 폴더 순서, 그 안에서 PATHEXT 순서로 찾는다', () => {
    const path = `${first};${second}`
    expect(found('tool', env(path))).toBe(at(first, 'tool.exe'))
    expect(found('tool', env(path, '.CMD;.EXE'))).toBe(at(first, 'tool.cmd'))
    expect(found('later', env(path))).toBe(at(second, 'later.exe'))
  })

  test('확장자가 있으면 그 이름만 찾고, 없으면 확장자 없는 파일은 고르지 않는다', () => {
    const path = `${first};${second}`
    expect(found('exact.txt', env(path))).toBe(at(first, 'exact.txt'))
    expect(found('tool.com', env(path))).toBe(at(second, 'tool.com'))
    expect(found('exact', env(path))).toBeUndefined()
  })

  test('PATH와 PATHEXT는 이름의 대소문자를 가리지 않고, 따옴표로 감싼 항목을 벗긴다', () => {
    expect(found('tool', { PATH: `"${first}"`, pathext: '.EXE' })).toBe(at(first, 'tool.exe'))
  })

  test('PATHEXT가 없으면 기본 확장자로 찾는다', () => {
    expect(found('tool', { Path: first })).toBe(at(first, 'tool.exe'))
  })

  test('PATH의 빈 항목과 상대 경로, 현재 폴더는 보지 않는다', () => {
    const before = process.cwd()
    process.chdir(first)
    try {
      expect(resolveProgram('tool', env(`;.;..;""`))).toBeUndefined()
      expect(resolveProgram('tool', env(''))).toBeUndefined()
      expect(resolveProgram('.\\tool.exe', env(first))).toBeUndefined()
      expect(resolveProgram('./tool.exe', env(first))).toBeUndefined()
      expect(resolveProgram(`${first.slice(0, 2)}tool.exe`, env(first))).toBeUndefined()
    } finally {
      process.chdir(before)
    }
  })

  test('경로가 든 이름은 절대 경로일 때 받는다', () => {
    expect(found(join(first, 'tool.exe'), env(''))).toBe(at(first, 'tool.exe'))
    expect(found(join(first, 'tool').replaceAll('\\', '/'), env(''))).toBe(at(first, 'tool.exe'))
    expect(resolveProgram(join(first, 'none.exe'), env(first))).toBeUndefined()
  })

  // echo.cmd::$DATA는 같은 파일이 열리지만 .cmd로 끝나지 않아 배치 검사를 비껴간다.
  test('드라이브 문자 뒤에 :이 있는 이름은 받지 않는다', () => {
    const name = `${join(first, 'echo.cmd')}::$DATA`
    expect(resolveProgram(name, env(first))).toBeUndefined()
    expect(buildLaunch([name, 'a'], env(first))).toHaveProperty('problem')
  })

  test('폴더와 폴더를 가리키는 링크는 프로그램이 아니다', () => {
    symlinkSync(second, join(first, 'linked.exe'), 'junction')
    expect(resolveProgram('folder', env(first))).toBeUndefined()
    expect(resolveProgram('folder.exe', env(first))).toBeUndefined()
    expect(resolveProgram('linked.exe', env(first))).toBeUndefined()
  })

  // Microsoft Store 연결용 python.exe처럼 stat이 실패하는 항목
  test('stat할 수 없는 링크도 있는 것으로 본다', () => {
    symlinkSync(join(root, '없는 곳'), join(first, 'alias.exe'), 'junction')
    expect(found('alias', env(first))).toBe(at(first, 'alias.exe'))
  })
})

describe('buildLaunch', () => {
  const launch = (command: string[], e: Record<string, string>) => {
    const made = buildLaunch(command, e)
    if ('problem' in made) throw new Error(made.problem)
    return made
  }
  const run = ({ file, args, verbatim }: Launch, childs = childEnv(process.env, {})) =>
    spawnSync(file, args, { cwd: root, env: childs, windowsVerbatimArguments: verbatim, encoding: 'utf8', timeout: 10_000 })

  test('.cmd는 인자를 그대로 전달하고 명령을 덧붙여 실행하지 않는다', () => {
    const args = ['a b', 'x&echo HACK', 'p|q', '<r>', '^c^', '(d)', '!PATH!', '한글 é', 'end\\', '', '--k=v;w,x', '*', '!CMDCMDLINE:~-1!&echo x>PWNED.txt&']
    const made = launch(['echo', ...args], childEnv(process.env, { PATH: first }))
    expect(made.file.toLowerCase()).toBe(`${process.env.SystemRoot}\\System32\\cmd.exe`.toLowerCase())
    expect(made.file).not.toContain('/')
    expect(made.verbatim).toBe(true)
    // 레지스트리에서 지연 확장을 켠 PC에서도 !..!가 값으로 바뀌지 않게 끈다.
    expect(made.args.slice(0, 4)).toEqual(['/d', '/v:off', '/s', '/c'])

    const result = run(made)
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(args)
    expect(existsSync(join(root, 'PWNED.txt'))).toBe(false)
  })

  // run은 root를 작업 폴더로 쓴다.
  test('배치 파일이 이름만으로 부르는 프로그램은 작업 폴더에서 찾지 않는다', () => {
    writeFileSync(join(root, 'helper.cmd'), '@echo cwd\r\n')
    writeFileSync(join(first, 'helper.cmd'), '@echo path\r\n')
    writeFileSync(join(first, 'caller.cmd'), '@call helper\r\n')
    const childs = childEnv(process.env, { PATH: first })
    const result = run(launch(['caller'], childs), childs)
    expect([result.stderr, result.status, result.stdout.trim()]).toEqual(['', 0, 'path'])
  })

  test('.bat도 cmd.exe로 실행한다', () => {
    writeFileSync(join(first, 'again.bat'), `@"${process.execPath}" "%~dp0print.mjs" %*\r\n`)
    const result = run(launch([join(first, 'again.bat'), 'a b'], env('')))
    expect(JSON.parse(result.stdout)).toEqual(['a b'])
  })

  test.each(['"', '%', '\r', '\n', '\0'])('.cmd의 인자에 %j가 있으면 실행하지 않는다', (bad) => {
    expect(buildLaunch(['echo', 'ok', `a${bad}b`], env(first))).toEqual({ problem: expect.stringContaining('echo.cmd') })
  })

  test('.cmd의 경로에 %가 있으면 실행하지 않는다', () => {
    const folder = join(root, '100%')
    mkdirSync(folder)
    writeFileSync(join(folder, 'bad.cmd'), '')
    expect(buildLaunch(['bad'], env(folder))).toEqual({ problem: expect.stringContaining('bad.cmd') })
  })

  test('.exe에는 따옴표와 %가 든 인자도 그대로 간다', () => {
    const args = ['say "hi"', '%PATHEXT%', 'a\nb', 'end\\']
    const made = launch([process.execPath, join(first, 'print.mjs'), ...args], env(''))
    expect(made).toEqual({ file: process.execPath, args: [join(first, 'print.mjs'), ...args], verbatim: false })
    expect(JSON.parse(run(made).stdout)).toEqual(args)
  })

  test('찾을 수 없는 프로그램과 빈 명령은 이유를 돌려준다', () => {
    expect(buildLaunch(['no-such-program', 'a'], env(first))).toEqual({ problem: expect.stringMatching(/찾을 수 없습니다.*no-such-program/) })
    expect(buildLaunch([], env(first))).toHaveProperty('problem')
  })
})

describe('childEnv', () => {
  test('정해진 이름만 넘긴다', () => {
    const base = { Path: 'p', 'ProgramFiles(x86)': 'f', systemroot: 's', ANTHROPIC_API_KEY: 'k', GH_TOKEN: 't', TEMP: undefined }
    expect(childEnv(base, {})).toEqual({ Path: 'p', 'ProgramFiles(x86)': 'f', systemroot: 's', NoDefaultCurrentDirectoryInExePath: '1' })
  })

  test('작업 폴더 검색은 언제나 끄고, extra는 값을 바꿀 수 있다', () => {
    expect(childEnv({ nodefaultcurrentdirectoryinexepath: '0' }, {})).toEqual({ NoDefaultCurrentDirectoryInExePath: '1' })
    expect(childEnv({}, { NODEFAULTCURRENTDIRECTORYINEXEPATH: 'x' })).toEqual({ NODEFAULTCURRENTDIRECTORYINEXEPATH: 'x' })
  })

  test('extra가 이기고 대소문자만 다른 이름은 남지 않는다', () => {
    expect(childEnv({ Path: 'base', TEMP: 't' }, { PATH: 'extra', HUB_IN: 'in' })).toEqual({ PATH: 'extra', TEMP: 't', HUB_IN: 'in', NoDefaultCurrentDirectoryInExePath: '1' })
  })
})
