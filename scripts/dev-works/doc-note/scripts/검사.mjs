// 회의 정리에 필요한 부분이 있는지 본다.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const text = readFileSync(join(process.env.HUB_OUT, 'note.md'), 'utf8')
const problems = ['## 결정', '## 할 일', '## 일정'].filter((title) => !text.includes(title)).map((title) => `제목이 없습니다: ${title}`)
for (const fact of ['4월 3일', '3월 17일']) if (!text.includes(fact)) problems.push(`바뀐 일정이 없습니다: ${fact}`)
if ([...text].length > 1500) problems.push('1,500자를 넘었습니다')
console.log(problems.length > 0 ? problems.join('\n') : '필요한 부분이 모두 있습니다')
if (problems.length > 0) process.exitCode = 1
