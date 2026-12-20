/**
 * 统一配置：四组能力各自持有自己的键，互不干扰。
 *
 * 设计原则：
 * - 一个包只有一个总开关 `enabled`，避免"四个插件各有一个开关、忘了关哪个"；
 * - 每组再有自己的 `enabled`，想只留某一项能力时不用卸载整个插件；
 * - 键名沿用四个原始插件里的名字，所以老配置可以逐组照搬。
 */

/** 默认值。patch 层给的是整体替换，所以这里必须给全量。 */
export const DEFAULTS = Object.freeze({
  /** 总开关。false = 四个能力全都不挂载。 */
  enabled: true,
  /**
   * 日志文件。留空 = 只写进宿主日志（ctx.logger），不落地文件。
   * 需要事后复盘再填，例如 `D:/dsh/logs/better-team.log`。
   */
  logFile: '',
  /**
   * 全局排除：这些会话（按 id 前缀匹配）不会被任何能力干预。
   * 用途：某些对话正在跑别的任务，不希望被"按住回合""自动换模型"打扰。
   */
  excludeSessions: [],

  /** 能力一：按「停止」时级联收掉整棵子树（原 cascade-stop）。 */
  stopTree: {
    enabled: true,
    /** true = 只记日志不真停，用来验证判定准不准。 */
    dryRun: false,
  },

  /** 能力二：父回合不早退 + 回收无主任务 + 卡死心跳（原 team-supervisor）。 */
  guard: {
    enabled: true,
    /** 按住父回合，等子树工作完成再收尾。 */
    holdParentTurn: true,
    /** 最多按住多久（毫秒）。0 = 不限。 */
    maxHoldMs: 30 * 60 * 1000,
    /**
     * 父回合要收尾时，若还有"派出去但没完成"的子任务，最多用 steer 提醒几次。
     * 0 = 关闭这项检查。
     */
    maxRemindAttempts: 2,
    /** 巡检任务板，回收无主任务。 */
    rescueStuckTasks: true,
    rescueScanMs: 60 * 1000,
    /** 子 agent 心跳检测。 */
    heartbeatWatch: true,
    heartbeatIntervalMs: 30 * 60 * 1000,
    heartbeatScanMs: 60 * 1000,
    /** true = 判定卡死后自动停掉；false = 只报告（默认，长任务是合法的）。 */
    autoStopStalled: false,
  },

  /** 能力三：死成员复活 + 全局并发闸门（原 dead-revive）。 */
  revive: {
    enabled: true,
    /** 根会话整轮失败也自动继续。默认关：根会话通常有人盯着。 */
    reviveRoot: false,
    /** 子智能体整轮失败自动继续。 */
    reviveSubagent: true,
    /** 同一个会话最多自动复活几次。 */
    maxAttempts: 4,
    /** 第一次复活前等多久（毫秒）。 */
    initialDelayMs: 15000,
    /** 每次失败后的延迟倍率。 */
    backoffMultiplier: 2,
    /** 延迟上限（毫秒）。 */
    maxDelayMs: 300000,
    /** 自动发出去的那句话。 */
    reviveText: '继续。上一次整轮因为限流/超时被打断了，请从断点接着做，不要从头重来。',
    /** 复活成功后给父会话留一条说明，防止它重复派活。 */
    notifyParentOnRevive: true,
    /** 全局并发闸门：同时允许在飞的模型请求数。0 = 关闭。 */
    maxConcurrentRequests: 10,
    /** 排队多久后打一次「仍在排队」的警告（毫秒）。超时不会放行越过并发上限；请求可被取消。 */
    gateMaxWaitMs: 180000,
  },

  /** 能力四：整棵树换模型 + 额度降级 + 死成员换新模型救援（原 model-hotswap）。 */
  reroute: {
    enabled: true,
    /** 兜底路由链：[{ provider, model, reasoningEffort? }]，按顺序试，走到底就停。 */
    fallback: [],
    /** 额度/余额耗尽时立刻切。 */
    autoOnQuota: true,
    /** 连续限流多少次后切。0 = 限流不切。 */
    rateLimitThreshold: 3,
    /** true = 整棵树（根 + 全部后代）；false = 只切出错的那个。 */
    applyToTree: true,
    /** 手动切换目标，填了就在挂载时切一次。平时保持 null。 */
    manualTarget: null,
    /** 自动兜底切到新模型后，自动用新模型续跑触发失败的根/子智能体。 */
    autoResume: true,
    /** 同一棵树切完一次后的防抖窗口（毫秒），防止并发失败把备用链一次烧穿。 */
    switchCooldownMs: 1500,
    /** 只读探针：只打印现状，不做切换。 */
    probe: false,
    /** 救援：要救援哪个会话（id 前缀）。 */
    rescueSessionPrefix: '',
    /** 救援：拉起来时对子 agent 说的话。 */
    rescueText: '继续。之前的失败是因为额度/限流，现已切换模型。请从断点接着做，不要从头重来；如果有产物先落盘。',
    /** 救援：一次最多救几个。 */
    rescueLimit: 8,
    /** 救援：只救第几层以内（1 = 只救顶层）。 */
    rescueMaxDepth: 1,
    /** 救援：排除这些子会话 id 前缀。 */
    rescueExclude: [],
  },
})

/** 四组能力的键名（挂载顺序也按这个顺序）。 */
export const GROUPS = ['stopTree', 'guard', 'revive', 'reroute']

/**
 * 把 patch 层给的配置补成全量。
 * @param {any} raw - 用户在 patch 里写的 config（可能是部分字段）。
 * @returns {typeof DEFAULTS} 全量配置。
 */
export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  /** @type {any} */
  const out = { ...DEFAULTS, ...input }
  for (const group of GROUPS) {
    const given = input[group]
    const patch = given && typeof given === 'object' && !Array.isArray(given) ? given : {}
    out[group] = { ...DEFAULTS[group], ...patch }
  }
  out.excludeSessions = Array.isArray(out.excludeSessions)
    ? out.excludeSessions.map(String).filter(Boolean)
    : []
  out.logFile = typeof out.logFile === 'string' ? out.logFile.trim() : ''
  return out
}
