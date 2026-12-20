// 一次跑完四个模块的单元测试（每个文件独立进程，互不污染全局状态）
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cases = ['stop.mjs', 'guard.mjs', 'revive.mjs', 'reroute.mjs', 'settings.mjs', 'client.mjs', 'integration.mjs', 'v112-regressions.mjs']

let failed = 0
for (const name of cases) {
  const file = join(here, name)
  if (!existsSync(file)) {
    console.log(`SKIP  ${name}（文件不存在）`)
    failed += 1
    continue
  }
  try {
    execFileSync(process.execPath, [file], { stdio: 'inherit' })
    console.log(`PASS  ${name}`)
  } catch {
    console.log(`FAIL  ${name}`)
    failed += 1
  }
}

console.log(failed === 0 ? '\n全部通过' : `\n有 ${failed} 个测试文件失败`)
process.exit(failed === 0 ? 0 : 1)
