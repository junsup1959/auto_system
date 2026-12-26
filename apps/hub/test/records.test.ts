import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { Records, redact } from '../src/session/records.ts'
import { type Hub, setupHub } from './fakes.ts'
import { tokenOf } from './session-client.ts'

const DAY = 86_400_000
const KB64 = 64 * 1024

describe('redact', () => {
  const PEM = '-----BEGIN RSA PRIVATE KEY-----\nMIIEsecret\nsecret==\n-----END RSA PRIVATE KEY-----'

  test.each([
    ['password=hunter-secret', 'password=[가림]'],
    ['DB_PASSWORD=hunter-secret; ls', 'DB_PASSWORD=[가림]; ls'],
    ['{"password": "hunter \\"secret\\" two", "a": 1}', '{"password": [가림], "a": 1}'],
    ['{\\"password\\":\\"hunter secret\\",\\"a\\":1}', '{\\"password\\":[가림],\\"a\\":1}'],
    ["passwd: 'hunter secret' # x", 'passwd: [가림] # x'],
    ['password="hunter secret\n다음 줄', 'password=[가림]\n다음 줄'],
    ['curl -H "Authorization: Bearer abc.secret" u', 'curl -H "Authorization: Bearer [가림]" u'],
    ['{"authorization":"Basic c2VjcmV0"}', '{"authorization":"Basic [가림]"}'],
    ['token ghp_secret1234567890 end', 'token [가림] end'],
    ...['n', 'r', 't', 'b', 'f', 'u000a'].flatMap((e) => [
      [`{"text":"a\\${e}ghp_secret1234"}`, `{"text":"a\\${e}[가림]"}`], [`{"text":"a\\${e}sk-secret1234"}`, `{"text":"a\\${e}[가림]"}`],
    ] as [string, string][]),
    ['Authorization: Custom secret1 x, sig="secret2" z\n다음', 'Authorization: [가림]\n다음'],
    ['curl -H "Authorization: Custom secret1, secret2 x" u', 'curl -H "Authorization: [가림]" u'],
    ["-H 'Authorization: Custom a=\"secret\", b=\"secret\"' u", "-H 'Authorization: [가림]' u"],
    ['{"Authorization": "AWS4 Credential=secret, Signature=secret", "a": 1}', '{"Authorization": "[가림]", "a": 1}'],
    ['{\\"authorization\\":\\"Custom secret secret\\",\\"a\\":1}', '{\\"authorization\\":\\"[가림]\\",\\"a\\":1}'],
    ['Authorization: secret1', 'Authorization: [가림]'],
    ['curl -H "Authorization: secret1" u', 'curl -H "Authorization: [가림]" u'],
    ['"password" => "secret", x', '"password" => [가림], x'],
    ['password := secret x', 'password := [가림] x'],
    [String.raw`{\u0022password\u0022:\u0022my secret\u0022,\u0022a\u0022:1}`, String.raw`{\u0022password\u0022:[가림],\u0022a\u0022:1}`],
    [String.raw`\u0022authorization\u0022:\u0022Bearer secret\u0022`, String.raw`\u0022authorization\u0022:\u0022Bearer [가림]\u0022`],
    ['{"authorization": null, "a": 1}', '{"authorization": [가림], "a": 1}'],
    ['[{"Authorization":123},{"a":[1]}]', '[{"Authorization":[가림]},{"a":[1]}]'],
    ...([
      ['{"Authorization":["AWS4 Credential=secret, Signature=secret2"],"a":1}', '{"Authorization":[가림],"a":1}'],
      ['{"Authorization":["x","Bearer secret"]}', '{"Authorization":[가림]}'],
      ['{"Authorization": AWS4 Credential=a, Signature=secret2}', '{"Authorization": [가림]'],
      ['{"Authorization":true,"a":1}', '{"Authorization":[가림],"a":1}'],
      ['{"password": ["secret", "secret"], "a": 1}', '{"password": [가림], "a": 1}'],
      ['{"password":{"value": "secret ]}", "b": ["secret"]}, "a": 1}', '{"password":[가림], "a": 1}'],
    ] as [string, string][]).flatMap(([text, clean]) => [[text, clean], [text.replaceAll('"', '\\"'), clean.replaceAll('"', '\\"')]] as [string, string][]),
    // 여러 줄로 적은 목록과 끝이 잘린 목록
    ['{\n  "Authorization": [\n    "Bearer secret"\n  ],\n  "a": 1\n}', '{\n  "Authorization": [가림],\n  "a": 1\n}'],
    ["{ password: [\n  'secret', 'secret' ], a: 1 }", '{ password: [가림], a: 1 }'],
    ['"password": [\n"secret",\n"secret', '"password": [가림]'],
    ['Authorization:[Bearer secret] X:1\nb', 'Authorization:[가림]\nb'],
    ['OPENAI=sk-proj-secret_1234', 'OPENAI=[가림]'],
    [`a\n${PEM}\nb`, 'a\n[가림]\nb'],
    // 끝이 잘린 키도 남기지 않는다.
    ['-----BEGIN PRIVATE KEY-----\nMIIEsecret', '[가림]'],
  ])('%s', (text, clean) => {
    expect(redact(text)).toBe(clean)
    expect(clean).not.toContain('secret')
  })

  test.each([
    'highp_float', 'task-list-of-things', 'password를 바꾸세요', '-----BEGIN PUBLIC KEY-----\nabc', `${'a1'.repeat(32)}  report.docx`, '',
  ])('비밀값이 아닌 글은 그대로다: %s', (text) => {
    expect(redact(text)).toBe(text)
  })

  // PreToolUse의 기한은 5초이고, 그동안 Hub의 다른 일도 멈춘다. 맞을 때마다 뒤를 끝까지 훑으면 한 줄짜리 출력에서 넘긴다.
  test('8 MB의 까다로운 글도 hook의 기한 안에 끝난다', () => {
    const big = (unit: string) => unit.repeat(Math.ceil(8_000_000 / unit.length))
    const slow: [string, number][] = []
    for (const unit of [
      'password="', "password='", 'password=\\"', 'password=\\u0022', 'password ', 'password=x ', 'password=x,', '{"password":"x"},', '{"password":null},',
      '{\\"password\\":\\"x\\"},',
      '{"authorization":"AWS4 secret"},', '{"authorization":"Bearer secret"},', '{"authorization":null},', '{\\"authorization\\":\\"AWS4 secret\\"},',
      '\\u0022authorization\\u0022:\\u0022AWS4 secret\\u0022,', '"Authorization: AWS4 secret" ', "'authorization: x' ", 'authorization: a', 'authorization: x, ',
      'authorization: Bearer x, ', 'authorization: "x ', '"authorization: x ', 'authorization:"', 'authorization ',
      '{"authorization":["AWS4 a","b"]},', '{\\"authorization\\":[\\"AWS4 a\\"]},', '{"password":["x"]},', '{"password":{"a":"x"}},',
      '"authorization":[', 'authorization:["', 'password={', '"password":["x', '"authorization":AWS4 a,', '"authorization":1', 'password:[x]',
      '-----BEGIN PRIVATE KEY-', '-----BEGIN PRIVATE KEY----- ', '-----BEGIN RSA PRIVATE KEY----- x -----END RSA PRIVATE KEY-----', '-----BEGIN A PRIVATE KEY----------END B PRIVATE KEY-----',
      'a1', `${'0f'.repeat(40)} `, `${'0f'.repeat(31)} `, '\\', '"', 'sk-', 'sk-12345678 ', 'ghp_', 'ghp_a ', '\\nghp_a',
    ]) {
      const text = big(unit)
      const began = performance.now()
      redact(text, () => false)
      const ms = Math.round(performance.now() - began)
      if (ms >= 2500) slow.push([unit, ms])
    }
    expect(slow).toEqual([])
    // 값 하나가 몇 MB여도 끝까지 가린다.
    expect(redact(`"authorization":${big('1')}`)).toBe('"authorization":[가림]')
    for (const start of ['password=[', '"Authorization":["', 'password=', 'password="', 'password=\\"', 'Authorization: Bearer ', 'ghp_', 'sk-', '-----BEGIN PRIVATE KEY-----']) {
      expect(redact(start + big('xy')).length).toBeLessThan(60)
    }
  }, 60_000)
})

describe('기록', () => {
  let h: Hub
  let records: Records
  beforeEach(() => {
    h = setupHub()
    h.clock.advance(100 * DAY)
    h.register('id: w\nname: n\nproject: p\ntype: document\nlifetime: recurring\ndataPolicy: external_ok\nsteps:\n  - { id: a, kind: agent, goal: g }\n')
    records = new Records(h.ctx)
  })
  afterEach(() => h.close())
  const calls = () => h.db.prepare('SELECT * FROM tool_calls ORDER BY rowid').all() as Record<string, any>[]
  const pre = (id: string, more = {}) => ({ session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: id, ...more })

  test('살아 있는 업무 토큰은 가리고, 같은 모양의 파일 해시는 그대로 둔다', () => {
    const [bridge, hook, hash] = [tokenOf(h), tokenOf(h, 'w', 'hook'), 'ab'.repeat(32)]
    expect(records.clean(`HUB_HOOK_TOKEN=${hook}\n${hash}  a.txt`)).toBe(`HUB_HOOK_TOKEN=[가림]\n${hash}  a.txt`)
    // 줄바꿈 없는 파일 둘을 함께 읽은 것과, 앞에 다른 글자가 붙은 것
    expect(records.clean(bridge + hook)).not.toMatch(new RegExp(`${bridge}|${hook}`))
    expect(records.clean(`f${hook}`)).not.toContain(hook)
    expect(records.clean(hook.toUpperCase())).toBe('[가림]')
  })

  test('객체는 깊은 곳과 키의 이름까지 보고 가린다', () => {
    const value = { a: [{ password: 'x1', headers: { Authorization: 'y1' } }, 'password=z1'], n: 3, ok: true, none: null, ['__proto__x']: 1 }
    expect(records.cleanValue(value)).toEqual({
      a: [{ password: '[가림]', headers: { Authorization: '[가림]' } }, 'password=[가림]'], n: 3, ok: true, none: null, ['__proto__x']: 1,
    })
  })

  test('아주 깊은 값은 깊은 곳을 빼고 저장한다', () => {
    const deep = JSON.parse(`${'{"a":['.repeat(50_000)}"password=x1"${']}'.repeat(50_000)}`) as unknown
    records.ended('w', { ...pre('deep'), tool_input: deep, tool_response: deep }, { status: 'done', current: true })
    expect(calls()[0]).toMatchObject({ input: expect.stringContaining('너무 깊어'), output: expect.stringContaining('너무 깊어') })
    expect(calls()[0]!.input).not.toContain('x1')
  })

  test('비밀값의 키에 든 목록과 객체도 통째로 가리고, null과 참거짓은 남긴다', () => {
    const secret = ['Bearer secret', { a: 'secret' }]
    expect(records.cleanValue({
      headers: { Authorization: secret, 'Proxy-Authorization': 'Basic secret' }, password: secret, db_password: { value: 'secret' }, passwd: 1, a: ['x'],
      b: { password: null, authorization: false },
    })).toEqual({
      headers: { Authorization: '[가림]', 'Proxy-Authorization': '[가림]' }, password: '[가림]', db_password: '[가림]', passwd: '[가림]', a: ['x'],
      b: { password: null, authorization: false },
    })
  })

  test('가린 뒤에 64KB로 자르므로 잘린 자리에 비밀값의 반쪽이 남지 않는다', () => {
    const hook = tokenOf(h, 'w', 'hook')
    for (let shift = 0; shift < 80; shift += 7) {
      const output = `${'가'.repeat(10_900)}${'x'.repeat(shift)} ${hook} ${'끝'.repeat(100_000)}`
      records.ended('w', { ...pre(`t${shift}`), tool_response: { stdout: output } }, { status: 'done', current: true })
      const { output: saved } = calls().at(-1)!
      expect(Buffer.byteLength(saved)).toBeLessThanOrEqual(KB64)
      expect(saved).toContain('생략')
      for (let i = 0; i + 8 <= 64; i += 8) expect(saved).not.toContain(hook.slice(i, i + 8))
      expect(saved).not.toContain('\uFFFD')
    }
  })

  test('30일이 지난 기록만 지운다', async () => {
    records.started('w', pre('old'), { denied: false, current: true })
    records.agentStarted('w', { session_id: 's1', agent_id: 'old', agent_type: 'Explore' }, true)
    h.clock.advance(1)
    records.started('w', pre('new'), { denied: false, current: true })
    records.agentStarted('w', { session_id: 's1', agent_id: 'new', agent_type: 'Explore' }, true)
    h.clock.advance(30 * DAY - 1)
    await records.deleteOld()
    expect(calls().map((c) => c.tool_use_id)).toEqual(['new'])
    expect(h.db.prepare('SELECT agent_id FROM subagent_runs').pluck().all()).toEqual(['new'])
  })

  test('한 번에 지우는 수보다 많아도 모두 지운다', async () => {
    h.db.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1201)
       INSERT INTO tool_calls (id, work_id, name, status, started_at) SELECT 'x' || i, 'w', 'Bash', 'done', 1 FROM n`,
    ).run()
    await records.deleteOld()
    expect(calls()).toEqual([])
  })

  test('도구를 쓸 때마다 보는 조회는 표를 처음부터 훑지 않는다', () => {
    const seen: string[] = []
    const prepare = h.db.prepare.bind(h.db)
    h.db.prepare = ((sql: string) => (seen.push(sql), prepare(sql))) as typeof h.db.prepare
    records.started('w', pre('a'), { denied: false, current: true })
    records.ended('w', { ...pre('a'), tool_response: 'x' }, { status: 'done', current: true })
    records.unfinished('w')
    h.engine.toolsBlocked('w')
    h.db.prepare = prepare
    const plans = [...new Set(seen)].filter((sql) => /^\s*(SELECT|UPDATE|DELETE)/.test(sql)).map((sql) =>
      (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array<null>((sql.match(/\?/g) ?? []).length).fill(null)) as { detail: string }[]).map((p) => p.detail))
    expect(plans.length).toBeGreaterThan(3)
    expect(plans.flat().filter((d) => /^SCAN/.test(d) && !/CONSTANT ROW/.test(d))).toEqual([])
    // 업무의 끝난 실행을 모두 읽지 않는다.
    expect(plans.flat().join('\n')).toContain('runs_open')
  })
})
