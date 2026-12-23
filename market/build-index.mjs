// 从 package.json + 参数重新生成 market/index.json（DSH 插件市场索引，格式 1）。
//
// 用法：
//   node market/build-index.mjs --type npm
//   node market/build-index.mjs --type git --url https://github.com/<你>/dsh-better-team --commit <40位小写提交> [--path .]
//
// 为什么要有它：发布时机不同，索引里的来源也不同 ——
//   走 npm 就写 name@version；走 git 必须固定到某个提交（市场不允许浮动分支）。
// 生成后用 `node market/check-market.mjs` 自查一遍再托管。
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

/** 解析 --key value 形式的参数。 */
function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const type = arg('type', 'npm')
const homepage = arg('homepage', '')
// 索引里写的 version 必须是真正能从 source 安装到的版本，不一定等于本地 package.json：
// 例如 npm 仍停在 1.1.1、本地已修到 1.1.2 时，用 `--version 1.1.1` 保留真实可安装版本。
const version = arg('version', pkg.version)
const nowSeconds = Math.floor(Date.now() / 1000)

let source
if (type === 'npm') {
  source = { type: 'npm' }
} else if (type === 'git') {
  const url = arg('url', '')
  const commit = arg('commit', '')
  if (!/^https:\/\/[^/]+\/[^/]+\/[^/]+/.test(url)) {
    console.error('git 模式需要 --url https://github.com/<owner>/<repo>')
    process.exit(1)
  }
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    console.error('git 模式需要 --commit <40 位小写提交号>（市场不接受分支名）')
    process.exit(1)
  }
  source = { type: 'git', url, commit }
  const path = arg('path', '')
  if (path) source.path = path
} else {
  console.error('--type 只能是 npm 或 git')
  process.exit(1)
}

const doc = {
  format: 1,
  title: { en: 'DSH Better Team', zh: 'DSH Better Team' },
  description: {
    en: 'Reliability enhancements for DeepSeek Harness Agent Teams: cascade stop, failed-subagent revive, quota/429 model fallback, stuck-task rescue and request gate.',
    zh: 'DeepSeek Harness 智能体团队增强插件：停止级联、失败子代理复活、额度/限流备用模型、任务回收与并发请求闸门。',
  },
  metadata: { categories: { agents: { title: { en: 'Agents', zh: '智能体' } } } },
  plugins: [
    {
      name: pkg.name,
      title: { en: 'Better Team', zh: '更好的智能团队' },
      description: {
        en: 'DeepSeek Harness (DSH) Agent Teams enhancement plugin. Stop cascades to the whole subagent tree; a parent turn waits for its children; failed members are revived and stuck tasks released; quota/429 rate-limit fallback reroutes the tree to models you choose and resumes work; a global request gate prevents rate-limit storms.',
        zh: 'DeepSeek Harness 智能体团队增强插件。按停止会级联收掉整棵子树；父回合等待子智能体再收尾；失败成员自动复活、卡住的任务被释放；额度/429 限流时切换到备用模型并续跑；全机并发请求闸门防止限流风暴。',
      },
      icon: 'icon.svg',
      ...(homepage ? { homepage } : {}),
      ...(homepage ? { repository: { url: homepage, directory: '.' } } : {}),
      metadata: { category: 'agents', keywords: pkg.keywords || [] },
      versions: [
        {
          version,
          publishTimestamp: Number(arg('timestamp', nowSeconds)),
          source,
          ...(pkg.engines && pkg.engines.dsh ? { engines: { dsh: pkg.engines.dsh } } : {}),
        },
      ],
    },
  ],
}

writeFileSync(join(root, 'market', 'index.json'), `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
console.log(`已生成 market/index.json：${pkg.name}@${version}（${type}）`)
