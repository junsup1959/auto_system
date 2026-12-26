// Windows에서는 백신이나 색인 프로그램이 파일이나 폴더 안의 파일을 잠깐 열고 있으면 이름을 바꾸거나 지울 수 없다.
import { renameSync, rmSync } from 'node:fs'

/** 다시 해 보는 횟수와 간격(ms). 모두 0.5초다. */
export const LOCK_RETRIES = 10
export const LOCK_RETRY_MS = 50

const isLocked = (error: unknown): boolean => ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')

export const isLockedRename = (error: unknown): boolean => isLocked(error) && (error as NodeJS.ErrnoException).syscall === 'rename'

/**
 * 잠겨 있으면 잠깐 기다렸다 다시 한다. 그래도 안 되면 처음처럼 던진다.
 * 기다리는 동안 Hub 전체가 멈춘다. 동기로 끝나야 하는 곳(writeTx 안 등)에서만 쓴다.
 * writeTx 밖이면 check로 lease를 넘긴다. 다시 하기 전마다 부른다.
 */
function waiting(act: () => void, check?: () => void): void {
  for (let left = LOCK_RETRIES; ; left--) {
    try {
      return act()
    } catch (error) {
      if (left === 0 || !isLocked(error)) throw error
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS)
    check?.()
  }
}

export const renameWaiting = (from: string, to: string, check?: () => void): void => waiting(() => renameSync(from, to), check)

/** 폴더면 안의 것까지 지운다. 없으면 아무것도 하지 않는다. */
export const removeWaiting = (path: string, check?: () => void): void => waiting(() => rmSync(path, { recursive: true, force: true }), check)
