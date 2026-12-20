# 发布 DSH Better Team

> 这份是什么：发布状态与照抄可用的发布步骤。写给本机主人与以后维护的人；功能说明看 [README.md](README.md)，变更看 [CHANGELOG.md](CHANGELOG.md)。

## 当前状态（2026-12-20）

| 版本 | 状态 | 说明 |
|---|---|---|
| `1.1.1` | **已发布** | GitHub main 与本地旧 HEAD `cc83f7a` 内容一致；npm `latest` 仍是 `1.1.1`；Release v1.1.1 与市场索引在线。 |
| `1.1.2` | **本地已修复并打包；尚未上传 npm / GitHub** | 修复审计发现的 revive/reroute/guard/闸门/stopTree 缺陷并补 18 条回归测试。本机无有效 npm 凭证（`npm whoami` 401），也无可用的 GitHub token 文件；需要维护者登录后执行下面步骤。 |

已发布地址（1.1.1 仍在线）：

| 东西 | 地址 |
|---|---|
| 仓库 | https://github.com/xyh892/dsh-better-team |
| npm | https://www.npmjs.com/package/dsh-better-team （安装：填 `dsh-better-team`） |
| Release v1.1.1 | https://github.com/xyh892/dsh-better-team/releases/tag/v1.1.1 |
| 安装包 1.1.1 | https://github.com/xyh892/dsh-better-team/releases/download/v1.1.1/dsh-better-team-1.1.1.tgz |
| 市场索引 | https://raw.githubusercontent.com/xyh892/dsh-better-team/main/market/index.json |

本机 `desktop` profile 用 `link:D:/探索/dsh-better-team` 直接加载本地源码；**本机修复不需要等 npm 发布**，但需要重启 DSH（或确认 HMR 已重载插件）才会加载新代码。

## 发布 1.1.2 的步骤

### 1. 发布前检查（本地已完成）

```bash
cd /d/探索/dsh-better-team
npm test                       # 8 个测试文件全部 PASS（含 v112-regressions 18 条）
node market/check-market.mjs   # 市场索引格式自查
npm pack --dry-run             # 看打包清单：lib、locale、docs、README、CHANGELOG、PUBLISH、cordis.patch.yml、icon
```

### 2. npm

```bash
npm login                      # 浏览器登录维护者自己的 npm 账号
npm publish --access public    # 发布 1.1.2
npm view dsh-better-team version   # 应返回 1.1.2
```

### 3. GitHub

本机 `github.com:443` 曾连不上；若 `git push` 不通，用仓库自带的 `scripts/publish-github.mjs`（走 api.github.com）或手动在 GitHub 更新 `main` 并打 `v1.1.2` 标签、创建 Release 上传 `dsh-better-team-1.1.2.tgz`：

```bash
# 可选：先配置 git remote / token 后常规推送
git push origin main --tags
# 或旧脚本（需要 ~/.dsh-gh-token 或 GITHUB_TOKEN）
node scripts/publish-github.mjs --apply
```

### 4. 市场索引

npm 真正有 1.1.2 后再重新生成索引（`versions` 里应含 1.1.2；不要提前把不存在的 npm 版本写进索引）：

```bash
node market/build-index.mjs --type npm --homepage https://github.com/xyh892/dsh-better-team
node market/check-market.mjs
```

然后把 `market/index.json` 推到 GitHub `main`。市场若已缓存旧索引，等刷新或重新添加索引源。

## 已知注意点

- 桌面版插件管理由应用持有，Web/CLI 安装用 `dsh plugin --profile web add dsh-better-team`；桌面版在插件页安装。
- 若同时装过旧的 `dead-revive / cascade-stop / team-supervisor / model-hotswap`，请保持它们关闭；本机 profile 已对四个 id `disabled: true`。
- `engines.dsh: "^0.3.0-rc.1"` 接受 `0.3.0-rc.3` 与 `0.3.0-rc.4`；rc.4 只做 semver/代码静态核对，尚未在 rc.4 实跑。
- 新包默认 `reviveRoot:false`、`fallback:[]`、`excludeSessions:[]`、`logFile:''` 是安全默认；本机按旧配置意图单独覆盖，不要把这些个人值写死进 npm 包的默认值。
