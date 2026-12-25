import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isInsidePath } from '@hub/protocol'

const SHA256 = /^[0-9a-f]{64}$/

function hashFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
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
      const data = readFileSync(temp)
      const sha256 = createHash('sha256').update(data).digest('hex')
      const path = join(this.dir, sha256)
      if (!this.verify(sha256)) renameSync(temp, path)
      return { sha256, size: data.length, path }
    } finally {
      rmSync(temp, { force: true })
    }
  }

  /** 사본이 있고 내용이 이름과 같은가 */
  verify(sha256: string): boolean {
    if (!SHA256.test(sha256)) return false
    try {
      return hashFile(join(this.dir, sha256)) === sha256
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  remove(sha256: string): void {
    if (!SHA256.test(sha256)) throw new Error(`sha256이 아닙니다: ${sha256}`)
    rmSync(join(this.dir, sha256), { force: true })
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
    const real = relative(realpathSync.native(root), realpathSync.native(found))
    if (real === '..' || real.startsWith(`..${sep}`) || isAbsolute(real)) throw outside()
  }
  return full
}
