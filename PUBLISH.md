# 发布 DSH Better Team

> **这份是什么**：把 `dsh-better-team` 从本地目录变成一个别人能装到的插件——按三条路给出可照抄的命令。
> **写给谁**：本机的主人（你自己），以及以后要复现这次发布的人。
> **和哪几份配套**：功能与配置看 `README.md`；市场索引在 `market/index.json`。

## 已发布（2026-12-14）

| 东西 | 地址 |
|---|---|
| 仓库 | https://github.com/xyh892/dsh-better-team |
| npm | https://www.npmjs.com/package/dsh-better-team （安装：填 `dsh-better-team`） |
| Release | https://github.com/xyh892/dsh-better-team/releases/tag/v1.1.1 |
| 安装包（.tgz） | https://github.com/xyh892/dsh-better-team/releases/download/v1.1.1/dsh-better-team-1.1.1.tgz |
| 市场索引（加进「发现 → 管理索引源」） | https://raw.githubusercontent.com/xyh892/dsh-better-team/main/market/index.json |
| 索引里固定的提交 | `e9489f1222be9de7f02839553aa482050a66f2a8` |

发布方式：这台机器连不上 `github.com:443`（git push 用不了），所以全部走 `api.github.com`
（建仓库、逐文件提交、建 release、传附件），脚本见 `scripts/publish-github.mjs`。

## 先说结论：卡在哪一步

| 步骤 | 现在能不能做 | 说明 |
|---|---|---|
| 包本身（代码 / 清单 / 图标 / 语言包 / 详情页） | ✅ 已完成 | 见本目录 |
| 打包成可发布 tarball（`npm pack`） | ✅ 已完成 | `dsh-better-team-1.0.0.tgz` |
| 市场索引 `market/index.json` + 自查脚本 | ✅ 已完成 | `node market/check-market.mjs` |
| 包名是否被占用 | ✅ 已查 | `npm view dsh-better-team` 返回 404，名字**可用** |
| `npm publish` | ❌ **卡住** | 本机没有 npm 登录（`npm whoami` → `ENEEDAUTH`） |
| 推到 GitHub | ❌ **卡住** | 本机没有 `gh`，也没有配置远端仓库 |
| 本地安装验证 | ✅ 已完成 | 装进 `desktop` profile，回报 `application: applied`，插件行 `fiberPhase: active` |
| tarball 安装验证 | ✅ 已完成 | 在空目录里 `npm install dsh-better-team-1.0.0.tgz`，16 个文件齐全，`import('dsh-better-team')` 正常解析出 `apply` |
| 本地 git 仓库 + v1.0.0 标签 | ✅ 已完成 | 提交 `00ec491`，`git tag v1.0.0`；**还差一个远端** |

也就是说：**代码这一侧已经做完，剩下的两步都要你的账号凭证**。下面是照抄即可的命令。

---

## 路线 A（推荐）：发到 npm

```bash
# 1. 登录（浏览器会弹出，用你自己的 npm 账号）
npm login

# 2. 进包目录，先干跑一遍看清单对不对（不发布）
cd /d/探索/dsh-better-team
npm publish --dry-run

# 3. 真发布
npm publish --access public

# 4. 验收：能查到版本号才算成功
npm view dsh-better-team version
```

装的时候：

桌面版在 **插件 → 添加插件** 里填 `dsh-better-team` 即可；
Web/CLI 版用 `dsh plugin --profile web add dsh-better-team`。

> 为什么不用 `--access public` 也行：`dsh-better-team` 不是 scoped 包，默认就是 public；写上只是明确。

## 路线 B：发到 GitHub + 自带市场索引

市场（Discover 页）只读**格式 1 的 JSON 索引**，不抓网页。所以"上架"= 把索引放到一个稳定 URL，用户添加这个 URL。

```bash
cd /d/探索/dsh-better-team

git init
git add -A
git commit -m "feat: DSH Better Team 1.0.0 —— 修补智能团队四处缺口"
git tag v1.0.0

# 先在 GitHub 上建好空仓库 dsh-better-team，再
git remote add origin https://github.com/<你的用户名>/dsh-better-team.git
git push -u origin main --tags
```

拿到发布提交后，把 `market/index.json` 里的 `repository` 改成你的地址；**如果用 git 源安装**，
还要把 `source` 换成固定提交：

> 不想手改就用生成器（会自动带上版本、提交号和时间戳）：
>
> ```bash
> node market/build-index.mjs --type git \
>   --url https://github.com/<你的用户名>/dsh-better-team \
>   --commit <40 位小写提交号> --path . \
>   --homepage https://github.com/<你的用户名>/dsh-better-team
> node market/check-market.mjs
> ```
>
> 走 npm 的话更简单：`node market/build-index.mjs --type npm --homepage <仓库地址>`。

```json
"source": {
  "type": "git",
  "url": "https://github.com/<你的用户名>/dsh-better-team",
  "commit": "<40 位小写提交号>",
  "path": "."
}
```

然后把 `market/` 目录（`index.json` + `icon.svg`）推到仓库，索引地址就是：

```
https://raw.githubusercontent.com/<你的用户名>/dsh-better-team/main/market/index.json
```

在 **插件 → 发现 → 管理索引源** 里添加这个地址，就能搜到并一键安装。

## 路线 C：只给本机/同事用（最简单）

不发布也能装：

桌面版在 **插件 → 添加插件** 里填 `/d/探索/dsh-better-team` 这个绝对路径；
Web 版用 `dsh plugin --profile web add /d/探索/dsh-better-team`。

或者 **插件 → 添加插件 → 选择本地目录**。

---

## 发布前检查清单

- [ ] `npm test` 全绿（四个模块的单元测试）
- [ ] `node market/check-market.mjs` 通过
- [ ] `node --check lib/index.js` 通过
- [ ] 已确认 `README.md` 里「必须卸掉旧的四个插件」那段还在（这是最容易踩的坑）
- [ ] `package.json` 的 `version` 已按语义化递增
- [ ] `engines.dsh` 与目标用户运行的 DSH 版本匹配（本包按 `0.3.0-rc.1` 写）
- [ ] 打包清单里没有多余文件：`npm pack --dry-run` 看 `files`

## 想让更多人看到（可选）

1. **官方仓库提 issue/PR**：建议把索引收进默认列表 —— `github.com/deepseek-ai/deepseek-harness`。
2. **社区目录**：`dshbase.com`、`dshbazaar.io`、`findharness.com` 这类站点都接受收录申请。
3. **npm 关键词**：`package.json` 已带 `dsh`、`dsh-plugin` 等关键词，方便按关键词被发现。

## 这次发布已完成的部分（可复核）

```bash
# 包名可用性（返回 404 即表示没人占用）
npm view dsh-better-team version

# 索引自查（本包自带脚本）
node /d/探索/dsh-better-team/market/check-market.mjs

# 全部测试
cd /d/探索/dsh-better-team && npm test

# 本地仓库与标签
cd /d/探索/dsh-better-team && git log --oneline -1 && git tag -l

# 发布物
ls -la /d/探索/dsh-better-team-1.0.0.tgz
```

当前结果：

```
npm view  → 404（名字可用）
索引自查  → 索引校验通过：1 个插件，格式 1
npm test  → 5 个测试文件全绿
git       → 00ec491 feat: DSH Better Team 1.0.0 …  v1.0.0
tarball   → dsh-better-team-1.0.0.tgz（46 KB，16 个文件）
```
