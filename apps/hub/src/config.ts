// 운영 폴더(16.2)의 경로. 작업 공간은 운영 폴더 밖에 둬야 해서(8장) 옆 폴더다.
import { dirname, join, resolve } from 'node:path'
import { jobDir } from '@hub/protocol'

export function hubPaths(root: string): {
  db: string
  artifacts: string
  versions: string
  works: string
  workspaces: string
  dataDir: string
  jobs: string
} {
  const base = resolve(root)
  const dataDir = join(base, 'data')
  return {
    db: join(dataDir, 'hub.db'),
    artifacts: join(dataDir, 'artifacts'),
    versions: join(dataDir, 'versions'),
    works: join(base, 'works'),
    workspaces: `${base}-workspaces`,
    dataDir,
    // Runner가 쓰는 위치와 어긋나지 않게 protocol의 함수로 만든다.
    jobs: dirname(jobDir(dataDir, 'x')),
  }
}
