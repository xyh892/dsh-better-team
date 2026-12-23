/**
 * 把 dsh-better-team 发布到 GitHub（一次提交 + 标签 + Release + tgz 附件）。
 *
 * 为什么不用 git push：本机 github.com:443 可能连不上，但 api.github.com / uploads.github.com 可用。
 * 所以走 GitHub REST API（Git Data API 建一棵完整 tree，再建一个 commit，更新 main）。
 *
 * 凭证（自动解析，不写盘、不打印）：
 *   --token 参数 → 环境变量 GITHUB_TOKEN → ~/.dsh-gh-token → 本机 GitHub CLI 的钥匙串登录态
 *   `gh auth token --hostname github.com`。
 * 也就是说：只要本机 `gh auth status` 显示已登录，这个脚本就能直接发布，不需要再手工贴 token。
 *
 * 用法：
 *   node scripts/publish-github.mjs                 # 干跑：看会提交哪些文件、tag/Release 计划
 *   node scripts/publish-github.mjs --apply         # 真发布（默认 repo=dsh-better-team，tag=v<package.version>）
 *   node scripts/publish-github.mjs --apply --main-only  # 只更新 main；不动已有 tag / Release / 附件（发版后的文档修正用）
 *   node scripts/publish-github.mjs --apply --tag v1.1.2 --asset D:/探索/dsh-better-team-1.1.2.tgz
 */
import { readFileSync, statSync, readdirSync, existsSync } from 'node:fs'
import { join, relative, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { execFileSync } from 'node:child_process'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const API = 'https://api.github.com'

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
const APPLY = process.argv.includes('--apply')
const MAIN_ONLY = process.argv.includes('--main-only')
const REPO = arg('repo', 'dsh-better-team')
const TAG = arg('tag', `v${pkg.version}`)
const ASSET = arg('asset', join(dirname(root), `${pkg.name}-${pkg.version}.tgz`))
const RELEASE_TITLE = `${pkg.name} ${TAG} — DeepSeek Harness (DSH) Agent Teams enhancement plugin`

function ghKeyringToken() {
  try {
    const out = execFileSync('gh', ['auth', 'token', '--hostname', 'github.com'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10000,
      windowsHide: true,
    }).trim()
    return out || ''
  } catch {
    return ''
  }
}

function resolveToken() {
  if (arg('token', '')) return { token: arg('token', ''), from: '--token' }
  if (process.env.GITHUB_TOKEN) return { token: process.env.GITHUB_TOKEN, from: 'GITHUB_TOKEN' }
  try {
    const saved = readFileSync(join(homedir(), '.dsh-gh-token'), 'utf8').trim()
    if (saved) return { token: saved, from: '~/.dsh-gh-token' }
  } catch {}
  const gh = ghKeyringToken()
  if (gh) return { token: gh, from: 'gh auth token（系统钥匙串登录态）' }
  return { token: '', from: 'none' }
}

const CRED = resolveToken()
const TOKEN = CRED.token
if (!TOKEN) {
  console.error('缺少 token：用 --token、GITHUB_TOKEN、~/.dsh-gh-token，或先用 GitHub CLI 登录（gh auth login）。')
  process.exit(1)
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

async function api(path, options = {}) {
  const url = path.startsWith('http') ? path : API + path
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await fetch(url, {
      method: options.method || 'GET',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'dsh-better-team-publisher',
        ...(options.body && !(options.body instanceof Buffer) && typeof options.body !== 'string'
          ? { 'content-type': 'application/json' }
          : {}),
        ...(options.headers || {}),
      },
      body: options.body === undefined
        ? undefined
        : Buffer.isBuffer(options.body)
          ? options.body
          : typeof options.body === 'string'
            ? options.body
            : JSON.stringify(options.body),
    })
    const text = await response.text()
    let data
    try { data = text ? JSON.parse(text) : {} } catch { data = { raw: text } }
    if (response.ok) return data
    // 暂时性 5xx/限流：有限重试；401/403 权限问题不盲目重试太多次。
    if ((response.status >= 500 || response.status === 429) && attempt < 3) {
      await sleep(800 * attempt)
      continue
    }
    const message = data && data.message ? data.message : text.slice(0, 200)
    const error = new Error(`${options.method || 'GET'} ${url} → ${response.status} ${message}`)
    error.status = response.status
    throw error
  }
  throw new Error('unreachable')
}

/** 要发布的文件：仓库里除 .git / node_modules / tgz 之外的全部（与仓库历史做法一致）。 */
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

/** 取 CHANGELOG 里当前版本的变更作为 Release 说明。 */
function releaseNotes() {
  try {
    const lines = readFileSync(join(root, 'CHANGELOG.md'), 'utf8').split(/\r?\n/)
    const start = lines.findIndex((line) => line.startsWith(`## ${pkg.version}`))
    if (start < 0) return `Release ${TAG}`
    const out = []
    for (let i = start + 1; i < lines.length; i += 1) {
      if (lines[i].startsWith('## ')) break
      out.push(lines[i])
    }
    return out.join('\n').trim() || `Release ${TAG}`
  } catch {
    return `Release ${TAG}`
  }
}

async function uploadAsset(release, assetPath) {
  const name = basename(assetPath)
  const bytes = readFileSync(assetPath)
  // 同名附件已存在：先删旧的重传，保证重复执行也能成功。
  const existing = await api(`${release.url}/assets?per_page=100`)
  for (const item of existing || []) {
    if (item && item.name === name) {
      console.log(`  删除旧附件 ${name}（id=${item.id}）`)
      // release.url 形如 https://api.github.com/repos/<owner>/<repo>/releases/<id>；
      // 删除附件的正确路径是 /repos/<owner>/<repo>/releases/assets/<asset_id>。
      const repoApi = String(release.url || '').replace(/\/releases\/[^/]+$/, '')
      if (!repoApi) throw new Error('Release 缺少 url，无法定位附件')
      await api(`${repoApi}/releases/assets/${item.id}`, { method: 'DELETE' })
    }
  }
  const uploadUrl = String(release.upload_url || '').replace(/\{.*$/, '')
  if (!uploadUrl) throw new Error('Release 没有 upload_url')
  const sep = uploadUrl.includes('?') ? '&' : '?'
  return api(`${uploadUrl}${sep}name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/gzip', 'content-length': String(bytes.length) },
    body: bytes,
  })
}

async function main() {
  console.log(`凭证来源：${CRED.from}`)
  const me = await api('/user')
  console.log(`token 属于：${me.login}`)

  const files = listFiles(root)
  console.log(`仓库根目录：${root}`)
  console.log(`要提交 ${files.length} 个文件；目标 tag：${TAG}；版本：${pkg.version}`)
  for (const file of files) console.log(`  - ${relative(root, file).replace(/\\/g, '/')}`)
  console.log(`Release 附件：${existsSync(ASSET) ? ASSET : '（未找到，将不传附件）'}`)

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
    console.log('\n（试运行）加 --apply 才会真的写进 GitHub：建 tree → 建 commit → 更新 main → 打 tag → 建/更新 Release → 传附件。'
      + (MAIN_ONLY ? '（--main-only：只更新 main，不碰 tag/Release）' : ''))
    return
  }

  // 1) 读取远端当前 main 作为父提交（保留远端历史，不另起孤儿分支）。
  let baseCommitSha = null
  let baseTreeSha = null
  try {
    const ref = await api(`/repos/${me.login}/${REPO}/git/ref/heads/${repo.default_branch || 'main'}`)
    baseCommitSha = ref.object.sha
    const commit = await api(`/repos/${me.login}/${REPO}/git/commits/${baseCommitSha}`)
    baseTreeSha = commit.tree.sha
    console.log(`远端当前 main：${baseCommitSha}`)
  } catch (error) {
    if (error.status !== 404 && error.status !== 409) throw error
    console.log('远端还是空仓库，将创建首个提交。')
  }

  // 2) 用本地全部文件建一棵完整 tree。
  //    文本文件可以 inline content；二进制（PNG 等）必须先走 /git/blobs 的 base64，
  //    否则按 UTF-8 读取会把 0x89 等非法序列替换成 U+FFFD，提交进 Git 的图片就坏了。
  const tree = []
  for (const file of files) {
    const path = relative(root, file).replace(/\\/g, '/')
    const bytes = readFileSync(file)
    const binary = bytes.includes(0) || !Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes)
    if (binary) {
      const blob = await api(`/repos/${me.login}/${REPO}/git/blobs`, {
        method: 'POST',
        body: { content: bytes.toString('base64'), encoding: 'base64' },
      })
      tree.push({ path, mode: '100644', type: 'blob', sha: blob.sha })
      console.log(`  binary blob ${path} → ${blob.sha.slice(0, 12)}`)
    } else {
      tree.push({ path, mode: '100644', type: 'blob', content: bytes.toString('utf8') })
    }
  }
  const createdTree = await api(`/repos/${me.login}/${REPO}/git/trees`, {
    method: 'POST',
    body: { tree },
  })
  console.log(`已建 tree：${createdTree.sha}`)

  // 3) 内容没变且 tag/release 已存在时也允许继续（幂等重跑：只刷新 release/附件）。
  let commitSha = baseCommitSha
  if (!baseTreeSha || baseTreeSha !== createdTree.sha) {
    const createdCommit = await api(`/repos/${me.login}/${REPO}/git/commits`, {
      method: 'POST',
      body: {
        message: `release: ${TAG}（dsh-better-team ${pkg.version}）\n\n${releaseNotes().split('\n')[0] || ''}`.trim(),
        tree: createdTree.sha,
        parents: baseCommitSha ? [baseCommitSha] : [],
      },
    })
    commitSha = createdCommit.sha
    if (baseCommitSha) {
      await api(`/repos/${me.login}/${REPO}/git/refs/heads/${repo.default_branch || 'main'}`, {
        method: 'PATCH',
        body: { sha: commitSha, force: false },
      })
    } else {
      await api(`/repos/${me.login}/${REPO}/git/refs`, {
        method: 'POST',
        body: { ref: `refs/heads/${repo.default_branch || 'main'}`, sha: commitSha },
      })
    }
    console.log(`已更新 main → ${commitSha}`)
  } else {
    console.log('远端内容已与本地完全一致，跳过新提交。')
  }

  if (MAIN_ONLY) {
    console.log(`--main-only：已确保 main 指向本地内容（${commitSha}）；保留 ${TAG} 的 tag / Release / 附件不动。`)
    return
  }

  // 4) 标签：轻量 tag 指向新 commit；已存在则强制更新到本次提交。
  let tagExists = false
  try {
    const existingTag = await api(`/repos/${me.login}/${REPO}/git/ref/tags/${encodeURIComponent(TAG)}`)
    tagExists = true
    if (existingTag.object && existingTag.object.sha !== commitSha) {
      await api(`/repos/${me.login}/${REPO}/git/refs/tags/${encodeURIComponent(TAG)}`, {
        method: 'PATCH',
        body: { sha: commitSha, force: true },
      })
      console.log(`已移动已有 tag ${TAG} → ${commitSha}`)
    } else {
      console.log(`tag ${TAG} 已指向 ${commitSha}`)
    }
  } catch (error) {
    if (error.status !== 404) throw error
  }
  if (!tagExists) {
    await api(`/repos/${me.login}/${REPO}/git/refs`, {
      method: 'POST',
      body: { ref: `refs/tags/${TAG}`, sha: commitSha },
    })
    console.log(`已创建 tag ${TAG} → ${commitSha}`)
  }

  // 5) Release：存在则更新说明，不存在则创建。
  let release
  try {
    release = await api(`/repos/${me.login}/${REPO}/releases/tags/${encodeURIComponent(TAG)}`)
    release = await api(`/repos/${me.login}/${REPO}/releases/${release.id}`, {
      method: 'PATCH',
      body: { name: RELEASE_TITLE, body: releaseNotes(), draft: false, prerelease: false },
    })
    console.log(`已更新 Release：${release.html_url}`)
  } catch (error) {
    if (error.status !== 404) throw error
    release = await api(`/repos/${me.login}/${REPO}/releases`, {
      method: 'POST',
      body: {
        tag_name: TAG,
        target_commitish: commitSha,
        name: RELEASE_TITLE,
        body: releaseNotes(),
        draft: false,
        prerelease: false,
      },
    })
    console.log(`已创建 Release：${release.html_url}`)
  }

  // 6) 上传 tgz 附件。
  if (existsSync(ASSET)) {
    const uploaded = await uploadAsset(release, ASSET)
    console.log(`已上传附件：${uploaded.name}（${uploaded.size} B）${uploaded.browser_download_url || ''}`)
  } else {
    console.log(`未找到安装包 ${ASSET}，跳过附件上传。`)
  }

  console.log('\n完成：')
  console.log(`  仓库：https://github.com/${me.login}/${REPO}`)
  console.log(`  提交：${commitSha}`)
  console.log(`  Tag ：${TAG}`)
  console.log(`  Release：${release.html_url}`)
}

main().catch((error) => {
  console.error('\n失败：', error.message)
  if (error.status === 401) console.error('token 无效或权限不足（需要 repo 权限）')
  if (error.status === 403) console.error('被限流或没有权限；稍等再试')
  process.exit(1)
})
