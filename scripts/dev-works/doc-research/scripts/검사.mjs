// 서비스 10개를 모두 읽고 요금을 옮겼는지 본다.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const PRICES = [
  ['가람룸', '3900'],
  ['나루터', '5200'],
  ['다온스페이스', '2700'],
  ['라온예약', '4600'],
  ['마루북', '6100'],
  ['바람개비', '3300'],
  ['사랑방', '4100'],
  ['아침뜰', '7400'],
  ['자리봄', '2900'],
  ['차오름', '4800'],
]
const text = readFileSync(join(process.env.HUB_OUT, 'compare.md'), 'utf8').replaceAll(',', '')
const rows = text.split('\n').filter((line) => line.trim().startsWith('|'))
const problems = PRICES.filter(([name, price]) => !rows.some((row) => row.includes(name) && row.includes(price))).map(([name]) => `표에 이름과 요금이 없습니다: ${name}`)
if (!text.includes('## 추천')) problems.push('제목이 없습니다: ## 추천')
console.log(problems.length > 0 ? problems.join('\n') : '서비스 10개가 모두 있습니다')
if (problems.length > 0) process.exitCode = 1
