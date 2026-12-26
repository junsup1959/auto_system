// 실제 프로세스를 띄우는 시험이 함께 쓰는 것
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'

// Hub는 Runner 패키지에 의존하지 않으므로 경로로 띄운다.
export const RUNNER = join(import.meta.dirname, '../../runner/src/main.ts')
export const MAIN = join(import.meta.dirname, '../src/main.ts')

export type Seen<T> = Exclude<T, false | null | undefined>

/** 참인 값을 돌려줄 때까지 되풀이해 본다. */
export async function until<T>(what: string, look: () => T | Promise<T>, ms = 20_000): Promise<Seen<T>> {
  const end = Date.now() + ms
  for (;;) {
    const seen = await look()
    if (seen) return seen as Seen<T>
    if (Date.now() > end) throw new Error(`제한 시간 안에 이루어지지 않았다: ${what}`)
    await setTimeout(20)
  }
}

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * 한 번 비운 뒤 Hub가 다시 열 포트. 다른 시험이 포트 0으로 받는 범위(49152부터) 밖에서 고르므로 그사이 빼앗기지 않는다.
 */
export async function quietPort(): Promise<number> {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 20_000)
    const server = createServer()
    const free = await new Promise<boolean>((resolve) => server.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => resolve(true)))
    if (!free) continue
    await new Promise((resolve) => server.close(resolve))
    return port
  }
}

/** 띄운 프로세스 하나 */
export class Proc {
  readonly child: ChildProcess
  stdout = ''
  stderr = ''
  ended = false

  constructor(args: string[]) {
    this.child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true })
    this.child.stdout!.setEncoding('utf8').on('data', (text) => (this.stdout += text))
    this.child.stderr!.setEncoding('utf8').on('data', (text) => (this.stderr += text))
    this.child.on('close', () => (this.ended = true))
  }

  async wait<T>(what: string, look: () => T, ms?: number): Promise<Seen<T>> {
    return until(what, () => {
      if (this.ended) throw new Error(`프로세스가 끝났다 (${what}): ${this.stderr}`)
      return look()
    }, ms)
  }

  /** 스스로 끝난 뒤의 종료 코드 */
  async exit(ms?: number): Promise<number | null> {
    await until('프로세스 종료', () => this.ended, ms)
    return this.child.exitCode
  }

  /** 강제 종료(TerminateProcess). 정리할 틈이 없다. */
  async crash(): Promise<void> {
    if (!this.ended) this.child.kill('SIGKILL')
    await until('프로세스 종료', () => this.ended)
  }
}

/** 시작할 때마다 pid를 한 줄 남기고, 시험이 열어 줄 때까지 끝나지 않는 스크립트 */
export class Gate {
  readonly path: string

  constructor(path: string) {
    this.path = path
  }

  script(): string {
    return `import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
const gate = ${JSON.stringify(this.path)}
appendFileSync(gate + '.시작', process.pid + '\\n')
while (!existsSync(gate + '.열림')) await setTimeout(20)
writeFileSync(join(process.env.HUB_OUT, 'total.txt'), '42')
console.log('다 모았습니다')
`
  }

  /** 시작한 순서대로의 pid */
  starts(): number[] {
    if (!existsSync(`${this.path}.시작`)) return []
    return readFileSync(`${this.path}.시작`, 'utf8').split('\n').slice(0, -1).map(Number)
  }

  started = (times = 1) => until(`스크립트 시작 ${times}번`, () => this.starts().length >= times && this.starts().at(-1)!)
  open = () => writeFileSync(`${this.path}.열림`, '')
}
