// 프로세스를 끝낸다.
import { execFile } from 'node:child_process'
import { win32 } from 'node:path'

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
  const taskkill = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
  return new Promise((resolve, reject) => {
    execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }, (error) =>
      error ? reject(error) : resolve(),
    )
  })
}
