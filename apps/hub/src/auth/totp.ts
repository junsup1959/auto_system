// RFC 6238 TOTP: 30초, 6자리, SHA-1. 인증 앱이 공통으로 받는 값이다.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const STEP_MS = 30_000
const DIGITS = 6
/** 휴대폰 시계의 차이와 입력하는 시간. 앞뒤 1칸까지 받는다. */
const WINDOW = 1
const ISSUER = '나의 업무 자동화 구축'
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export const stepAt = (ms: number): number => Math.floor(ms / STEP_MS)

export function totpCode(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const mac = createHmac('sha1', secret).update(counter).digest()
  const offset = mac[mac.length - 1]! & 0x0f
  const value = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS
  return String(value).padStart(DIGITS, '0')
}

/** 맞는 코드의 시간 칸. lastStep과 그 앞 칸은 이미 쓴 것으로 본다. */
export function matchTotp(secret: Buffer, code: string, nowMs: number, lastStep: number): number | undefined {
  if (!/^\d{6}$/.test(code)) return undefined
  const current = stepAt(nowMs)
  for (let step = current - WINDOW; step <= current + WINDOW; step++) {
    if (step > lastStep && timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(code))) return step
  }
  return undefined
}

function base32Encode(bytes: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xfff
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += BASE32[(value >>> bits) & 31]
    }
  }
  return bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out
}

export function base32Decode(text: string): Buffer {
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const char of text) {
    const digit = BASE32.indexOf(char)
    if (digit < 0) throw new Error('base32가 아닌 글자가 있습니다')
    value = ((value << 5) | digit) & 0xfff
    bits += 5
    if (bits >= 8) {
      bits -= 8
      out.push((value >>> bits) & 0xff)
    }
  }
  return Buffer.from(out)
}

/** 새 비밀값. 아무것도 저장하지 않는다. */
export function newEnrolment(name: string): { otpauthUrl: string; secret: string } {
  const secret = base32Encode(randomBytes(20))
  const issuer = encodeURIComponent(ISSUER)
  const otpauthUrl = `otpauth://totp/${issuer}:${encodeURIComponent(name)}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_MS / 1000}`
  return { otpauthUrl, secret }
}
