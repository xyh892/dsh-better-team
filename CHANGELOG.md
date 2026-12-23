# 变更记录

## 1.1.2（2026-12-20）

**DSH Better Team v1.1.2** is an MIT-licensed community enhancement plugin for **DeepSeek Harness (DSH) Agent Teams**: cascade stop for the whole subagent tree, parent-turn waiting and failure reminders, failed-member revival, quota/429 rate-limit fallback with auto-resume, stuck-task rescue, and a global request gate. It is not an official DeepSeek plugin and does not modify official packages.

**Install (DSH Desktop):** Plugins → Add plugin → `https://github.com/xyh892/dsh-better-team` (v1.1.2) or the [v1.1.2 release tarball](https://github.com/xyh892/dsh-better-team/releases/download/v1.1.2/dsh-better-team-1.1.2.tgz). **Docs:** [README](https://github.com/xyh892/dsh-better-team#readme) · **npm:** `dsh-better-team` (registry currently 1.1.1; v1.1.2 is on GitHub first).

**保留原有五类增强，修复审计发现的自身缺陷；本版不改变官方包，也不需要放宽版本范围。**

### revive 死成员复活

- **停止就是停止**：用户停止父/根会话时，撤销整棵子树（含孙辈、包括已失败并排队冷却的成员）的待复活定时器并打终止标记；之后该子树的新失败不再自动复活。
- 失败分类改为优先读 DSH 0.3 结构化错误码（`LlmError.code` / `failure.code`、`failure.status`）：`RATE_LIMIT/TIMEOUT/TRANSPORT/SERVER/STREAM_CLOSED/EMPTY_RESPONSE` 等可救；`QUOTA/ACCOUNT_QUOTA/AUTH/INVALID_CREDENTIAL` 等不救；`QUOTA + rate limit 文案` 不再误判为软失败。明确的“用量上限 2056/余额不足”等硬文案仍优先。
- 每次复活都通知父（原来同一子第二次复活因去重不再通知）。
- 全局闸门改为**硬上限**：排队超过 `gateMaxWaitMs` 只告警，不再无槽放行；请求 `AbortSignal` 取消时立刻离开队列、不调用下游；交接槽位前再次检查取消，不泄漏槽。

### reroute 额度换模型

- 每棵树独立状态；按**原始链**顺序、已尝试位置前进：两格链能用到第二格，三格链不再跳格或提前“走到底”。
- 同树切换串行 + `switchCooldownMs`（默认 1500ms）防抖：并发额度/限流失败不会在一个 tick 内把整条链烧穿；窗口内到达的失败登记后在新路由上续跑。
- 目标先 `resolveCallConfig` 校验，不可用跳过并试下一格；只有成功切到才记作当前备用路由。
- 新增 `autoResume`（默认开）：切完自动把触发失败的那个根/子智能体用新模型续跑——在线 idle 的 `followup`，已回收的子代理先登记再冷恢复、在 `subagent/start` 瞬间换模型。
- 页面保存空数组 `[]` = 明确关闭，不再回落到 `cordis.patch.yml` 的 `fallback`；页面再保存时保留 `reasoningEffort`。

### guard 父回合等待 / 失败提醒 / 心跳

- `aborted`（用户主动停止）不再当失败提醒父重做；失败提醒文案改为中性，按官方停止原因说明，不再默认归因为额度/限流。
- 每个新失败有独立提醒预算（默认每个最多 2 次）；旧失败已提醒满不再重复列出，也不会耗尽同一 root 之后新失败的预算。
- 失败提醒覆盖整棵子树的孙辈（沿创建关系归属到根），不只直接子级。
- 信号已中止的 `turn-stopping` 不 steer；等待只挂一个 abort 监听；`maxHoldMs: 0` 真正表示不限时；去掉 600 轮约 2 分钟的提前放行；超时按真实等待时间记日志。
- 心跳自动停（opt-in）改用 `agent.cancel({kind:'user'})` 清空排队输入，避免 `interrupt` 保留收件箱把刚停的子代理又唤醒。

### stopTree 停止级联

- 除 `running` 后代外，已 idle 但收件箱仍有排队输入的子孙也一并取消并清队列。
- 只对 `user` / `parent` 原因的回合中止级联；内部 `hook` 中止与 `disposed` 收尾不扩大范围。

### 测试与其它

- 新增 `test/v112-regressions.mjs`（18 条回归：分类、停止后不复活、重复通知、链推进、并发防抖、坏目标跳过、空数组关闭、在线/冷恢复续跑、停止后撤销待续跑、闸门取消与硬上限、guard aborted/新预算/孙辈/中止信号、stopTree pending/hook）。
- 修复 bridge `/health` 仍报 `1.0.0` 的问题；本机旧配置意图（备用链、root 自动复活、排除会话、专用日志）由本机配置恢复，不写成新包对所有人的默认值。
- GitHub 发布脚本 `scripts/publish-github.mjs` 重写：自动读取本机 GitHub CLI 钥匙串登录态（`gh auth token`，`gh auth status` 已登录即可，不再需要手贴 token 或旧 `~/.dsh-gh-token`）；走 Git Data API 一次提交完整 tree、更新 main、打 tag、创建/更新 Release 并上传 tgz 附件，支持幂等重跑。`npm run publish:github` 一条命令完成，绕过本机 `github.com:443` 超时。
- 可发现性（2026-12-23 文档/元数据更新）：中英双语、症状导向的 README（安装、对比、FAQ、排障、配置、实测与边界）；扩展 GitHub About/Topics；本地 `package.json` 的 npm keywords/description/repository/homepage/bugs 已更新（npm registry 仍是 1.1.1 的旧元数据，待发布 1.1.2 后生效）；`market/index.json` 描述与关键词更新但仍指向可安装的 npm 1.1.1；新增 GitHub Pages 产品页 <https://xyh892.github.io/dsh-better-team/>。社区展示只保留官方仓库的 Show Your Plugins 帖 [#16402](https://github.com/deepseek-ai/deepseek-harness/discussions/16402)；曾尝试的第三方目录/列表投递已全部撤销，本仓库不再向第三方提交。
- 清单补齐（2026-12-23 后续文档提交）：移除 README 中已失效的第三方收录授权声明，清理 PUBLISH/CHANGELOG 中已撤销的第三方投递链接；新增 `docs/demo.gif`（由真实 rc.3 运行时日志摘录重建的演示 GIF，非录屏/非对照实验），README 与产品页均嵌入；补充产品页 npm 1.1.1 提示与更保守的 429 措辞；`scripts/publish-github.mjs` 增加 `--main-only`（只更新 main，不移动已发布 tag/Release）。
- 版本/资产说明：2026-12-23 为使 Release 说明、README、PNG/GIF 预览、边界清理与 GitHub 仓库内容一致，`v1.1.2` 标签与 Release 附件在发布当天随文档/发布脚本更新做了最后一次文档级同步，之后不再移动 `v1.1.2` 标签或替换其资产；`lib/` 运行代码与 `test/` 自 v1.1.2 首次发布后未改动（功能变更见上）。

## 1.1.1（2026-12-13）

**去掉「自动挑模型」。**

- 之前默认每台电脑自动挑一条备用链，这会让用户在不知情的情况下被切到可能很贵的模型。已删除。
- 现在只有两种来源，都必须由人给出：插件页里勾的，或 `cordis.patch.yml` 里写的 `fallback`。
- 两者都没有 = 额度兜底不启用，失败时只提示「你没选过备用模型」。
- 面板相应简化：没有开关，只有模型清单 + 保存；一个都不勾就是关闭。
- 「自动」只剩一层含义：你勾了 N 个，就按勾选顺序自动依次换。

## 1.1.0（2026-12-13）

**插件页里能选模型了。**

- 新增「选模型」配置页（插件详情页 / 插件行页里都能看到）：列出本机所有 provider 与模型，
  勾选顺序就是备用顺序，保存立刻生效，不用改 `cordis.patch.yml`。
- 选择存在 `$DSH_HOME/storages/better-team/settings.json`，不动用户的 profile 配置。
- 新增两条宿主接口：`GET /api/dsh-better-team/state`（当前选择 + 可用模型）、
  `POST /api/dsh-better-team/save`（保存）、`GET /api/dsh-better-team/health`（存活探针）。

## 1.0.0（2026-12-13）

首个版本。把本机四个修补 DSH 智能团队的插件合并成一个包：

- **stopTree**（原 `cascade-stop`）：按「停止」时级联停掉整棵子智能体树。官方 `session/cancel` 只取消一个会话的当前回合。
- **guard**（原 `team-supervisor`）：父回合等子树完成再收尾；回收已死 owner 占着的团队任务；子 agent 卡死心跳；收尾前提醒父别把失败任务当完成。
- **revive**（原 `dead-revive`）：整轮失败按错误类型分流复活（限流救、额度不救），复活后通知父防止重复派活；全机并发闸门。
- **reroute**（原 `model-hotswap`）：给整棵树换模型、额度耗尽自动走 fallback 链、用新模型把额度死掉的子 agent 拉回来继续跑。

相对四个原插件的差异（只有身份与配置层，判定逻辑不变）：

1. 一个包只有一个总开关，四项能力各有子开关；共用 `logFile` 与 `excludeSessions`。
2. `excludeSessions` 现在对四项能力都生效（原来只有 team-supervisor / model-hotswap 看它）。
3. 插件消息的生产者标识从 `plugin:team-supervisor` / `plugin:dead-revive` 改成 `plugin:better-team`。
4. `logFile` 默认留空（只进宿主日志），不再默认写 `D:/dsh/logs/*.log`。
