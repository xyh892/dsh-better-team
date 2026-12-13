/**
 * 只用 api.github.com 把插件发布到 GitHub（绕开连不上的 github.com:443）。
 *
 * 为什么不用 git push：这台机器连不上 github.com 的 443，但 api.github.com 通。
 * 所以建仓库、提交文件、打 tag 全部走 REST API。
 *
 * 用法：
 *   node scripts/publish-github.mjs                 # 只看要做什么（不写远端）
 *   node scripts/publish-github.mjs --apply         # 真发布
 *   node scripts/publish-github.mjs --apply --repo dsh-better-team
 *
 * Token 读取顺序：--token 参数 → 环境变量 GITHUB_TOKEN → 文件 ~/.dsh-gh-token
 * （token 只用一次，不会写进任何文件）
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const API = 'https://api.github.com'

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
const APPLY = process.argv.includes('--apply')
const REPO = arg('repo', 'dsh-better-team')

function token() {
  if (arg('token', '')) return arg('token', '')
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN
  try {
    return readFileSync(join(homedir(), '.dsh-gh-token'), 'utf8').trim()
  } catch {
    return ''
  }
}

const TOKEN = token()
if (!TOKEN) {
  console.error('缺少 token：用 --token、GITHUB_TOKEN，或写进 ~/.dsh-gh-token')
  process.exit(1)
}

async function api(path, options = {}) {
  const response = await fetch(API + path, {
    method: options.method || 'GET',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'dsh-better-team-publisher',
      ...(options.body ? { 'content-type': 'application/json' } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  })
  const text = await response.text()
  let data
  try { data = text ? JSON.parse(text) : {} } catch { data = { raw: text } }
  if (!response.ok) {
    const message = data && data.message ? data.message : text.slice(0, 200)
    const error = new Error(`${options.method || 'GET'} ${path} → ${response.status} ${message}`)
    error.status = response.status
    throw error
  }
  return data
}

/** 要发布的文件：仓库里除 .git / node_modules / tgz 之外的全部。 */
function listFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === '.git' || name === 'node_modules') continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) listFiles(full, out)
    else if (!name.endsWith('.tgz')) out.push(full)
  }
  return out
}

async function main() {
  const me = await api('/user')
  console.log(`token 属于：${me.login}`)

  const files = listFiles(root)
  console.log(`仓库根目录：${root}`)
  console.log(`要提交 ${files.length} 个文件`)

  let repo
  try {
    repo = await api(`/repos/${me.login}/${REPO}`)
    console.log(`仓库已存在：${repo.html_url}`)
  } catch (error) {
    if (error.status !== 404) throw error
    console.log(`仓库不存在，准备创建 ${me.login}/${REPO}`)
    if (APPLY) {
      repo = await api('/user/repos', {
        method: 'POST',
        body: {
          name: REPO,
          description: 'DSH Better Team —— DSH 智能团队的五个补丁',
          private: false,
          has_issues: true,
          has_wiki: false,
          auto_init: false,
        },
      })
      console.log(`已创建：${repo.html_url}`)
    }
  }

  if (!APPLY) {
    console.log('\n（试运行）要写的内容：')
    for (const file of files) console.log(`  ${relative(root, file)}`)
    console.log('\n加 --apply 才会真的写进 GitHub。')
    return
  }

  // 逐个文件 PUT（内容 API）。已存在的先取 sha，才能覆盖。
  let lastCommit = null
  for (const file of files) {
    const path = relative(root, file).replace(/\\/g, '/')
    const content = readFileSync(file).toString('base64')
    let body = { message: `add ${path}`, content }
    try {
      const existing = await api(`/repos/${me.login}/${REPO}/contents/${encodeURIComponent(path)}`)
      if (existing && existing.sha) body = { ...body, sha: existing.sha, message: `update ${path}` }
    } catch (error) {
      if (error.status !== 404) throw error
    }
    const result = await api(`/repos/${me.login}/${REPO}/contents/${encodeURIComponent(path)}`, {
      method: 'PUT',
      body,
    })
    lastCommit = result.commit && result.commit.sha ? result.commit.sha : lastCommit
    console.log(`  ✓ ${path}`)
  }

  // 市场索引要的是"固定提交"：把最后一个提交号记下来。
  console.log(`\n最新提交：${lastCommit || '（无）'}`)
  console.log(`仓库地址：https://github.com/${me.login}/${REPO}`)
  console.log('\n把下面这行写进 market/index.json 的 source.commit：')
  console.log(`  ${lastCommit}`)
}

main().catch((error) => {
  console.error('\n失败：', error.message)
  if (error.status === 401) console.error('token 无效或权限不足（需要 repo 权限）')
  if (error.status === 403) console.error('被限流或没有权限；稍等再试')
  process.exit(1)
})
