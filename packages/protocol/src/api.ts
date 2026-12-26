// Hub의 HTTP API가 받고 주는 모양. 화면(1-5)도 함께 쓰므로 zod와 타입만 가져온다.
import { z } from 'zod'

export const MAX_NAME = 100
export const MAX_PASSWORD = 1024
/** 업무와 프로젝트 id의 길이. 업무 id는 폴더 이름이고 주소의 한 조각이다. */
export const MAX_ID = 100
/** 실행에 함께 보내는 지시 */
export const MAX_REQUEST = 10_000
export const MAX_IDEMPOTENCY_KEY = 100

/** 이모지도 한 글자로 센다. Auth가 세는 방법과 같다. */
const chars = (max: number) => z.string().min(1).refine((s) => [...s].length <= max, `${max}자까지 쓸 수 있습니다`)
const version = z.int().positive()
const workFiles = z.record(z.string(), z.string())

// 요청 본문. 모르는 키는 거절한다.

/** 본문이 없는 요청. 빈 객체까지만 받는다. */
export const emptyBodySchema = z.strictObject({}).optional()
export const loginBodySchema = z.strictObject({
  name: chars(MAX_NAME),
  password: chars(MAX_PASSWORD),
  code: z.string().regex(/^[0-9]{6}$/, '숫자 6자리여야 합니다'),
})
export const projectBodySchema = z.strictObject({
  id: chars(MAX_ID).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, '영문, 숫자, _, -만 쓸 수 있습니다'),
  name: chars(MAX_NAME),
})
export const createWorkBodySchema = z.strictObject({ yaml: z.string(), files: workFiles.default({}) })
export const updateWorkBodySchema = z.strictObject({ baseVersion: version, yaml: z.string(), files: workFiles.default({}) })
export const validateBodySchema = createWorkBodySchema
export const priorityBodySchema = z.strictObject({ priority: z.int() })
/** id의 규칙은 업무 정의의 것이다. 틀리면 저장할 때 알린다. */
export const duplicateBodySchema = z.strictObject({ id: z.string().min(1), name: chars(MAX_NAME) })
export const revertBodySchema = z.strictObject({ baseVersion: version })
export const startRunBodySchema = z.strictObject({ request: chars(MAX_REQUEST).optional() })
/** 업무에 보내는 지시. 진행 중인 실행의 메모나 새 실행의 request가 된다. */
export const messageBodySchema = z.strictObject({ text: chars(MAX_REQUEST) })
/** 판정한 사람(by)과 경로(via)는 Hub가 정한다. */
export const decisionBodySchema = z.strictObject({
  verdict: z.enum(['approve', 'changes', 'reject']),
  reason: z.string().optional(),
  artifactHash: z.string().min(1),
})
/** 질문(decision)의 답 */
export const answerBodySchema = z.strictObject({ answer: z.string().min(1) })
/** 도구 승인(tool)의 판정. 이 요청 하나에만 적용한다. */
export const toolDecisionBodySchema = z.strictObject({ behavior: z.enum(['allow', 'deny']) })
export const resolveBodySchema = z.strictObject({ outcome: z.enum(['succeeded', 'failed']) })

// 응답. 상태 이름은 새 버전이 더 쓸 수 있어(16.4) 글자로 받는다.

const problemSchema = z.object({ path: z.string(), message: z.string() })
export const errorSchema = z.object({ error: z.string(), problems: z.array(problemSchema).optional() })
export const meSchema = z.object({ name: z.string(), expiresAt: z.number() })
export const projectSchema = z.object({ id: z.string(), name: z.string() })
export const projectsSchema = z.object({ projects: z.array(projectSchema) })
export const workSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  type: z.string(),
  lifetime: z.string(),
  name: z.string(),
  status: z.string(),
  priority: z.number(),
  version,
  restartRequired: z.boolean(),
  automationLevel: z.string(),
  dataPolicy: z.string(),
  trashedAt: z.number().nullable(),
  /** 지금 세션의 상태(offline, checking, no_channel, connected). 세션을 쓰지 않거나 켜지 않은 업무는 null이다. */
  session: z.object({ state: z.string() }).nullable(),
})
export const worksSchema = z.object({ works: z.array(workSchema) })
export const workDetailSchema = z.object({ work: workSchema, yaml: z.string(), files: workFiles })
export const savedSchema = z.object({ workId: z.string(), version })
export const validationSchema = z.object({ problems: z.array(problemSchema), activation: z.array(problemSchema) })
export const deleteImpactSchema = z.object({
  openRuns: z.number(),
  records: z.number(),
  waiting: z.array(projectSchema),
})
export const purgeResultSchema = z.object({ remaining: z.array(z.object({ path: z.string(), reason: z.string() })) })
export const versionsSchema = z.object({ versions: z.array(z.object({ version, current: z.boolean() })) })
export const versionSchema = z.object({ version, yaml: z.string(), files: workFiles })
export const startedSchema = z.object({ runId: z.string() })
/** 지시를 진행 중인 실행의 메모로 받았다. 새 실행을 만들었으면 startedSchema로 답한다. */
export const notedSchema = z.object({ messageId: z.string() })
export const decisionResultSchema = z.object({
  applied: z.boolean(),
  state: z.string(),
  /** 도구 승인을 반영했을 때만 있다. false면 세션에 아직 전하지 못했고, 같은 세션이 다시 연결되면 보낸다. */
  sent: z.boolean().optional(),
})

export const runSchema = z.object({
  id: z.string(),
  workId: z.string(),
  version,
  status: z.string(),
  trigger: z.string(),
  createdAt: z.number(),
  startedAt: z.number().nullable(),
  endedAt: z.number().nullable(),
})
const approvalSchema = z.object({
  id: z.string(),
  workId: z.string(),
  runId: z.string().nullable(),
  stepId: z.string().nullable(),
  kind: z.string(),
  state: z.string(),
  artifactHash: z.string().nullable(),
  createdAt: z.number(),
  /** 도구 승인(tool)이 보여 줄 것. 세션이 보낸 글이라 믿지 않고 글자로만 보여 준다. */
  tool: z.object({
    name: z.string(),
    description: z.string(),
    input: z.string(),
    /** 생략했거나 가린 것이 있어 전체 내용이 아니다. */
    truncated: z.boolean(),
    /** main, subagent, unknown(출처 불명) */
    source: z.string(),
    /** 서브에이전트의 이름 */
    agent: z.string().nullable(),
    /** 판정을 세션에 보냈다. */
    sent: z.boolean(),
  }).nullable(),
})
export const snapshotSchema = z.object({
  projects: z.array(projectSchema),
  works: z.array(workSchema),
  runs: z.array(runSchema),
  approvals: z.array(approvalSchema),
  /** true면 더 있는데 잘라 보냈다. */
  moreRuns: z.boolean(),
  moreApprovals: z.boolean(),
  /** 여기까지의 이벤트가 반영돼 있다. */
  seq: z.number(),
})
const tokensSchema = z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheCreation: z.number() })
export const runDetailSchema = z.object({
  run: runSchema.extend({ request: z.string().nullable() }),
  steps: z.array(
    z.object({
      id: z.string(),
      key: z.string(),
      kind: z.string(),
      status: z.string(),
      attempt: z.number(),
      result: z.unknown(),
      feedback: z.string().nullable(),
      startedAt: z.number().nullable(),
      endedAt: z.number().nullable(),
    }),
  ),
  jobs: z.array(
    z.object({
      id: z.string(),
      state: z.string(),
      exitCode: z.number().nullable(),
      startedAt: z.number().nullable(),
      endedAt: z.number().nullable(),
    }),
  ),
  artifacts: z.array(z.object({ id: z.string(), stepId: z.string(), name: z.string(), sha256: z.string(), version: z.number() })),
  approvals: z.array(
    approvalSchema.extend({
      reason: z.string().nullable(),
      decidedBy: z.string().nullable(),
      decidedAt: z.number().nullable(),
      /** 보여 주고 판정받는 것. damaged가 있으면 그 사본을 보여 줄 수 없다. */
      shown: z.array(z.object({ name: z.string(), sha256: z.string(), damaged: z.string().optional() })),
      /** 질문(decision)과 선택지. 답은 reason이다. */
      question: z.object({ question: z.string(), options: z.array(z.string()) }).nullable(),
    }),
  ),
  messages: z.array(
    z.object({
      id: z.string(), stepId: z.string().nullable(), kind: z.string(), direction: z.string(), state: z.string(), sentAt: z.number().nullable(),
      /** 세션의 답(reply)은 믿지 않고 글자로만 보여 준다. */
      body: z.string(),
      /** 보내기 전에 실행이 끝난 메모를 요청으로 넘겨받은 실행 */
      nextRunId: z.string().nullable(),
      /** 세션에도 다음 실행에도 전하지 못한 메모. 이유는 message.status 이벤트에 있다. */
      undelivered: z.boolean(),
    }),
  ),
  /** 토큰 수. 받은 기록이 없으면 null이고 0이 아니라 "알 수 없음"이다. partial이면 빠진 것이 있을 수 있다. */
  usage: z.object({ main: tokensSchema, subagents: tokensSchema, other: tokensSchema, partial: z.boolean() }).nullable(),
  /** 마지막 것들. 오래된 것부터다. */
  events: z.array(z.object({ seq: z.number(), type: z.string(), payload: z.unknown(), createdAt: z.number() })),
  moreEvents: z.boolean(),
})

// 실시간 이벤트(/ws)

/** 로그아웃했거나 로그인 기한이 지나 끊을 때의 닫기 코드. 다시 연결하지 말고 로그인 화면으로 간다. */
export const SIGNED_OUT_CODE = 4401
export const streamMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('event'),
    seq: z.number(),
    /** 이벤트의 이름 */
    event: z.string(),
    workId: z.string().nullable(),
    runId: z.string().nullable(),
    /** 영구 삭제한 업무의 것이면 null */
    payload: z.unknown(),
    at: z.number(),
  }),
  /** 이어서 보낼 수 없다. snapshot을 다시 읽어야 한다. 다음부터는 지금 생기는 이벤트다. */
  z.object({ type: z.literal('reset') }),
])

export type ApiError = z.infer<typeof errorSchema>
export type Me = z.infer<typeof meSchema>
export type Project = z.infer<typeof projectSchema>
export type Work = z.infer<typeof workSchema>
export type WorkDetail = z.infer<typeof workDetailSchema>
export type Saved = z.infer<typeof savedSchema>
export type Validation = z.infer<typeof validationSchema>
export type DeleteImpact = z.infer<typeof deleteImpactSchema>
export type Run = z.infer<typeof runSchema>
export type Snapshot = z.infer<typeof snapshotSchema>
export type Tokens = z.infer<typeof tokensSchema>
export type RunDetail = z.infer<typeof runDetailSchema>
export type StreamMessage = z.infer<typeof streamMessageSchema>
