# 发布 DSH Better Team

> 这份是什么：发布状态与一条命令发布的方法。写给本机主人与以后维护的人；功能说明看 [README.md](README.md)，变更看 [CHANGELOG.md](CHANGELOG.md)。

## 当前状态（2026-12-23）

| 版本 / 渠道 | 状态 | 说明 |
|---|---|---|
| GitHub `v1.1.2` | **已发布** | main、tag、Release、安装包 tgz 附件均已上线；发布提交见 GitHub main HEAD。2026-12-23 为同步 README/说明/包元数据/PNG 预览与发布脚本修复，tag 与 Release 附件随文档级更新多次刷新；`lib/` 与 `test/` 运行代码未变。 |
| GitHub `v1.1.1` | 已发布（旧版） | Release 仍保留。 |
| npm `1.1.1` | 已发布（旧版，`latest`） | npm `1.1.2` 尚未上传：本机 `~/.npmrc` 的 npm token 被 registry 拒绝（`npm whoami` 401，需维护者重新登录 npm 后执行 `npm publish`）。GitHub 发布不依赖 npm。 |
| 市场索引 raw（main） | 在线，仍指向 npm 1.1.1 | 等 npm 真正有 1.1.2 后再重建索引，避免指向不存在的 npm 版本。 |
| GitHub Pages 产品页 | 在线（built） | <https://xyh892.github.io/dsh-better-team/> ，源码在 `docs/index.html` + `docs/preview.svg`，由 main `/docs` 发布。 |

| 东西 | 地址 |
|---|---|
| 仓库 | https://github.com/xyh892/dsh-better-team |
| npm | https://www.npmjs.com/package/dsh-better-team （当前 1.1.1） |
| Release v1.1.2 | https://github.com/xyh892/dsh-better-team/releases/tag/v1.1.2 |
| 安装包 v1.1.2 | https://github.com/xyh892/dsh-better-team/releases/download/v1.1.2/dsh-better-team-1.1.2.tgz |
| Release v1.1.1（旧） | https://github.com/xyh892/dsh-better-team/releases/tag/v1.1.1 |
| 市场索引 | https://raw.githubusercontent.com/xyh892/dsh-better-team/main/market/index.json |
| 产品页 | https://xyh892.github.io/dsh-better-team/ |
| 官方社区展示帖 | https://github.com/deepseek-ai/deepseek-harness/discussions/16402 |
| awesome-dsh-plugin 收录 PR | https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/25895 |
| dshbase 收录 issue | https://github.com/ylwl1997/dshbase/issues/380 |
| dsh-plugin.org 收录 issue | https://github.com/dshplugin/dsh-plugin-hub/issues/1269 |
| dsh.so 提交 | 已通过官方 Submit 页面提交，后台待审；无公开可催入口 |

本机 `desktop` profile 用 `link:D:/探索/dsh-better-team` 直接加载本地源码；**本机修复不需要等 npm 发布**。

## GitHub 发布：以后就一条命令，不再管 token

```bash
cd /d/探索/dsh-better-team
npm run publish:github
```

这条命令调用 `scripts/publish-github.mjs --apply`，它会：

1. **自动拿凭证**：依次尝试 `--token` → `GITHUB_TOKEN` → `~/.dsh-gh-token` → **本机 GitHub CLI 的钥匙串登录态**（`gh auth token --hostname github.com`）。token 只在内存中使用，不打印、不写文件。
2. 本机 `github.com:443` 访问不稳定，所以**不走 `git push`**，而是走能通的 `api.github.com`：用 Git Data API 把本地全部文件建成一棵完整 tree → 建一个以远端 main 当前 HEAD 为父的提交 → 快进更新 `main`。
3. 创建/移动 tag `v<package.version>`（默认 `v1.1.2`）。
4. 创建或更新同名 Release，说明取 `CHANGELOG.md` 中当前版本一节。
5. 找到/上传 `../dsh-better-team-<version>.tgz`（同目录上一级，即 `D:\探索\dsh-better-team-1.1.2.tgz`）为 Release 附件；同名旧附件会先删再传，所以**可以重复执行**（幂等）。
6. 同一份本地内容会得到同一棵 tree；如果远端内容已一致，只刷新 tag/Release/附件，不制造空提交。

先看要做什么而不写远端：`node scripts/publish-github.mjs`（干跑）。

> 为什么凭证能持久：登录态由官方 GitHub CLI 存在 Windows 钥匙串里（`gh auth status` 显示 `account xyh892 (keyring)`，scope 含 `repo`）。官方 DSH 的 `@deepseek-ai/dsh-experimental-forge-github` 也是通过宿主上的 `gh` CLI 读 GitHub。只要钥匙串登录还在，发布脚本就能用；不需要用户重新贴 token。若将来 gh 登录真的过期，只需 `gh auth login` 一次，脚本不用改。

### 备选：本机 Git 能连上 github.com:443 时

```bash
git push origin main --tags
```

但本机 `github.com:443` 实测超时，所以**首选上面的 `npm run publish:github`（API 路径）**。本机仓库当前没有配置 git remote，是为了避免误用会超时的 git push；远端内容由 API 脚本保持同步。

## npm 发布 1.1.2（待 npm 登录恢复后）

```bash
cd /d/探索/dsh-better-team
npm test                       # 8 个测试文件全部 PASS（含 v112-regressions 18 条）
npm pack --dry-run             # 看打包清单（当前 27 个文件，含 CHANGELOG、docs 产品页与 PNG 社交预览）
npm login                      # 目前 ~/.npmrc token 401，需要重新登录维护者 npm 账号
npm publish --access public    # 发布 1.1.2
npm view dsh-better-team version   # 应返回 1.1.2
```

npm 真正有 1.1.2 后重建并提交市场索引（当前索引 1.1.1 仍合法；在 npm 仍为 1.1.1 期间需显式 `--version 1.1.1`，否则生成器会误写成未发布的 1.1.2）：

```bash
# npm 仍 1.1.1 时：
node market/build-index.mjs --type npm --version 1.1.1 --timestamp 1797179937 --homepage https://github.com/xyh892/dsh-better-team
# npm 真正发布 1.1.2 后去掉 --version/--timestamp 覆盖即可用 package.json 版本
node market/check-market.mjs
# 然后把 market/index.json 的改动提交到本地并运行 npm run publish:github 同步到远端
```

## 本地本机配置说明（不是 npm 包默认）

- 新包默认：`reviveRoot:false`、`fallback:[]`、`excludeSessions:[]`、`logFile:''`（安全默认，不替用户选模型）。
- 本机个人配置在 `D:\dsh\profiles\desktop\cordis.patch.yml` 的 `id: better-team` 覆盖 + `D:\dsh\storages\better-team\settings.json`：恢复旧的 `reviveRoot:true`、三档旧备用链、旧排除会话 `session-f8d4917e`、专用日志。改动前备份在 `D:\dsh\local-backups\desktop-pre-better-team-v112-20261220-094801\`。
- 旧的 `dead-revive / cascade-stop / team-supervisor / model-hotswap` 保持关闭，本机 profile 已对四个 id `disabled: true`。
- `engines.dsh: "^0.3.0-rc.1"` 接受 `0.3.0-rc.3` 与 `0.3.0-rc.4`；rc.4 只做 semver/代码静态核对，尚未在 rc.4 实跑。
