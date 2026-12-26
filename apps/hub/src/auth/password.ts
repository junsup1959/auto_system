// Argon2id. 값은 OWASP의 최소(19 MiB, 2회, 병렬 1)보다 강하고 이 PC에서 한 번에 0.1초쯤 걸린다.
import { argon2, randomBytes, timingSafeEqual } from 'node:crypto'

/** KiB */
const MEMORY = 65536
const PASSES = 3
const PARALLELISM = 4
const HASH_BYTES = 32

interface Cost {
  memory: number
  passes: number
  parallelism: number
}

const FORMAT = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/

const b64 = (bytes: Buffer): string => bytes.toString('base64').replaceAll('=', '')

function encode(cost: Cost, salt: Buffer, hash: Buffer): string {
  return `$argon2id$v=19$m=${cost.memory},t=${cost.passes},p=${cost.parallelism}$${b64(salt)}$${b64(hash)}`
}

const COST: Cost = { memory: MEMORY, passes: PASSES, parallelism: PARALLELISM }

/** 없는 이름의 로그인이 같은 계산을 하도록 견줄 해시. 어떤 비밀번호와도 맞지 않는다. */
export const DUMMY_HASH = encode(COST, Buffer.alloc(16), Buffer.alloc(HASH_BYTES))

function derive(password: string, salt: Buffer, cost: Cost, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2('argon2id', { message: password, nonce: salt, tagLength: length, ...cost }, (error, key) => {
      if (error) reject(error)
      else resolve(key)
    })
  })
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  return encode(COST, salt, await derive(password, salt, COST, HASH_BYTES))
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const match = FORMAT.exec(hash)
  // 저장한 값이 깨진 것은 틀린 비밀번호가 아니라 고장이다.
  if (!match) throw new Error('저장한 비밀번호 해시를 읽을 수 없습니다')
  const [, memory, passes, parallelism, salt, expected] = match as unknown as string[]
  const want = Buffer.from(expected!, 'base64')
  const cost = { memory: Number(memory), passes: Number(passes), parallelism: Number(parallelism) }
  return timingSafeEqual(await derive(password, Buffer.from(salt!, 'base64'), cost, want.length), want)
}
