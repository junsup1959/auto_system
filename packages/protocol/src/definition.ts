import YAML from 'yaml'
import { z } from 'zod'

export interface Problem {
  path: string
  message: string
}

/** 파일이 아닌 산출물 이름(output)과, 산출물 없이도 보여 줄 수 있는 이름(show) */
const COMMIT_OUTPUT = 'commit'
const BUILTIN_SHOW = ['diff', 'review']

const text = z.string().min(1)
const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, '영문, 숫자, _, -만 쓸 수 있습니다')

// Windows는 조각 끝의 점과 공백을 지우므로 '..'과 함께 막는다.
const insidePath = text.refine(
  (p) => !p.includes(':') && p.split(/[\\/]/).every((part) => part !== '' && !/[. ]$/.test(part)),
  '업무 폴더 안의 상대 경로만 쓸 수 있습니다',
)
const absolutePath = z.string().regex(/^([A-Za-z]:[\\/]|\\\\|\/)/, '절대 경로를 적어야 합니다')

const retry = z.strictObject({ retryStep: name, max: z.int().positive().default(1) })
const base = { id: name, needs: z.array(name).default([]) }
const runnable = { ...base, onFail: retry.optional(), output: insidePath.optional() }
const job = {
  ...runnable,
  timeoutSec: z.int().positive().default(600),
  maxOutputBytes: z.int().positive().default(10 * 1024 * 1024),
  idempotent: z.boolean().default(false),
}

const stepSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...runnable, kind: z.literal('agent'), goal: text }),
  z.strictObject({ ...job, kind: z.literal('script'), run: insidePath }),
  z.strictObject({ ...job, kind: z.literal('check'), run: insidePath.optional(), command: name.optional() }),
  z.strictObject({
    ...base,
    kind: z.literal('approval'),
    show: z.array(insidePath).min(1),
    by: z.literal('mergePolicy').optional(),
    onReject: z.strictObject({ retryStep: name }).optional(),
  }),
  z.strictObject({
    ...base,
    kind: z.literal('action'),
    action: z.enum(['file.publish', 'git.merge', 'email.send', 'http.request', 'self.deploy', 'notify']),
    artifact: insidePath.optional(),
    target: name.optional(),
    onFail: retry.optional(),
  }),
  z.strictObject({ ...runnable, kind: z.literal('collab'), goal: text }),
])

type Step = z.infer<typeof stepSchema>

const triggerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('manual') }),
  z.strictObject({
    kind: z.literal('schedule'),
    cron: text,
    timezone: text,
    missed: z.enum(['skip', 'run_once']).default('skip'),
  }),
  z.strictObject({ kind: z.literal('folder'), path: absolutePath }),
  z.strictObject({ kind: z.literal('webhook') }),
  z.strictObject({ kind: z.literal('work_done'), work: name }),
])

export const workDefinitionSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, '영문 소문자, 숫자, -만 쓸 수 있습니다'),
    name: text,
    project: name,
    type: name,
    lifetime: z.enum(['once', 'recurring']),
    dataPolicy: z.enum(['external_ok', 'local_only']),
    triggers: z.array(triggerSchema).default([]),
    overlap: z.literal('skip').optional(),
    inputs: z
      .array(z.strictObject({ id: name, kind: z.literal('folder'), path: absolutePath, mode: z.literal('read') }))
      .default([]),
    workspace: z.strictObject({ kind: z.literal('git') }).optional(),
    steps: z.array(stepSchema).min(1),
    targets: z
      .record(
        name,
        z.strictObject({
          kind: z.literal('folder'),
          path: absolutePath,
          onConflict: z.literal('new_version').default('new_version'),
        }),
      )
      .default({}),
  })
  .superRefine((def, ctx) => {
    const report = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message })
    const byId = new Map<string, Step>()
    const outputs = new Set<string>()

    def.steps.forEach((step, i) => {
      if (byId.has(step.id)) report(['steps', i, 'id'], `단계 id가 겹칩니다: ${step.id}`)
      else byId.set(step.id, step)
      if ('output' in step && step.output && step.output !== COMMIT_OUTPUT) {
        if (outputs.has(step.output)) report(['steps', i, 'output'], `산출물 이름이 겹칩니다: ${step.output}`)
        outputs.add(step.output)
      }
    })

    /** needs를 따라 거슬러 올라간 모든 선행 단계 */
    const ancestorsOf = (step: Step) => {
      const seen = new Set<string>()
      const queue = [...step.needs]
      for (const id of queue) {
        const found = byId.get(id)
        if (!found || seen.has(id)) continue
        seen.add(id)
        queue.push(...found.needs)
      }
      return seen
    }

    if (def.steps.some((step) => ancestorsOf(step).has(step.id))) report(['steps'], 'needs가 순환합니다')

    def.steps.forEach((step, i) => {
      const at = (...rest: (string | number)[]) => ['steps', i, ...rest]
      const ancestors = ancestorsOf(step)
      const before = [...ancestors].map((id) => byId.get(id)!)
      const produces = (s: Step, file: string) => 'output' in s && s.output === file && file !== COMMIT_OUTPUT

      for (const id of step.needs) if (!byId.has(id)) report(at('needs'), `없는 단계입니다: ${id}`)

      const retries = [
        ['onFail', 'onFail' in step ? step.onFail : undefined],
        ['onReject', step.kind === 'approval' ? step.onReject : undefined],
      ] as const
      for (const [key, rule] of retries) {
        if (rule && rule.retryStep !== step.id && !ancestors.has(rule.retryStep)) {
          report(at(key, 'retryStep'), `자신이나 선행 단계로만 되돌릴 수 있습니다: ${rule.retryStep}`)
        }
      }

      if (def.dataPolicy === 'local_only' && (step.kind === 'agent' || step.kind === 'collab')) {
        report(at('kind'), `local_only 업무에는 ${step.kind} 단계를 쓸 수 없습니다`)
      }

      if (step.kind === 'check' && (step.run === undefined) === (step.command === undefined)) {
        report(at(), 'run과 command 중 하나만 적어야 합니다')
      }

      if (step.kind === 'approval') {
        step.show.forEach((item, j) => {
          if (BUILTIN_SHOW.includes(item) || ancestors.has(item) || before.some((s) => produces(s, item))) return
          report(at('show', j), `앞 단계의 산출물이나 id가 아닙니다: ${item}`)
        })
      }

      if (step.kind === 'action') {
        const publish = step.action === 'file.publish'
        if (step.target === undefined) {
          if (publish) report(at('target'), 'target이 필요합니다')
        } else if (!Object.hasOwn(def.targets, step.target)) {
          report(at('target'), `targets에 없는 대상입니다: ${step.target}`)
        }

        const file = step.artifact
        if (file === undefined) {
          if (publish) report(at('artifact'), 'artifact가 필요합니다')
        } else if (!before.some((s) => produces(s, file))) {
          report(at('artifact'), `앞 단계가 만드는 산출물이 아닙니다: ${file}`)
        } else if (!before.some((s) => s.kind === 'approval' && s.show.includes(file))) {
          report(at('artifact'), `앞의 승인 단계에서 보여 주지 않은 산출물입니다: ${file}`)
        }
      }
    })
  })

export type WorkDefinition = z.infer<typeof workDefinitionSchema>

export function parseDefinition(
  yamlText: string,
): { ok: true; value: WorkDefinition } | { ok: false; problems: Problem[] } {
  let data: unknown
  try {
    data = YAML.parse(yamlText)
  } catch (error) {
    return { ok: false, problems: [{ path: '', message: `YAML 문법 오류: ${(error as Error).message}` }] }
  }

  const result = workDefinitionSchema.safeParse(data, { error: z.locales.ko().localeError })
  if (result.success) return { ok: true, value: result.data }

  const problems = result.error.issues.flatMap((issue) =>
    issue.code === 'unrecognized_keys'
      ? issue.keys.map((key) => ({ path: [...issue.path, key].join('.'), message: '모르는 키입니다' }))
      : [{ path: issue.path.join('.'), message: issue.message }],
  )
  return { ok: false, problems }
}

export function activationProblems(def: WorkDefinition): Problem[] {
  const problems: Problem[] = []
  const report = (path: string, feature: string) =>
    problems.push({ path, message: `아직 실행할 수 없는 기능입니다: ${feature}` })

  def.triggers.forEach((trigger, i) => {
    if (trigger.kind !== 'manual') report(`triggers.${i}`, `${trigger.kind} 트리거`)
  })
  if (def.workspace) report('workspace.kind', `${def.workspace.kind} 작업 공간`)
  def.steps.forEach((step, i) => {
    if (step.kind === 'collab') report(`steps.${i}.kind`, 'collab 단계')
    if (step.kind === 'approval' && step.by) report(`steps.${i}.by`, `${step.by} 승인`)
    if (step.kind === 'action' && step.action !== 'file.publish') report(`steps.${i}.action`, step.action)
  })
  return problems
}
