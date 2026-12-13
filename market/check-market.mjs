// 本机校验 market/index.json 是否符合 DSH 市场索引格式 1 的硬性规则。
// 官方校验器在 DSH 安装目录里（@deepseek-ai/dsh-plugin-market-index），
// 这里按同一套规则做一份零依赖的最小实现，方便发布前自查。
import { readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const indexPath = join(root, 'market', 'index.json')
const problems = []

/** SemVer：只接受正式版（x.y.z，可带预发布） */
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const NPM_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/

const doc = JSON.parse(readFileSync(indexPath, 'utf8'))

if (doc.format !== 1) problems.push('format 必须是数字 1')
if (!doc.title || typeof doc.title.en !== 'string' || !doc.title.en) problems.push('title.en 必填')
if (!Array.isArray(doc.plugins) || doc.plugins.length === 0) problems.push('plugins 必须是非空数组')

const seen = new Set()
for (const [i, plugin] of (doc.plugins || []).entries()) {
  const at = `plugins[${i}]`
  if (!NPM_NAME.test(String(plugin.name || ''))) problems.push(`${at}.name 不是合法 npm 包名`)
  if (seen.has(plugin.name)) problems.push(`${at}.name 重复`)
  seen.add(plugin.name)
  if (!plugin.title || !plugin.title.en) problems.push(`${at}.title.en 必填`)
  if (!plugin.repository || typeof plugin.repository.url !== 'string') problems.push(`${at}.repository.url 缺失`)

  // 图标：相对路径要落在市场目录旁，内联 data URL 解码后 ≤ 32 KiB
  if (typeof plugin.icon === 'string') {
    if (plugin.icon.startsWith('data:')) {
      const comma = plugin.icon.indexOf(',')
      const bytes = comma < 0 ? 0 : Buffer.from(plugin.icon.slice(comma + 1), 'base64').length
      if (bytes === 0) problems.push(`${at}.icon 不是有效 data URL`)
      if (bytes > 32 * 1024) problems.push(`${at}.icon 内联 payload 超过 32 KiB（${bytes}）`)
    } else {
      const iconPath = join(root, 'market', plugin.icon)
      if (!isAbsolute(plugin.icon) && !plugin.icon.startsWith('http')) {
        try {
          const size = statSync(iconPath).size
          if (size > 256 * 1024) problems.push(`${at}.icon 超过 256 KiB`)
        } catch {
          problems.push(`${at}.icon 文件不存在：${relative(root, iconPath)}`)
        }
      }
    }
  }

  if (!Array.isArray(plugin.versions) || plugin.versions.length === 0) problems.push(`${at}.versions 必须是非空数组`)
  for (const [j, v] of (plugin.versions || []).entries()) {
    const vAt = `${at}.versions[${j}]`
    if (!SEMVER.test(String(v.version || ''))) problems.push(`${vAt}.version 不是精确 SemVer`)
    if (!Number.isInteger(v.publishTimestamp)) problems.push(`${vAt}.publishTimestamp 必须是整数 Unix 秒`)
    const src = v.source || {}
    if (src.type === 'npm') {
      if (src.registry !== undefined && !String(src.registry).startsWith('https://')) {
        problems.push(`${vAt}.source.registry 必须是 https`)
      }
    } else if (src.type === 'git') {
      if (!/^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+/.test(String(src.url || ''))) {
        problems.push(`${vAt}.source.url 必须是至少两段路径的 https 地址`)
      }
      if (!/^[0-9a-f]{40}$/.test(String(src.commit || ''))) problems.push(`${vAt}.source.commit 必须是小写 40 位 git 提交`)
      // 官方示例用 "." 表示仓库根目录，所以允许单独一个点；只拒绝向上跳的段。
      if (src.path !== undefined) {
        const raw = String(src.path)
        const segments = raw.split('/')
        if (segments.includes('..') || raw.startsWith('/') || raw.startsWith('./')) {
          problems.push(`${vAt}.source.path 必须是包内相对目录（"." 表示根目录）`)
        }
      }
    } else {
      problems.push(`${vAt}.source.type 只能是 npm 或 git`)
    }
  }
}

if (problems.length) {
  console.log('索引校验未通过：')
  for (const p of problems) console.log(`  - ${p}`)
  process.exit(1)
}
console.log(`索引校验通过：${doc.plugins.length} 个插件，格式 1`)
