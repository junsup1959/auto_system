// Windows에서는 백신이나 색인 프로그램이 파일이나 폴더 안의 파일을 잠깐 열고 있으면 이름을 바꿀 수 없다.
import { renameSync } from 'node:fs'

/** 다시 해 보는 횟수와 간격(ms). 모두 0.5초다. */
export const RENAME_RETRIES = 10
export const RENAME_RETRY_MS = 50

export function isLockedRename(error: unknown): boolean {
  const { code, syscall } = error as NodeJS.ErrnoException
  return syscall === 'rename' && ['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')
}

/**
 * 잠겨 있으면 잠깐 기다렸다 다시 바꾼다. 그래도 안 되면 처음처럼 던진다.
 * 기다리는 동안 Hub 전체가 멈춘다. 동기로 끝나야 하는 곳(writeTx 안 등)에서만 쓴다.
 * writeTx 밖이면 check로 lease를 넘긴다. 다시 바꾸기 전마다 부른다.
 */
export function renameWaiting(from: string, to: string, check?: () => void): void {
  for (let left = RENAME_RETRIES; ; left--) {
    try {
      return renameSync(from, to)
    } catch (error) {
      if (left === 0 || !isLockedRename(error)) throw error
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_MS)
    check?.()
  }
}
