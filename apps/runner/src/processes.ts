// 프로세스를 끝낸다.
import { execFile } from 'node:child_process'
import { win32 } from 'node:path'

/** taskkill이 그 pid의 프로세스를 찾지 못했을 때의 종료 코드 */
export const NOT_FOUND = 128

/** 후손까지 끝낸다. 실패하면 거부하며 오류의 code가 taskkill의 종료 코드다. */
export function killTree(pid: number): Promise<void> {
  const taskkill = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
  return new Promise((resolve, reject) => {
    execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }, (error) =>
      error ? reject(error) : resolve(),
    )
  })
}
