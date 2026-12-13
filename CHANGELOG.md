# 变更记录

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
