// 프로세스를 끝내고, Runner가 죽은 뒤 남은 후손을 찾는다.
import { execFile } from 'node:child_process'
import { win32 } from 'node:path'

export const KILL_RETRY_MS = 5000

/** 되풀이해 실패하는 동안 처음과 12번째마다 runner.log에 남긴다. */
export const shouldLog = (count: number) => count === 1 || count % 12 === 0

const system32 = (...path: string[]) => win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', ...path)

/** 그 pid의 프로세스가 지금 있는지. 권한이 없어 확인할 수 없으면 있는 것으로 본다. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/**
 * 후손까지 끝낸다. 실패하면 거부하며 오류의 code가 taskkill의 종료 코드다.
 * 128은 pid가 없을 때뿐 아니라, 본체는 끝냈지만 자식 하나가 그 사이 사라졌을 때도 나온다.
 */
export function killTree(pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(system32('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }, (error) =>
      error ? reject(error) : resolve(),
    )
  })
}

/** pid는 재사용되므로 시작 시각(ms)까지 같아야 같은 프로세스다. */
export interface RunningProcess {
  pid: number
  startedAt: number
}

/** 후손을 찾을 프로세스. 끝났어도 된다. from과 to 사이에 시작한 것만 그 프로세스다. */
export interface Root {
  pid: number
  from: number
  to: number
  /** 그 프로세스가 끝났을 때, 이 시각부터 생긴 직접 자식은 pid를 재사용한 다른 프로그램의 것이다. */
  childrenUntil?: number
}

export interface ProcessTable {
  /** 지금의 Windows 세션이 시작한 시각. 알 수 없으면 undefined */
  sessionStart: number | undefined
  processes: (RunningProcess & { parent: number })[]
}

/** root마다 남은 프로세스를 위에서부터 돌려준다. 조회하지 못하면 거부한다. */
export async function findDescendants(roots: Root[]): Promise<Map<Root, RunningProcess[]>> {
  return matchDescendants(await listProcesses(), roots)
}

export function matchDescendants({ sessionStart, processes }: ProcessTable, roots: Root[]): Map<Root, RunningProcess[]> {
  const find = (root: Root): RunningProcess[] => {
    // 로그아웃하거나 PC를 끄면 모두 끝난다. 그 전의 pid는 지금 아무 뜻이 없다.
    if (sessionStart !== undefined && root.to < sessionStart) return []
    const holder = processes.find(({ pid }) => pid === root.pid)
    const alive = holder !== undefined && holder.pid !== process.pid && holder.startedAt >= root.from && holder.startedAt <= root.to
    // 부모가 죽어도 자식의 부모 pid는 남는다. 그 pid를 다른 프로세스가 쓴 뒤에 생긴 자식은 우리 것이 아니다.
    const reused = alive
      ? Infinity
      : Math.min(root.childrenUntil ?? Infinity, holder?.startedAt ?? Infinity, ...roots.filter(({ pid, from }) => pid === root.pid && from > root.to).map(({ from }) => from))
    const found = alive ? [holder] : processes.filter((each) => isChild(each, root.pid, root.from) && each.startedAt < reused)
    // 도는 동안 늘어나는 배열이다. 부모보다 먼저 시작한 프로세스의 부모는 같은 pid를 쓰던 다른 프로세스다.
    for (const parent of found) {
      found.push(...processes.filter((each) => isChild(each, parent.pid, parent.startedAt) && !found.includes(each)))
    }
    return found.map(({ pid, startedAt }) => ({ pid, startedAt }))
  }
  return new Map(roots.map((root) => [root, find(root)]))
}

// 재사용된 pid가 이 Runner를 띄웠어도 자기 자신을 끝내면 안 된다.
const isChild = (each: ProcessTable['processes'][number], parent: number, since: number) =>
  each.pid !== process.pid && each.parent === parent && each.startedAt >= since

// 시각은 지역 설정에 따라 달라지지 않게 숫자로 낸다. 0과 4는 Windows 자신이다.
// winlogon.exe는 로그인 세션마다 하나씩 새로 뜬다. 빠른 시작으로 켜도 새로 뜨므로 켜진 시각보다 정확하다.
// 마지막 줄의 end는 목록이 잘리지 않았다는 표시다.
const LIST_PROCESSES = `
$ErrorActionPreference = 'Stop'
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate, SessionId, Name | ForEach-Object {
  if ($_.ProcessId -in 0, 4) { return }
  $started = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()
  [Console]::Out.WriteLine("$($_.ProcessId) $($_.ParentProcessId) $started")
  if ($_.Name -eq 'winlogon.exe' -and $_.SessionId -eq $session) { [Console]::Out.WriteLine("session $started") }
}
[Console]::Out.WriteLine('end')`

export function listProcesses(): Promise<ProcessTable> {
  // PowerShell 7에서 물려받은 모듈 경로가 있으면 Windows PowerShell이 맞지 않는 모듈을 읽을 수 있다.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath'))
  return new Promise((resolve, reject) => {
    const fail = (reason: string) => reject(new Error(`프로세스 목록을 조회할 수 없습니다: ${reason}`))
    execFile(
      system32('WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', LIST_PROCESSES],
      { env, windowsHide: true, timeout: 30_000 },
      (error, stdout) => {
        if (error) return fail(error.killed ? '30초 안에 끝나지 않음' : `종료 코드 ${error.code}`)
        const lines = stdout.trimEnd().split(/\r?\n/)
        if (lines.pop() !== 'end') return fail('목록이 잘림')
        const table: ProcessTable = { sessionStart: undefined, processes: [] }
        for (const line of lines) {
          const [, session] = /^session (\d+)$/.exec(line) ?? []
          const [, pid, parent, startedAt] = /^(\d+) (\d+) (\d+)$/.exec(line) ?? []
          if (session !== undefined) table.sessionStart = Number(session)
          else if (pid !== undefined) table.processes.push({ pid: Number(pid), parent: Number(parent), startedAt: Number(startedAt) })
          else return fail('읽을 수 없는 줄이 있음')
        }
        resolve(table)
      },
    )
  })
}
