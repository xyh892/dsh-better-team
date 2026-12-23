# DSH Better Team

**DeepSeek Harness (DSH) Agent Teams enhancement plugin — 智能体团队增强插件。**
让 DSH 的智能体团队在长任务里**停得干净、等得到结果、失败了能接着做**：一键停止级联整棵子智能体树、父回合等待并核对子任务、限流失败自动复活、额度耗尽时按你选定的备用模型续跑、回收卡住的任务、给全机模型请求加并发闸门。

[![GitHub Release](https://img.shields.io/github/v/release/xyh892/dsh-better-team?label=GitHub%20Release&color=4d6bfe)](https://github.com/xyh892/dsh-better-team/releases)
[![npm](https://img.shields.io/npm/v/dsh-better-team?label=npm&color=cb3837)](https://www.npmjs.com/package/dsh-better-team)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-%5E0.3.0--rc.1-4d6bfe)](package.json)
[![Website](https://img.shields.io/badge/Website-DSH%20Better%20Team-4d6bfe)](https://xyh892.github.io/dsh-better-team/)

[English](#english) · [简体中文](#chinese)

🌐 **Project page / 产品页:** <https://xyh892.github.io/dsh-better-team/>

![DSH Better Team overview: a lead agent connected to its members, a request gate, and a recovery loop](https://raw.githubusercontent.com/xyh892/dsh-better-team/main/docs/preview.svg)

<a id="english"></a>
## English

### What is DSH Better Team?

**DSH Better Team** (`dsh-better-team`) is a third-party, MIT-licensed enhancement plugin for **DeepSeek Harness (DSH) Agent Teams**. It repairs practical failure modes that appear when a lead agent delegates long-running work to subagents: stopping, waiting for results, recovering failed members, handling rate limits or exhausted quota, and releasing stuck team tasks.

It is **not** an official DeepSeek plugin, a new model, or a replacement for DSH Agent Teams. It does not patch official packages. It registers lifecycle hooks and a small settings panel in the DSH plugin system; each capability can be switched off independently and uninstalling the plugin leaves the official runtime intact.

**Best for:** developers running long, multi-step tasks with DSH Agent Teams / subagents who want predictable cancellation, failure recovery, and request throttling. If you only use a single chat session or never enable Agent Teams, you probably do not need it.

### Symptoms it fixes (what people search for)

If your DSH team run has any of these problems, this is the plugin for it:

- **“I pressed Stop, but DSH subagents are still running.”** Official interactive Stop cancels only the current session's turn; descendants keep running. → `stopTree` cascades cancellation to the whole subagent tree.
- **“My lead agent finished before its subagents did.”** The interactive desktop path does not wait for child work. → `guard` holds the root turn until active children finish, then lets it close.
- **“A failed subagent was reported as if the task were complete.”** A child can fail after exhausting retries and disappear from the registry. → `guard` reminds the lead before it delivers a final answer.
- **“A team task is stuck in `in_progress` forever.”** Official Agent Teams does not automatically release a dead owner's tasks. → `guard` periodically releases tasks whose owner is gone.
- **“A rate-limit / 429 killed a whole subagent turn after retries.”** → `revive` classifies DSH 0.3 structured error codes and restarts retryable failed members with backoff.
- **“Quota ran out and the whole tree stopped on the old model.”** → `reroute` switches the tree to your chosen fallback models and resumes the failed agent.
- **“Too many parallel requests cause 429 storms.”** → a global in-flight request gate queues excess calls instead of sending them all at once.
- **“Is a long-running child stuck or just thinking?”** → optional heartbeat reports stalled subagents (report-only by default).

### What it adds

| Capability | What it does | New-install default |
|---|---|---|
| `stopTree` — stop cascade | Stop the root or a parent: running descendants and idle descendants with queued inbox input are cancelled with cause `parent`, clearing their pending queue. Only `user` / `parent` aborts cascade. | On |
| `guard` — parent turn join | Holds the root turn while active children are still running (`maxHoldMs`, default 30 min; `0` = unlimited). User Stop releases the wait immediately. | On |
| `guard` — failure reminder | Before the lead closes, steers it about failed descendants (including grandchildren) so unfinished work is not presented as complete. User-aborted children are not counted as failures. | On (`maxRemindAttempts: 2` per failed child) |
| `guard` — stuck-task rescue & heartbeat | Periodically releases `in_progress` team tasks whose owner is no longer in the live registry; reports subagents with no progress for 30 min. | Rescue on; heartbeat report-only |
| `revive` — failed-member recovery | Retries whole failed subagent turns for transient DSH 0.3 error codes (`RATE_LIMIT`, `TIMEOUT`, `TRANSPORT`, `SERVER`, `STREAM_CLOSED`, `EMPTY_RESPONSE`, …) with exponential backoff. Quota/auth/config hard failures are not retried. Tells the parent every time a member is revived. | On for subagents; root revival off |
| `revive` — global request gate | Limits in-flight model streams across the host (`maxConcurrentRequests`, default 10). It is a hard cap: queued requests wait, abort promptly, and are never released over the limit. | On (set `0` to disable) |
| `reroute` — quota / rate-limit fallback | On `QUOTA` / `ACCOUNT_QUOTA` (or repeated `RATE_LIMIT`), moves the tree to the next fallback model you configured and resumes the failed agent on the new model. Invalid targets are skipped. | On, but `fallback: []` means **inactive until you choose models** |

> **Safety defaults:** the plugin never picks paid models for you. `fallback` is empty on a fresh install; choose models in the plugin settings page or in `cordis.patch.yml`. Root auto-revival is off by default. A deployment can opt into `reviveRoot: true` and set `excludeSessions` as needed.

### Install

**DSH Desktop:** open **Plugins → Add plugin** and use one of:

| What you have | Value |
|---|---|
| npm package name | `dsh-better-team` |
| GitHub repository | `https://github.com/xyh892/dsh-better-team` |
| Release tarball v1.1.2 | `https://github.com/xyh892/dsh-better-team/releases/download/v1.1.2/dsh-better-team-1.1.2.tgz` |
| Local checkout | absolute path of the package directory |

The npm registry currently serves **1.1.1**; GitHub `main` / Release **v1.1.2** is the newest build. For the latest version use the GitHub repository, release tarball, or local checkout. `dsh-better-team@1.1.2` will be published to npm when the maintainer's npm session is refreshed.

**Web / CLI:**

```bash
dsh plugin --profile web add dsh-better-team
```

After installation, open Plugins and confirm **Better Team / 更好的智能团队** is enabled. If you previously used the older standalone plugins `dead-revive`, `cascade-stop`, `team-supervisor`, or `model-hotswap`, disable them first — v1.1.x merges all four capabilities into this single bundle, and duplicates should not run together.

**Choosing fallback models:** open the Better Team plugin page → **“Where to switch when the quota runs out” / “额度用完时，换到哪个模型”** → tick models in the order to try → Save. Selecting **zero** models disables fallback. Saving an empty list explicitly disables any `fallback` in `cordis.patch.yml`.

**Minimal configuration example:**

```yaml
- insert:
    - id: better-team
      name: dsh-better-team
      config:
        enabled: true
        guard:
          holdParentTurn: true
          maxRemindAttempts: 2
        revive:
          reviveSubagent: true
          maxConcurrentRequests: 10
        reroute:
          fallback:
            - provider: your-provider
              model: your-backup-model
```

### Verified on DSH 0.3.0-rc.3

- v1.1.2 loads as an active bundle on DSH Desktop 0.3.0-rc.3 with all four groups `on` and no mount warnings/errors.
- **Real rc.3 sessions:** 5 distinct subagents (depth 1–2) exhausted official request retries with `RATE_LIMIT` / HTTP 429 TPM and then recovered through this plugin; all 5 later reached `completed`. In another rc.3 session, after the root ended `aborted(user)`, five running children ended `aborted(parent)` within 7–10 ms.
- `npm test`: 8 test files pass, including 18 dedicated v1.1.2 regression tests (stop-after-revival, ordered fallback chain, concurrent burst debounce, auto-resume, gate cancellation, guard reminder semantics, and more).
- `engines.dsh` is `^0.3.0-rc.1`. DSH 0.3.0-rc.3 was tested on a real host; 0.3.0-rc.4 is covered by range/static checks, not a full runtime test. Older 0.2.x versions are not supported by v1.1.x.

### FAQ

**Is this an official DeepSeek plugin?** No. It is an independent open-source community plugin under MIT, not endorsed by DeepSeek. DSH Agent Teams remains the required official foundation.

**Does it replace DSH Agent Teams?** No. It adds missing lifecycle behavior around the official team tools. You still enable Agent Teams normally; the plugin hooks into DSH lifecycle events and Team task service.

**Will it pick expensive models behind my back?** No. Reroute is inactive until you select fallback models yourself. It follows your list in order, skips targets that fail config validation, and stops at the end of the list without looping. It never chooses a route automatically.

**Will a stopped agent come back?** Stopping the parent/root cancels pending revives for the whole subtree (including grandchildren) and blocks new auto-revives there. Stopping a child cancels its pending revive too. A failed agent is only revived for retryable errors and never for quota/auth hard failures.

**If I press Stop and come back later, could something still be running?** In v1.1.2 the stop cascade also cancels idle descendants that still have queued inbox input, and the revive/reroute timers are cleared. `excludeSessions` is an explicit opt-out: excluded trees are never touched by the plugin.

**What does “owner release” do?** On the official Team task board, an `in_progress` task whose owner is gone can stay stuck because official Agent Teams does not release automatically. The plugin periodically checks live roots and uses the Lead's normal `release` action for tasks whose owner is no longer registered. It does not release tasks owned by an active or idle-but-registered member, and it cannot judge every possible failure — see Known limitations.

**How do I disable one feature?** Set `enabled: false` under that group in `cordis.patch.yml` (`stopTree`, `guard`, `revive`, or `reroute`), or set the total `enabled: false`. `maxConcurrentRequests: 0` disables only the gate; `fallback: []` disables model fallback. Restart/reload only if the host requires it for config changes.

**How do I uninstall?** Remove the plugin in DSH's Plugins page (or uninstall it from the profile). No official files were modified. If you added fallback choices in the plugin page, you may optionally delete `$DSH_HOME/storages/better-team/settings.json`.

**Why is npm 1.1.1 while GitHub is 1.1.2?** The v1.1.2 fix release is published on GitHub first; the npm registry still holds the previous 1.1.1 build until the npm publish session is refreshed. Source on GitHub `main` is v1.1.2 and is the recommended install for the latest fixes.

**Which models does fallback work with?** Any provider/model that DSH can resolve and validate via its normal LLM routing. You choose from providers already configured on your machine. The plugin does not bundle API keys or provider accounts.

### Known limitations

- Cannot rescue a process crash (the plugin lives inside the DSH host process).
- Quota/auth hard failures are not “revived”; use model fallback for quota exhaustion. One-shot (non-continuable) subagents cannot be cold-resumed; only continuable subagents can.
- Cold revival needs the child's own saved model selection or the plugin's maintenance hook; model fallback only rewrites the next step of live agents or the failing origin's resumed turn.
- The global gate is a concurrency cap, not extra capacity. Under heavy saturation requests queue until a slot is free or the user cancels.
- Whole-turn revival runs outside DSH's per-request retry loop, so repeated transient failures can use more requests than official retry alone (bounded by `maxAttempts`, default 4 rounds per member).
- Heartbeat auto-stop is opt-in (`autoStopStalled: false` by default) and uses `agent.cancel({ kind: 'user' })` to clear queued input.
- Task rescue only handles `in_progress` tasks whose owner is absent from the live agent registry; it is not a general workflow scheduler.

See the Chinese reference below for the full configuration keys and additional caveats. Bug reports and reproduction logs are welcome in GitHub Issues.

### Development

```bash
git clone https://github.com/xyh892/dsh-better-team.git
cd dsh-better-team
npm test          # 8 test files, pure Node, no DSH runtime needed
```

MIT licensed. Third-party community project; “DeepSeek”, “DeepSeek Harness” and “DSH” are used only to describe compatibility and are marks of their respective owners.

---

<a id="chinese"></a>
## 简体中文

### 这是什么

**DSH Better Team（`dsh-better-team`）** 是一个面向 **DeepSeek Harness（DSH）智能体团队（Agent Teams）** 的第三方开源增强插件（MIT）。它不换模型、不是新的 Agent 框架，也不是 DeepSeek 官方插件；它只在官方插件系统里注册生命周期钩子和一个选模型页面，**不修改任何官方包**，各项能力可独立开关，卸载即还原。

它专门补长任务里最容易踩的坑：**子智能体停不下来、子任务没跑完主对话先结束、成员失败没人管、任务板卡死、429/限流和额度耗尽让整棵树停摆、并发太高互相打出 429**。

**适合谁：** 在 DSH Desktop / Web 里启用智能体团队（Agent Teams），让 Lead 派子智能体做多步骤长任务的用户。如果你只用单会话聊天、不开团队/子代理，通常不需要它。

### 你可能是搜这些词找到这里的

- DSH 插件 / DeepSeek Harness 插件 / DeepSeek Harness 增强插件 / DSH Agent Teams 增强 / DSH 子智能体编排 / DeepSeek 多智能体团队
- DSH 点停止后子智能体还在跑 / DSH 主对话先返回子任务没跑完 / DSH 子智能体失败不通知主对话
- DeepSeek Harness 429 限流 / TPM 限流 / 套餐额度用完 / 额度耗尽自动换模型 / DSH fallback 备用模型
- DSH 任务板卡在 in_progress / Team task owner 不释放 / DSH 任务看板回收
- 英文：DSH plugin, DeepSeek Harness plugin, DeepSeek Harness Agent Teams, DSH subagent orchestration, DSH agent team lifecycle, DSH quota fallback, DSH 429 rate limit fix, recover failed subagent, release stuck team task

### 它补什么

DSH 智能团队的内核够用，缺的是几根没接上的线。这个插件把它们接上。

#### 成员死了，自动拉起来（`revive`）

子智能体因为限流、超时、连接断开而整轮失败时，插件会自动发一条「继续」把它唤醒，从断点接着做，不用你手动补一句。

失败按 DSH 0.3 的**结构化错误码**分类：网络抖动、限流、超时、服务端错误、流中断这类临时故障，冷却后重试；账号额度真的用光、鉴权/参数类硬失败，重试没有意义，直接放弃，不做无用的空转。只有未识别的自定义错误码才回退到报文匹配。

复活成功后**每一次**都会告诉主对话「它又活了」——否则主对话只收到「失败」，会以为成员死了，重新派一个去干同样的活。

**停止就是停止**：用户停止父/根会话时，整棵子树（含孙辈）里已经排队等待复活的定时器会全部撤销；之后该子树的新失败也不再自动复活，直到用户重新发起。

#### 按停止，全部都停（`stopTree`）

DSH 官方的「停止」只取消当前会话这一个回合，它派出去的子智能体、子智能体再派出去的孙子智能体仍在后台运行。

插件把它变成级联：一按停止，整棵子树一起停（包括已经 idle 但收件箱里还压着排队输入的子孙，一并取消并清空队列）。只有用户/父级原因的停止才级联，内部 hook 中止不扩大范围。

#### 等子任务跑完再收尾（`guard`）

主对话回合结束时，如果子树里还有在跑的子智能体，插件会按住这个回合，等它们完成再收尾，子结果在同一回合里被消化。`maxHoldMs: 0` 表示不限时；用户按停止立即放行。

官方在无头/ACP/SDK 等路径有等待，普通桌面交互路径没有；官方新指导倾向“先结束回合，子结果来信再开新回合”，本插件选择同回合等待，这是有意的交互取舍。

收尾前若发现子树里有**失败**的子任务（含孙辈；`aborted` 用户主动停止不算失败），会 steer 提醒父不要当作已完成。每个新失败各有一份提醒预算（默认每个成员最多 2 次），不会因为旧失败耗尽而永远不再提醒新失败。

#### 任务卡住自动放回（`guard` 任务板巡检）

子智能体认领了团队任务板上的卡，然后它挂了——官方的规则是只有认领人能交回，于是这张卡永远停在「进行中」。

插件会定时巡检：成员已经不在运行了，就把它手里的卡放回待领区，别的成员可以重新领走。

#### 额度用完自动换模型（`reroute`）

套餐额度耗尽时，官方没有任何降级，整棵树一起停在那里。

插件识别官方的额度错误码，把主对话和它下面所有子智能体**一起**换到备用模型，并自动把触发失败的那个根/子智能体用新模型续跑一轮（在线的 followup，已回收的子代理走冷恢复并在启动瞬间换模型）。切之前先校验目标路由可用，不可用的目标跳过继续试下一个；每棵树独立记录已尝试的位置，按原始链顺序走到底就停，不循环。

同一棵树在切换进行中或刚切完的防抖窗口内（默认 1500ms）到达的并发失败，只登记为待续跑对象，不会重复推进备用链、把多个档位一次烧穿。

换到哪些模型由**你**决定：在插件页里勾几个，就按勾选顺序依次换。
一个都不勾，这项功能就不启用——插件不会替你挑模型，因为模型有贵有便宜，替你选等于替你花钱。

同时有一道全机并发闸门（`revive` 组内）：在飞的模型请求超过上限就排队，而不是被打死成一片 429。它是**硬上限**：排队超过 `gateMaxWaitMs` 只记一次警告、不会无槽放行；请求被取消时会立刻离开队列，不再调用下游。

---

### 安装

**桌面版（DSH Desktop）**：打开 **插件 → 添加插件**，在输入框里填下面任意一种，然后安装：

| 你拿到的是什么 | 填什么 | 说明 |
|---|---|---|
| npm 包名（最省事） | `dsh-better-team` | npm registry 当前最新是 **1.1.1** |
| Git 仓库地址 | `https://github.com/xyh892/dsh-better-team` | `main` 为 **v1.1.2** |
| 一个 .tgz 文件链接 | `https://github.com/xyh892/dsh-better-team/releases/download/v1.1.2/dsh-better-team-1.1.2.tgz` | GitHub Release **v1.1.2** |
| 本地目录 | 包所在目录的绝对路径 | 本地源码或解包目录 |

> 想要最新修复请优先用 GitHub 仓库或 Release tgz（v1.1.2）。npm 上的 1.1.2 等维护者刷新 npm 登录后补发；发布前 npm 上仍是 1.1.1。
>
> 桌面版的 profile 由应用独占管理，命令行 `dsh plugin` 不接受它，所以请在插件页里装。

**Web / CLI 版**：

```bash
dsh plugin --profile web add dsh-better-team
```

装完在插件页能看到一行「更好的智能团队」/ Better Team。

> 如果你之前装过 `cascade-stop`、`team-supervisor`、`dead-revive`、`model-hotswap` 这四个单独插件，
> 请先关掉它们再开这个：同样的活被两份代码各干一遍，会出现重复复活、重复换模型。

---

### 在插件页里选模型

插件详情页里有一块「额度用完时，换到哪个模型」：

- 按提供方分组列出本机所有模型，逐条勾选，**勾选顺序就是尝试顺序**；
- 勾了几个就依次试几个：第一个额度用完换第二个，第二个用完换第三个，走到底就停；
- **一个都不勾 = 这项不启用**（插件不会替你挑模型）；页面保存过的选择（包括空数组）优先于配置文件里的 `fallback`，所以清空勾选能真正关掉配置里的备用链；
- 保存立刻生效，不需要改配置、不需要重载插件。

选择和官方「允许 Agent 为子智能体选择模型」是互补关系：那个决定一开始用谁，这个决定中途换谁。

选择存在 `$DSH_HOME/storages/better-team/settings.json`。优先级：
插件页里保存过的选择（`null` = 从没保存过，才看配置）→ `cordis.patch.yml` 里的 `fallback` → 都没有就不启用。

---

### 配置参考

几组能力可以只留需要的部分。总开关 `enabled: false` 等于全部关掉。

```yaml
- insert:
    - id: better-team
      name: dsh-better-team
      config:
        enabled: true
        logFile: ''                 # 留空 = 只进宿主日志
        excludeSessions: []         # 按会话 id 前缀排除，这些会话不被任何能力干预

        stopTree:                   # 停止时级联收子树
          enabled: true
          dryRun: false

        guard:                      # 父回合 / 任务板 / 心跳 / 收尾提醒
          enabled: true
          holdParentTurn: true
          maxHoldMs: 1800000
          maxRemindAttempts: 2
          rescueStuckTasks: true
          rescueScanMs: 60000
          heartbeatWatch: true
          heartbeatIntervalMs: 1800000
          heartbeatScanMs: 60000
          autoStopStalled: false    # 默认只报告，长任务是合法的

        revive:                     # 复活 + 并发闸门
          enabled: true
          reviveSubagent: true
          reviveRoot: false
          maxAttempts: 4
          initialDelayMs: 15000
          backoffMultiplier: 2
          maxDelayMs: 300000
          notifyParentOnRevive: true
          maxConcurrentRequests: 10
          gateMaxWaitMs: 300000     # 排队多久后告警；不会超时放行越过上限

        reroute:                    # 整树换模型
          enabled: true
          fallback: []              # 空 = 不启用；在插件页或这里填你认可的备用模型
          autoOnQuota: true
          rateLimitThreshold: 3
          applyToTree: true
          manualTarget: null
          autoResume: true          # 切完自动用新模型续跑触发失败的 agent
          switchCooldownMs: 1500    # 同树并发防抖窗口；0 = 不防抖（仍串行）
          probe: false
```

> 同一份配置里可写多组能力；不想用的组设 `enabled: false`。`fallback` 的每一项是 `{ provider, model, reasoningEffort? }`。本机私人配置（例如 `reviveRoot: true`、`excludeSessions`、模型链）建议放在用户 profile 的覆盖配置或插件页，不要写死进公共包默认值。

---

### 兼容性与实测（DSH 0.3.0-rc.3）

- 本机 **DSH Desktop 0.3.0-rc.3** 实机：插件 `enabled=true`、`fiberPhase=active`，四个模块全部挂载 `on`，启动日志无 `warn/error`。
- 真实会话记录（2026-12-20，0.3.0-rc.3）：5 个不同子代理（深度 1–2）在官方请求级重试耗尽后以 `RATE_LIMIT / HTTP 429 TPM` 整轮失败；插件在约 16–17 秒后发「继续」并通知父会话，5 个最终全部 `completed`。同机另一次真实 `aborted(user)` 后，5 个正在跑的子代理在 7–10 ms 内以 `aborted(parent)` 结束。
- `npm test`：8 个测试文件全部通过；含 18 条 v1.1.2 专项回归（停止后不复活、备用链顺序、并发防抖、自动续跑、闸门取消/硬上限、guard 语义、stopTree 等）。
- `engines.dsh: "^0.3.0-rc.1"`：本机 **0.3.0-rc.3** 实跑；**0.3.0-rc.4** 只做版本范围与代码静态核对，未在 rc.4 实跑；更老的 0.2.x 不支持。

---

### 常见问题（FAQ）

**DSH Better Team 是官方插件吗？**
不是。它是独立开源的第三方社区插件（MIT），不代表 DeepSeek 官方背书；必须依赖 DSH 官方的 Agent Teams / 子智能体运行时。

**它和 DSH 内置的 Agent Teams 是什么关系？**
不是替代，是增强。你仍按官方方式启用智能体团队，插件只在官方生命周期上补：停止级联、父回合等待、失败提醒、整轮复活、额度换模型、死 owner 任务回收、并发闸门、心跳可观测。

**会不会偷偷帮我换贵的模型？**
不会。新装默认 `fallback: []`，额度降级不启用；你必须在插件页勾选或在配置里写模型。它按你的顺序尝试，校验失败的跳过，走到底就停，不循环，也绝不自动挑模型。

**我按了停止，它还会自己复活吗？**
v1.1.2 起：停止父/根会话会撤销整棵子树（含孙辈）所有待执行的复活定时器；该子树之后的新失败也不再自动复活。停止单个子代理同样撤销它的待复活。额度/鉴权类硬失败本来就不会复活。

**为什么我的任务板卡在 `in_progress`？**
官方文档明确“不会自动释放 owner”。插件定时用 Lead 的合法 `release` 权限，把 owner 已不在活注册表里的 `in_progress` 任务放回 pending。仍在线但空闲、或仍在运行的 owner 不会被回收；这是有意的保守边界。

**能和其他智能体/编排类插件一起装吗？**
它不注册新工具、不改官方包，通常只通过官方生命周期/Team 服务协作。若使用过旧的 `dead-revive`、`cascade-stop`、`team-supervisor`、`model-hotswap`，请关闭旧插件，四个能力已合并到本包，重复启用会重复处理。若其他插件也走同一生命周期，建议观察日志确认。

**怎么只关闭其中一项？**
在 `cordis.patch.yml` 的 `config` 里把对应组设 `enabled: false`（`stopTree` / `guard` / `revive` / `reroute`），或总开关 `enabled: false`。只关节流：`maxConcurrentRequests: 0`；只关额度换模型：清空 `fallback` 或在插件页取消全部勾选，或在配置里 `reroute.enabled: false`。

**卸载会留下什么？**
不修改任何官方包，插件页移除即可还原官方行为。可选择删除 `$DSH_HOME/storages/better-team/settings.json`（你在插件页保存的备用链）。`excludeSessions`/配置在 profile 你的 patch 里，自己保留或删掉。

**为什么 GitHub 是 v1.1.2，npm 搜到还是 1.1.1？**
v1.1.2 先发布在 GitHub（main / tag / Release/tgz）；npm 上 1.1.2 要等维护者刷新 npm 登录后补发。装最新版优先用 GitHub 仓库或 Release tgz。

**支持哪些模型做备用链？**
任何你本机 DSH 已配置、能通过 `resolveCallConfig` 校验的 provider/model。插件不内置任何 API Key，也不会替你开通账号。

---

### 已知边界

| 边界 | 说明 |
|---|---|
| 复活救不了「模型本身没额度」 | 那种情况要靠换模型，不是发「继续」 |
| 救不了整个进程崩溃 | 插件跑在宿主进程里，进程没了它也没了 |
| `excludeSessions` 是前缀匹配 | 写 `session-xxx` 只命中该会话本身，要覆盖子会话得把子会话前缀也列上 |
| 心跳默认只报告 | 误杀正在干活的子智能体比不杀更糟，要自动停得显式打开 `autoStopStalled: true` |
| 闸门是硬上限不是扩容 | 超出的请求会排队，不会失败，但整体会变慢；极端拥塞时会一直等，直到有槽或被用户取消，不会靠超时放行越界 |
| 冷恢复只对可继续（continuable）子代理有效 | 一次性子代理失败后无法冷恢复，会记 warn 并跳过；在线 idle 的才会被 followup |
| 整轮复活叠在官方请求重试外 | 官方同一 step 默认最多重试 5 次；整轮失败后本插件再开一轮，持续限流时请求次数会增加，但每子最多 `maxAttempts` 轮（默认 4） |
| guard 的 root hold 只在普通桌面交互路径起“补等待”作用 | 官方 ACP/headless/SDK/goal 自己会等，会与本插件的等待叠加；长期运行建议观察回合时长 |
| 任务回收只认“owner 已不在注册表” | 仍驻留但 idle/假死的 owner 不会被回收；冷恢复短暂未注册的窗口有误回收可能，可按需关 `rescueStuckTasks` |

---

### 参与开发 / 测试

```bash
git clone https://github.com/xyh892/dsh-better-team.git
cd dsh-better-team
npm test          # 8 个测试文件，纯 Node，不需要启动 DSH
```

欢迎在 GitHub Issues 报告问题，附上 DSH 版本、插件版本、相关日志/复现步骤（请先删掉凭据）。项目采用 MIT 许可；“DeepSeek / DeepSeek Harness / DSH / Agent Teams”仅用于说明兼容对象，相关商标归其权利人所有。

**关键词 / Keywords:** DSH, DSH plugin, DeepSeek Harness, DeepSeek Harness plugin, Agent Teams, subagent, subagents, multi-agent, orchestration, agent team lifecycle, stop cascade, subagent revive, quota fallback, rate limit 429, TPM, task board, owner release, DSH 插件, DeepSeek Harness 插件, 智能体团队, 子智能体, 多智能体编排, 额度耗尽, 限流, 备用模型, 任务看板.

### 收录授权 / Listing authorization

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## 许可

MIT。见 [LICENSE](LICENSE)。
