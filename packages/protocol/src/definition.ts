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

// Windows가 파일 이름으로 저장하지 못하는 것. 장치 이름은 확장자가 붙어도 장치다.
const DEVICE_NAME = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i
const FORBIDDEN_CHAR = /[\p{Cc}:*?<>|"]/u

// Windows는 조각 끝의 점과 공백을 지우므로 '..'과 함께 막는다.
/** base 안에 그대로 저장되는 상대 경로인지 확인한다. 링크는 보지 않는다. */
export function isInsidePath(p: string): boolean {
  return (
    !FORBIDDEN_CHAR.test(p) &&
    p.split(/[\\/]/).every((part) => part !== '' && !/[. ]$/.test(part) && !DEVICE_NAME.test(part.split('.')[0]!.trimEnd()))
  )
}

const insidePath = text.refine(isInsidePath, '업무 폴더 안의 상대 경로만 쓸 수 있고, Windows에서 못 쓰는 이름과 문자는 뺍니다')
// '/x'처럼 드라이브가 없는 경로는 현재 드라이브에 따라 달라지므로 받지 않는다.
export const absolutePath = z.string().regex(/^([A-Za-z]:[\\/]|[\\/]{2}[^\\/])/, '드라이브나 공유 이름이 있는 절대 경로를 적어야 합니다')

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

/** needs를 따라 거슬러 올라간 모든 선행 단계. 정의에 적힌 순서다. */
function ancestorsOf(steps: Step[], step: Step): Step[] {
  const seen = new Set<string>()
  const queue = [...step.needs]
  for (const id of queue) {
    const found = steps.find((s) => s.id === id)
    if (!found || seen.has(id)) continue
    seen.add(id)
    queue.push(...found.needs)
  }
  return steps.filter((s) => seen.has(s.id))
}

const produces = (step: Step, file: string): boolean => 'output' in step && step.output === file && file !== COMMIT_OUTPUT

/** 승인의 show 항목이 가리키는 단계. 선행 단계에서만 찾고, 산출물 이름이 단계 id보다 먼저다. */
export function showSource(steps: Step[], approval: Step, item: string): Step | undefined {
  const before = ancestorsOf(steps, approval)
  return before.find((s) => produces(s, item)) ?? before.find((s) => s.id === item)
}

/** 외부 반영(action)의 artifact를 만드는 단계와, 그 산출물을 보여 주는 선행 승인 단계. items는 산출물을 가리키는 show 항목이다. */
export function publishSource(
  steps: Step[],
  action: Step,
): { source: Step; approvals: { step: Step; items: string[] }[] } | undefined {
  const file = action.kind === 'action' ? action.artifact : undefined
  if (file === undefined) return undefined
  const before = ancestorsOf(steps, action)
  const source = before.find((s) => produces(s, file))
  if (!source) return undefined
  const approvals = before.flatMap((step) => {
    const items = step.kind === 'approval' ? step.show.filter((item) => showSource(steps, step, item) === source) : []
    return items.length > 0 ? [{ step, items }] : []
  })
  return { source, approvals }
}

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

    // 입력은 in/<id> 폴더로 복사한다.
    const inputs = new Set<string>()
    def.inputs.forEach(({ id }, i) => {
      // 다시 할 때 지난 산출물을 in/previous에 넣는다.
      if (id.toLowerCase() === 'previous') report(['inputs', i, 'id'], `시스템이 쓰는 이름입니다: ${id}`)
      if (!isInsidePath(id)) report(['inputs', i, 'id'], `폴더 이름으로 쓸 수 없는 id입니다: ${id}`)
      if (inputs.has(id.toLowerCase())) report(['inputs', i, 'id'], `입력 id가 겹칩니다: ${id}`)
      inputs.add(id.toLowerCase())
    })

    def.steps.forEach((step, i) => {
      if (byId.has(step.id)) report(['steps', i, 'id'], `단계 id가 겹칩니다: ${step.id}`)
      else byId.set(step.id, step)
      if ('output' in step && step.output && step.output !== COMMIT_OUTPUT) {
        // Windows에서는 대소문자와 구분자만 다른 이름이 같은 파일이다.
        const file = step.output.replaceAll('\\', '/').toLowerCase()
        if (outputs.has(file)) report(['steps', i, 'output'], `산출물 이름이 겹칩니다: ${step.output}`)
        outputs.add(file)
      }
    })

    if (def.steps.some((step) => ancestorsOf(def.steps, step).includes(step))) report(['steps'], 'needs가 순환합니다')

    def.steps.forEach((step, i) => {
      const at = (...rest: (string | number)[]) => ['steps', i, ...rest]
      const before = ancestorsOf(def.steps, step)
      const ancestors = new Set(before.map((s) => s.id))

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
          if (BUILTIN_SHOW.includes(item) || showSource(def.steps, step, item)) return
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
        } else {
          const made = publishSource(def.steps, step)
          if (!made) {
            report(at('artifact'), `앞 단계가 만드는 산출물이 아닙니다: ${file}`)
          } else if (made.approvals.length === 0) {
            report(at('artifact'), `앞의 승인 단계에서 보여 주지 않은 산출물입니다: ${file}`)
          }
        }
      }
    })
  })

export type WorkDefinition = z.infer<typeof workDefinitionSchema>

type Parsed<T> = { ok: true; value: T } | { ok: false; problems: Problem[] }

/** YAML을 읽는다. 경고도 stderr에 쓰지 않고 문제로 돌려준다. */
function readYaml(yamlText: string): Parsed<unknown> {
  const yamlProblem = (message: string): Problem => ({ path: '', message: `YAML 문법 오류: ${message}` })
  try {
    const doc = YAML.parseDocument(yamlText, { logLevel: 'error' })
    const found = [...doc.errors, ...doc.warnings]
    if (found.length > 0) return { ok: false, problems: found.map((e) => yamlProblem(e.message)) }
    return { ok: true, value: doc.toJS() }
  } catch (error) {
    return { ok: false, problems: [yamlProblem((error as Error).message)] }
  }
}

/** 규격과 다른 곳을 경로와 한국어 이유로 돌려준다. */
function validate<T>(schema: z.ZodType<T>, data: unknown): Parsed<T> {
  const result = schema.safeParse(data, { error: z.locales.ko().localeError })
  if (result.success) return { ok: true, value: result.data }
  const problems = result.error.issues.flatMap((issue) =>
    issue.code === 'unrecognized_keys'
      ? issue.keys.map((key) => ({ path: [...issue.path, key].join('.'), message: '모르는 키입니다' }))
      : [{ path: issue.path.join('.'), message: issue.message }],
  )
  return { ok: false, problems }
}

/** YAML로 적은 설정을 규격대로 읽는다. 예외를 던지지 않는다. 빈 파일은 빈 설정이다. */
export function parseYaml<T>(yamlText: string, schema: z.ZodType<T>): Parsed<T> {
  const yaml = readYaml(yamlText)
  return yaml.ok ? validate(schema, yaml.value ?? {}) : yaml
}

export function parseDefinition(yamlText: string): Parsed<WorkDefinition> {
  const yaml = readYaml(yamlText)
  if (!yaml.ok) return yaml
  const data = yaml.value

  const result = validate(workDefinitionSchema, data)
  const problems = result.ok ? [] : result.problems

  // z.record는 __proto__ 키를 오류 없이 버린다.
  const targets = (data as { targets?: unknown } | null)?.targets
  if (targets && typeof targets === 'object' && Object.hasOwn(targets, '__proto__')) {
    problems.push({ path: 'targets.__proto__', message: '쓸 수 없는 대상 이름입니다' })
  }

  return result.ok && problems.length === 0 ? result : { ok: false, problems }
}

/**
 * 저장해 둔 정의가 git 작업 공간을 쓰는가. 지금 버전의 검증을 통과하지 않아도 읽는다.
 * 해석할 수 없으면 쓴다고 본다.
 */
export function usesGitWorkspace(yamlText: string): boolean {
  try {
    return (YAML.parse(yamlText, { logLevel: 'error' }) as { workspace?: { kind?: unknown } } | null)?.workspace?.kind === 'git'
  } catch {
    return true
  }
}

/** 저장해 둔 정의에 agent 단계가 있는가. 지금 버전의 검증을 통과하지 않아도 읽는다. 해석할 수 없으면 undefined */
export function hasAgentStep(yamlText: string): boolean | undefined {
  try {
    const { steps } = (YAML.parse(yamlText, { logLevel: 'error' }) ?? {}) as { steps?: unknown }
    return Array.isArray(steps) ? steps.some((step) => step?.kind === 'agent') : undefined
  } catch {
    return undefined
  }
}

/** 저장해 둔 정의가 workId가 끝나기를 기다리는가(work_done 트리거). 해석할 수 없으면 아니라고 본다. */
export function waitsFor(yamlText: string, workId: string): boolean {
  try {
    const { triggers } = (YAML.parse(yamlText, { logLevel: 'error' }) ?? {}) as { triggers?: unknown }
    return Array.isArray(triggers) && triggers.some((t) => t?.kind === 'work_done' && t.work === workId)
  } catch {
    return false
  }
}

/** 복제할 정의의 id와 이름을 바꾼다. 주석은 남는다. 읽을 수 없으면 그대로 돌려줘 저장할 때 걸리게 한다. */
export function renameDefinition(yamlText: string, id: string, name: string): string {
  const doc = YAML.parseDocument(yamlText, { logLevel: 'error' })
  if (doc.errors.length > 0 || !YAML.isMap(doc.contents)) return yamlText
  doc.set('id', id)
  doc.set('name', name)
  return doc.toString({ lineWidth: 0 })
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
    if (step.kind === 'check' && step.command !== undefined) report(`steps.${i}.command`, '프로젝트 명령')
    if (step.kind === 'approval') {
      if (step.by) report(`steps.${i}.by`, `${step.by} 승인`)
      // 선행 단계에 없는 것(diff, review)은 아직 보여 줄 내용이 없다.
      step.show.forEach((item, j) => {
        if (!showSource(def.steps, step, item)) report(`steps.${i}.show.${j}`, `show의 ${item}`)
      })
    }
    if (step.kind === 'action') {
      if (step.action !== 'file.publish') report(`steps.${i}.action`, step.action)
      // 자동 승인 규칙이 아직 없어 반영하려면 같은 산출물을 보여 준 승인이 있어야 한다.
      else if (!publishSource(def.steps, step)?.approvals.length) report(`steps.${i}.artifact`, '승인 없이 저장하기')
    }
  })
  return problems
}
