# DSH Better Team

DSH 智能团队的五个补丁：成员死了自动拉起来、停止时整棵子树一起停、主对话等子任务跑完、卡住的任务自动放回、额度用完自动换模型。

一个包，五项能力各自可开关，不修改任何官方包，卸载即还原。

---

## 它补什么

DSH 智能团队的内核够用，缺的是几根没接上的线。这个插件把它们接上。

### 成员死了，自动拉起来

子智能体因为限流、超时、连接断开而整轮失败时，插件会自动发一条「继续」把它唤醒，从断点接着做，不用你手动补一句。

失败分两类处理：网络抖动、服务繁忙这类临时故障，冷却后重试；账号额度真的用光，重试没有意义，直接放弃，不做无用的空转。

复活成功后会告诉主对话「它又活了」——否则主对话只收到「失败」，会以为成员死了，重新派一个去干同样的活。

### 按停止，全部都停

DSH 官方的「停止」只取消当前会话这一个回合，它派出去的子智能体、子智能体再派出去的孙子智能体仍在后台运行。

插件把它变成级联：一按停止，整棵子树一起停。

### 等子任务跑完再收尾

主对话回合结束时，如果子树里还有在跑的子智能体，插件会按住这个回合，等它们完成再收尾，子结果在同一回合里被消化。

官方只有无头 SDK 路径实现了这层等待，交互式路径没有。

### 任务卡住自动放回

子智能体认领了团队任务板上的卡，然后它挂了——官方的规则是只有认领人能交回，于是这张卡永远停在「进行中」。

插件会定时巡检：成员已经不在运行了，就把它手里的卡放回待领区，别的成员可以重新领走。

### 额度用完自动换模型

套餐额度耗尽时，官方没有任何降级，整棵树一起停在那里。

插件识别官方的额度错误码，把主对话和它下面所有子智能体**一起**换到备用模型继续跑；切之前先校验目标路由可用，走到底就停，不循环。

换到哪些模型由**你**决定：在插件页里勾几个，就按勾选顺序依次换。
一个都不勾，这项功能就不启用——插件不会替你挑模型，因为模型有贵有便宜，替你选等于替你花钱。

同时有一道全机并发闸门：在飞的模型请求超过上限就排队，而不是被打死成一片 429。

---

## 安装

**桌面版（DSH Desktop）**：打开 **插件 → 添加插件**，在输入框里填下面任意一种，然后安装：

| 你拿到的是什么 | 填什么 |
|---|---|
| npm 包名（最省事） | `dsh-better-team` |
| Git 仓库地址 | `https://github.com/xyh892/dsh-better-team` |
| 一个 .tgz 文件链接 | `https://github.com/xyh892/dsh-better-team/releases/download/v1.1.1/dsh-better-team-1.1.1.tgz` |
| 本地目录 | 包所在目录的绝对路径 |

> 桌面版的 profile 由应用独占管理，命令行 `dsh plugin` 不接受它，所以请在插件页里装。

**Web / CLI 版**：

```bash
dsh plugin --profile web add dsh-better-team
```

装完在插件页能看到一行「更好的智能团队」。

> 如果你之前装过 `cascade-stop`、`team-supervisor`、`dead-revive`、`model-hotswap` 这四个单独插件，
> 请先关掉它们再开这个：同样的活被两份代码各干一遍，会出现重复复活、重复换模型。

---

## 在插件页里选模型

插件详情页里有一块「额度用完时，换到哪个模型」：

- 按提供方分组列出本机所有模型，逐条勾选，**勾选顺序就是尝试顺序**；
- 勾了几个就依次试几个：第一个额度用完换第二个，第二个用完换第三个，走到底就停；
- **一个都不勾 = 这项不启用**（插件不会替你挑模型）；
- 保存立刻生效，不需要改配置、不需要重载插件。

选择和官方「允许 Agent 为子智能体选择模型」是互补关系：那个决定一开始用谁，这个决定中途换谁。

选择存在 `$DSH_HOME/storages/better-team/settings.json`。优先级：
插件页里勾的 → `cordis.patch.yml` 里的 `fallback` → 都没有就不启用。

---

## 配置

五组能力可以只留需要的部分。总开关 `enabled: false` 等于全部关掉。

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
          gateMaxWaitMs: 300000

        reroute:                    # 整树换模型
          enabled: true
          fallback: []
          autoOnQuota: true
          rateLimitThreshold: 3
          applyToTree: true
          manualTarget: null
          probe: false
```

## 已知边界

| 边界 | 说明 |
|---|---|
| 复活救不了「模型本身没额度」 | 那种情况要靠换模型，不是发「继续」 |
| 救不了整个进程崩溃 | 插件跑在宿主进程里，进程没了它也没了 |
| `excludeSessions` 是前缀匹配 | 写 `session-xxx` 只命中该会话本身，要覆盖子会话得把子会话前缀也列上 |
| 心跳默认只报告 | 误杀正在干活的子智能体比不杀更糟，要自动停得显式打开 |
| 闸门是限速不是扩容 | 超出的请求会排队，不会失败，但整体会变慢 |

## 许可

MIT。
