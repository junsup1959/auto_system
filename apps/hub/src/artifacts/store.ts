import { createHash, randomUUID } from 'node:crypto'
import { closeSync, copyFileSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isInsidePath } from '@hub/protocol'
import { Refused } from '../errors.ts'

const SHA256 = /^[0-9a-f]{64}$/

/** 조각으로 읽는다. 통째로 읽으면 2 GiB가 넘는 파일에서 오류가 난다. */
function hashFile(path: string): { sha256: string; size: number } {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  const file = openSync(path, 'r')
  try {
    let size = 0
    for (;;) {
      const read = readSync(file, buffer, 0, buffer.length, null)
      if (read === 0) return { sha256: hash.digest('hex'), size }
      hash.update(buffer.subarray(0, read))
      size += read
    }
  } finally {
    closeSync(file)
  }
}

/** 산출물 사본. 파일 이름이 내용의 sha256이라 같은 내용은 한 번만 보관한다. */
export class ArtifactStore {
  private readonly dir: string

  constructor(dir: string) {
    this.dir = resolve(dir)
  }

  put(src: string): { sha256: string; size: number; path: string } {
    mkdirSync(this.dir, { recursive: true })
    const temp = join(this.dir, `.tmp-${randomUUID()}`)
    try {
      // 원본은 복사하는 동안에도 바뀔 수 있으므로 사본의 해시를 쓴다.
      copyFileSync(src, temp)
      const { sha256, size } = hashFile(temp)
      const path = join(this.dir, sha256)
      if (!this.verify(sha256)) renameSync(temp, path)
      return { sha256, size, path }
    } finally {
      rmSync(temp, { force: true })
    }
  }

  /** 사본이 있고 내용이 이름과 같은가 */
  verify(sha256: string): boolean {
    if (!SHA256.test(sha256)) return false
    try {
      return hashFile(join(this.dir, sha256)).sha256 === sha256
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  remove(sha256: string): void {
    if (!SHA256.test(sha256)) throw new Error(`sha256이 아닙니다: ${sha256}`)
    rmSync(this.pathOf(sha256), { force: true })
  }

  pathOf(sha256: string): string {
    return join(this.dir, sha256)
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  }
}

/** 둘 다 실제 경로여야 한다. path.relative는 Windows에서 대소문자를 구분하지 않는다. */
export function contains(folder: string, path: string): boolean {
  const rel = relative(folder, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

export function assertNotLink(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Refused(`링크인 폴더에는 저장할 수 없습니다: ${path}`)
  }
}

/** base 안의 절대 경로를 돌려준다. base 밖이거나 링크로 빠져나가면 오류다. */
export function resolveInside(base: string, rel: string): string {
  const root = resolve(base)
  const outside = () => new Error(`폴더 밖의 경로는 쓸 수 없습니다: ${rel}`)
  if (!isInsidePath(rel)) throw outside()
  const full = resolve(root, rel)

  // 있는 데까지의 실제 위치를 확인한다. 끊어진 링크는 realpath가 오류를 낸다.
  let found = full
  while (found !== root && !exists(found)) found = dirname(found)
  if (found !== root) {
    if (!contains(realpathSync.native(root), realpathSync.native(found))) throw outside()
  }
  return full
}
