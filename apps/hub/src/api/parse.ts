// 요청의 값을 규격대로 읽는다.
import type { Problem } from '@hub/protocol'
import { z } from 'zod'
import { Refused } from '../errors.ts'
import { InvalidDefinition } from '../works/works.ts'

const MAX_PROBLEMS = 20

/** 요청의 형식이 틀렸다. */
export class BadRequest extends Error {
  readonly problems: Problem[]

  constructor(problems: Problem[]) {
    super('요청 형식이 맞지 않습니다')
    this.problems = problems
  }
}

/** 저장해 둔 정의를 쓸 수 없다. 요청이 틀린 것이 아니라 지금 상태에서 할 수 없는 것이다. */
export class StoredDefinition extends Refused {
  readonly problems: Problem[]

  constructor(cause: InvalidDefinition) {
    super(cause.message, { cause })
    this.problems = cause.problems
  }
}

export function onStored<T>(work: () => T): T {
  try {
    return work()
  } catch (error) {
    if (error instanceof InvalidDefinition) throw new StoredDefinition(error)
    throw error
  }
}

/** 본문과 질의. 받은 값과 모르는 키의 이름은 답에 옮기지 않는다. 비밀번호를 잘못 넣은 것일 수 있다. */
export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body, { error: z.locales.ko().localeError })
  if (parsed.success) return parsed.data
  throw new BadRequest(parsed.error.issues.slice(0, MAX_PROBLEMS).map((issue) => ({
    path: issue.path.join('.'),
    message: issue.code === 'unrecognized_keys' ? '모르는 키가 있습니다' : issue.message,
  })))
}
