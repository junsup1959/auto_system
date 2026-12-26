// 개발할 때 Runner와 Hub를 함께 띄운다: node scripts/dev.mjs <시험용 운영 폴더>
// 실제 운영에는 쓰지 않는다. 운영에서는 Supervisor가 Runner를 Hub와 따로 띄운다(Hub가 꺼져도 작업이 이어지도록).
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = dirname(dirname(fileURLToPath(import.meta.url)))
const arg = process.argv[2]
if (!arg || !isAbsolute(arg)) {
  console.error('사용법: node scripts/dev.mjs <시험용 운영 폴더의 절대 경로>')
  process.exit(1)
}
const root = resolve(arg)

const settings = join(root, 'config', 'settings.yaml')
if (!existsSync(settings)) {
  mkdirSync(dirname(settings), { recursive: true })
  // 실제 업무 폴더를 함께 쓰지 않게 작업 폴더만 바꾼다.
  const text = readFileSync(join(repo, 'config', 'settings.yaml'), 'utf8')
  const workspace = `${root.replaceAll('\\', '/')}-workspaces`
  writeFileSync(settings, text.replace(/^workspaceRoot:.*$/m, `workspaceRoot: ${JSON.stringify(workspace)}`))
}

const children = []
let stopping = false
function stop(code) {
  if (stopping) return
  stopping = true
  process.exitCode = code
  for (const child of children) child.kill()
}
function start(name, script, dir) {
  const child = spawn(process.execPath, [join(repo, script), dir], { cwd: repo, stdio: ['ignore', 'pipe', 'inherit'] })
  children.push(child)
  child.stdout.pipe(process.stdout, { end: false })
  child.on('error', (error) => { console.error(`${name}: ${error.message}`); stop(1) })
  child.on('exit', (code) => {
    if (!stopping) console.error(`${name}가 끝났습니다(${code}). 나머지도 끕니다.`)
    stop(code ?? 1)
  })
  return child
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop(0))
const runner = start('Runner', 'apps/runner/src/main.ts', join(root, 'data'))
runner.stdout.once('data', () => { if (!stopping) start('Hub', 'apps/hub/src/main.ts', root) })
