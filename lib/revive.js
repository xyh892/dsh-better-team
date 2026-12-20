/**
 * DSH Better Team · revive（死成员复活 + 全局并发闸门）
 *
 * 这个模块补的是官方 DSH（0.2.2-rc.5 起）在智能团队场景下的三个真实缺口：
 *
 *   1. 整轮失败没有任何兜底。
 *      429/超时/连接断开之后，子智能体停在 inactive，任务板/父级都不会自动让它继续跑；
 *      只有人手动发一句「继续」才会冷恢复。本模块把这一下自动化。
 *   2. 成员生死与任务板不联动。
 *      父只收到官方的 "X failed before it finished."，既不知道子 agent 后来又被救活了，
 *      任务 owner 也不会释放 —— 于是父按"它死了"处理、重派替代品，跟被复活的原版
 *      跑同一批任务，烧双倍额度（2026-12-11 22:19–22:31 实测事故：5 个 scout 因 429
 *      失败 → 被冷恢复复活 → 父 22:26 判定「死了 4 个」重派 4 个 → 22:31 原版自己
 *      跑完又交一份完整报告）。notifyParentOnRevive 就是补这一条：复活成功那一刻
 *      给父 inject 一条说明，提醒它别重复派活。
 *   3. 全链路没有并发上限。
 *      官方对「同时在飞的模型请求」没有全机闸门；OpenCode Go 的 deepseek-v4.1-flash
 *      实测 16 路以内稳、20 路开始 429，而 3 个对话 × 十几个子智能体就有 40–60 路，
 *      靠「死了再复活」根本追不上。本模块在 llm/stream 上排队，把在飞请求压到上限以内。
 *
 * 证据出处：上面三段分别沿用原插件文件头、P0-4「复活可见性」注释、并发闸门注释里
 * 记录的官方版本（0.2.2-rc.5）与实测数据/事故（2026-12-11），合并时原样保留。
 *
 * 原插件名 dead-revive，合并进 dsh-better-team 后行为不变：
 * 判定条件、错误码/报文分流（额度 QUOTA/ACCOUNT_QUOTA、限流 RATE_LIMIT、
 * 鉴权 INVALID_CREDENTIAL 等）、指数退避、根/子分流、复活可见性、
 * 闸门的两条铁律（超时放行、出错放行）全部照搬，
 * 只把配置来源（来自 group）与日志来源（来自 env）换掉。
 *
 * 判定分两类（区分很关键，混在一起就会变成「无限撞墙烧额度」）：
 *   hard（额度/鉴权类）：2056 / 用量上限 / insufficient_quota / 欠费 / 403 …
 *     → 重试没有意义，直接放弃并记日志。
 *   soft（瞬态类）：429 / 2062 速率限制 / 超时 / 连接 / 5xx / overloaded …
 *     → 排队复活：冷却 + 指数退避 + 次数上限。
 *
 * 唤醒方式有两条路：
 *   1) Agent 还活着 → agent.followup(「继续」)，走官方 followup 唤醒。
 *   2) Agent 已经被回收 → 通过 subagents.sendMessage 从在世树根发消息，官方称这条路会冷恢复。
 *
 * 本模块不 import 任何包（连 Node 内置模块也不用），日志统一走宿主日志，
 * 这样既能单独跑测试，也能和另外三个能力共用同一个插件包。
 *
 * @module dsh-better-team/revive
 */

/** 版本标记：只用于确认热重载到底有没有加载新代码（沿用原插件 v0.5.0-fix）。 */
const REVIVE_VERSION = '1.1.2'

/**
 * 本模块的默认配置（即 patch 里 `revive:` 这一组的默认值）。
 *
 * 注意：`enabled` / `logFile` / `excludeSessions` 三个键已经上移到包级配置
 * （见 config.js），这里不再出现；`enabled` 由 apply 直接读 group.enabled。
 */
export const DEFAULTS = Object.freeze({
  /** 根会话（lead）整轮失败要不要也自动继续。默认关：根会话通常有人盯着，自动继续会和人抢。 */
  reviveRoot: false,
  /** 子智能体整轮失败自动继续。 */
  reviveSubagent: true,
  /** 同一个会话最多自动复活几次。 */
  maxAttempts: 4,
  /** 第一次复活前等多久（毫秒）。 */
  initialDelayMs: 15000,
  /** 每次失败后延迟的倍率。 */
  backoffMultiplier: 2,
  /** 延迟上限（毫秒）。 */
  maxDelayMs: 300000,
  /** 自动发出去的那句话。 */
  reviveText: '继续。上一次整轮因为限流/超时被打断了，请从断点接着做，不要从头重来。',
  /**
   * 全局并发闸门：同时允许「在飞」的模型请求数。
   * 0 = 关闭。
   * 为什么需要它：OpenCode Go 的 deepseek-v4.1-flash 实测 16 路以内稳、20 路开始 429；
   * 而 3 个对话 × 十几个子智能体就有 40–60 路，靠「死了再复活」根本追不上。
   * 闸门让超出的请求**排队等待**而不是被打死 —— 这才是「能跑到结束」的关键。
   */
  maxConcurrentRequests: 10,
  /** 排队等待多久后打一次「仍在排队」的警告（毫秒）。超时不会放行越过并发上限。 */
  gateMaxWaitMs: 180000,
  /**
   * 复活成功后是否通知父会话（P0-4「复活可见性」，2026-12-11 加）。
   *
   * 为什么要它：父只收到官方的 "X failed before it finished."，
   * 永远不知道 X 后来又被救活了，于是按"死了"处理 —— 重派替代品，
   * 跟被复活的原版跑同一批任务，烧双倍额度（2026-12-11 实测事故）。
   * 打开后会在复活成功那一刻给父 inject 一条说明，父下次准备 step 时读到。
   * 只入上下文、不唤醒驱动，不会打断父正在做的事。
   */
  notifyParentOnRevive: true,
})

/** 额度/鉴权类硬失败：重试只会空耗，必须放弃。 */
const HARD_PATTERNS = [
  /用量上限/,
  /\b2056\b/,
  /insufficient_quota/i,
  /insufficient[_ ]credit/i,
  /AccountQuotaExceeded/i,
  // 2026-12-11 修：原来要求字面量 "the"（/exceeded the .{0,20}quota/），
  // 而供应商标准报文是 "You exceeded your current quota"，匹配不上 →
  // 落到下面 SOFT 的 /rate.?limit/ → 对着已经耗尽的额度复活 4 次，纯烧钱。
  /exceeded.{0,30}quota/i,
  /quota (?:exceeded|exhausted|depleted)/i,
  /credit balance/i,
  /balance is too low/i,
  /余额不足/,
  /欠费/,
  /permission_error/i,
  /subscription is required/i,
  /\b403\b/,
]

/** 瞬态失败：值得等一会儿再试。 */
const SOFT_PATTERNS = [
  /\b429\b/,
  /\b2062\b/,
  /rate.?limit/i,
  /RATE_LIMIT/,
  /TIMEOUT/i,
  /timed out/i,
  /ETIMEDOUT/i,
  /ECONNRESET/i,
  /Connection error/i,
  /TRANSPORT/,
  /overloaded/i,
  /server_error/i,
  // 2026-12-11 修：原来 /\b5\d\d\b/ 太宽，报文里出现 "failed after 512 ms"
  // 会被当成 HTTP 5xx 而误判成可重试的 soft。只认明确写着状态码/错误类型的。
  /\bHTTP\/?5\d\d\b/i,
  /\b5\d\d (?:error|status|server|response)/i,
  /EMPTY_RESPONSE/,
]

/**
 * 官方 rc.3 `LLM_FAILURE_CODES` 中「整轮失败后值得过一会儿再开一轮」的码。
 * 先按码判定，避免 provider 文案里恰好出现 "rate limit" 就把额度耗尽的硬失败当限流重试。
 */
const SOFT_CODES = new Set([
  'RATE_LIMIT',
  'TIMEOUT',
  'TRANSPORT',
  'SERVER',
  'STREAM_CLOSED',
  'EMPTY_RESPONSE',
  'INVALID_TOOL_ARGUMENTS',
])

/**
 * 明确的终态/配置类码：重试无意义，不自动复活。
 * 未列出的自定义 provider code 仍回退到旧文本正则，兼容非标准适配器。
 */
const HARD_CODES = new Set([
  'QUOTA',
  'ACCOUNT_QUOTA',
  'INVALID_CREDENTIAL',
  'AUTH',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_TOKEN_INVALID',
  'MISSING_CREDENTIAL',
  'NO_CREDENTIAL_STORE',
  'CONTENT_REFUSED',
  'CONTEXT_WINDOW_EXCEEDED',
  'INVALID_REQUEST',
  'INVALID_CONFIG',
  'INVALID_RESPONSE',
  'INVALID_MODEL_CONTEXT',
  'INVALID_MODEL_MAX_TOKENS',
  'INVALID_MODEL_REASONING',
  'MODEL_UNSUPPORTED',
  'UNKNOWN_MODEL',
  'NO_ADAPTER',
  'NO_DISCOVERY',
  'DISCOVERY_FAILED',
  'DISCOVERY_UNSUPPORTED',
  'INVALID_ADAPTER',
  'INVALID_DIRECTORY',
  'INVALID_DISCOVERY',
  'INVALID_CATALOG',
  'INVALID_PREPARED_CALL',
  'INVALID_REPLAY_STATE',
  'IMAGE_OFFLOAD_REQUIRED',
  'MODEL_SWITCH_COMPACTION_FAILED',
  'REQUEST_EXTENSION',
  'REQUEST_HEADERS',
  'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_OPTION',
  'UNSUPPORTED_REASONING_EFFORT',
])

/** 从错误对象里取 rc.3 `LlmError.code`（顶层或 failure/cause 包装）。 */
function codeOf(error) {
  if (!error || typeof error !== 'object') return undefined
  for (const candidate of [error.code, error.failure && error.failure.code, error.cause && error.cause.code]) {
    if (typeof candidate === 'string' && candidate) return candidate
  }
  return undefined
}

/**
 * 把一条失败的文本归成 hard / soft / unknown。
 * @param {unknown} error - agent/error 携带的失败对象。
 * @returns {{kind: 'hard' | 'soft' | 'unknown', text: string, code?: string}}
 */
export function classifyError(error) {
  const code = codeOf(error)
  const normalized = code ? code.toUpperCase() : undefined
  const parts = []
  if (error && typeof error === 'object') {
    if (code) parts.push(code)
    if (typeof error.message === 'string') parts.push(error.message)
    // 2026-12-11 修：供应商常把 HTTP 状态放在 status/statusCode，不在 message 里，
    // 只看 code+message 会漏判 403/429。
    // rc.3 的 LlmError 把 status 收在 error.failure.status（顶层没有 status）。
    const status = error.status ?? error.statusCode ?? error.httpStatus
      ?? (error.failure && typeof error.failure === 'object' ? error.failure.status : undefined)
    if (typeof status === 'number' || typeof status === 'string') parts.push(String(status))
  } else {
    parts.push(String(error ?? ''))
  }
  const text = parts.join(' | ').slice(0, 2000)
  // 明确的额度/余额/权限文案优先当硬失败：哪怕 provider 把 code 写成了 RATE_LIMIT，
  // 「用量上限 2056 / 余额不足」也不能当瞬时限流去反复复活。
  if (HARD_PATTERNS.some((re) => re.test(text))) return { kind: 'hard', text, ...(code ? { code } : {}) }
  if (normalized) {
    // 429 / 5xx 的「未分类 provider HTTP 状态」也作为瞬态；其它 HTTP 4xx 不救。
    if (SOFT_CODES.has(normalized) || /^HTTP_(?:408|429|5\d\d)$/.test(normalized)) {
      return { kind: 'soft', text, code }
    }
    if (HARD_CODES.has(normalized) || /^HTTP_[45]\d\d$/.test(normalized)) {
      return { kind: 'hard', text, code }
    }
    // UNKNOWN / PI_AI_ERROR / 自定义 code 才允许回退到报文匹配。
  }
  if (SOFT_PATTERNS.some((re) => re.test(text))) return { kind: 'soft', text, ...(code ? { code } : {}) }
  return { kind: 'unknown', text, ...(code ? { code } : {}) }
}

/**
 * 生成一条 user 角色的「继续」消息。
 *
 * 注意（2026-12-05 血泪教训）：DSH 会话格式 v4 明确拒绝 `source.kind === 'plugin'`
 * （旧版 V3 的「插件包装」写法），报
 *   `format v4 message requires a producer-owned source kind`。
 * v4 里插件来源必须写成生产者自己的 kind，即 `plugin:<包名>`。
 * 用旧写法时 followup 同步不报错（日志会写「已唤醒」），但下个请求构建时会整轮失败，
 * 而且这条坏消息留在会话内存里，之后每次重试都报同一个错。
 *
 * 合并进 dsh-better-team 后，kind 改成 `plugin:better-team`：
 * v4 要求 source.kind 是**生产者自己**的 kind，现在的生产者是这个包。
 * 保留旧的 `plugin:dead-revive` 会让"这条消息是谁写的"对不上帐 ——
 * 当年 dead-revive 就是写错 source 导致 followup 看似成功、下一个请求却整轮失败。
 *
 * @param {string} text - 要发出去的话。
 * @param {'plugin' | 'user'} kind - 来源类型。
 * @returns {object} 与官方 UserMessage 同形状的对象。
 */
function reviveMessage(text, kind = 'plugin') {
  const id = globalThis.crypto?.randomUUID?.() ?? `revive-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const source = kind === 'plugin'
    ? { kind: 'plugin:better-team' }
    : { kind: 'user' }
  return { id, role: 'user', content: [{ type: 'text', text }], source }
}

/**
 * 挂载 revive 能力。
 *
 * 契约：由包入口 lib/index.js 在总开关打开、本组 enabled !== false 时调用。
 * `group` 只含本组自己的键（reviveRoot / reviveSubagent / maxAttempts / …），
 * 包级配置（enabled / logFile / excludeSessions）已经不在里面。
 *
 * @param {any} ctx - 宿主上下文。
 * @param {Partial<typeof DEFAULTS> & { enabled?: boolean }} [group] - 本组配置（可能只给了一部分）。
 * @param {{
 *   log?: (level: string, message: string) => void,
 *   short?: (id: unknown) => string,
 *   isExcluded?: (sessionId: string) => boolean,
 *   service?: (name: string) => any,
 * }} [env] - 共享环境（shared.createEnv 造的）。老测试直接 apply(ctx, config) 时不存在。
 */
export function apply(ctx, group, env) {
  // 本组开关：显式 false 才跳过（缺省视为开，与包级默认一致）。
  if (group && group.enabled === false) return

  const config = { ...DEFAULTS, ...(group && typeof group === 'object' ? group : {}) }

  /** 短 id：env 有共享实现就用它，否则退回原来的前 8 位。 */
  const short = (id) => (env && typeof env.short === 'function' ? env.short(id) : String(id ?? '').slice(0, 8))

  /**
   * 该会话是否在包级排除名单里。
   *
   * 包级 `excludeSessions` 承诺「这些会话不会被任何能力干预」，
   * 所以复活也必须先看它 —— 用户在排除名单里写下的对话，不该被自动发「继续」。
   */
  const isExcluded = (sessionId) =>
    (env && typeof env.isExcluded === 'function' ? env.isExcluded(sessionId) : false)

  /**
   * 写日志：合并后统一走 env.log（宿主日志 + 可选的全局 logFile）。
   * env 不存在时（老测试形态）退回 ctx.logger；**本模块不再自己写日志文件**。
   */
  function log(level, message) {
    if (env && typeof env.log === 'function') {
      env.log(level, message)
      return
    }
    try {
      const fn = ctx.logger?.[level]
      if (typeof fn === 'function') fn.call(ctx.logger, `dead-revive: ${message}`)
    } catch {}
  }

  /** @type {Map<string, {attempts: number, timer: any}>} */
  const state = new Map()
  /** 硬失败只记一次，避免刷屏。 */
  const hardSeen = new Set()

  /**
   * 已知的子会话 id 集合。
   *
   * 为什么需要它（2026-12-05 事故）：最初用 `subagents.namesOf(agent)` 判树根，
   * 判不出来就「按成员处理」。结果根会话本身 namesOf 也会抛（它不在任何 subagent 树里），
   * 于是**根会话被误判成子智能体**，在 reviveRoot=false 的情况下照样被自动发「继续」，
   * 直接把这个对话打进了三次 UNKNOWN 失败。
   * 现在的规则反过来：**只有被证明是子会话的才救**，判不出来一律当根（不救）。
   */
  const childIds = new Set()

  /** 记录每个会话最近一次失败的分类，供 subagent/end 结算时查。 */
  const lastError = new Map()

  /**
   * 子会话 → 它的直接创建者会话 id。
   *
   * 用途（2026-12-11 修，P0-4「复活可见性」）：本插件把一个子 agent 复活之后，
   * **父完全不知道它又活了**。父只收到官方的 "X failed before it finished."，
   * 于是按"它死了"处理 —— 实测后果（2026-12-11 22:19–22:27 真实事故）：
   *   22:19 五个 scout 因 429 失败 → 本插件把它们冷恢复复活
   *   22:26 父判定「5 个 scout 死了 4 个」→ 重派 4 个替代品
   *   22:31 被复活的原版 scout 自己跑完了，交了完整报告
   *   → 两条线跑同一批任务，**重复劳动、烧双倍额度**
   * 所以复活成功后必须主动告诉父一声。
   */
  const parentOf = new Map()

  /**
   * 被显式中止的会话：这些会话**不允许被复活**。
   *
   * 2026-12-11 修（P0-2）：原来只有"取消定时器"还不够——
   * 定时器到点的瞬间可能正好赶上新一轮失败，定时器被排上但 agent 已经是
   * 「被人停掉」的状态。所以这里再记一个「已中止」标记，
   * revive() 见到它就直接放弃，且**必须等一次新的失败事件**才会清掉。
   */
  const abortedIds = new Set()

  /**
   * 撤销某个会话待执行的复活。
   * @param {string} id - 会话 id。
   * @param {string} why - 原因（写日志用）。
   */
  function cancelPending(id, why) {
    const st = state.get(id)
    if (st && st.timer) {
      clearTimeout(st.timer)
      st.timer = undefined
      log('info', `${short(id)} 已取消待执行的复活（${why}）`)
    }
    abortedIds.add(id)
  }

  /**
   * 沿创建关系向上检查：自己或任一祖先是否已被停止/中止。
   * 父被用户按停止后，已经先失败并排队的子任务也不能再冷恢复。
   */
  function isTreeAborted(id) {
    let cur = String(id ?? '')
    for (let depth = 0; cur && depth < 64; depth += 1) {
      if (abortedIds.has(cur)) return true
      const parent = parentOf.get(cur)
      if (!parent || parent === cur) break
      cur = parent
    }
    return false
  }

  /** 只看祖先（不含自己）：用于判断一次新的 agent/error 是否来自已停止的树。 */
  function hasAbortedAncestor(id) {
    let cur = parentOf.get(String(id ?? ''))
    for (let depth = 0; cur && depth < 64; depth += 1) {
      if (abortedIds.has(cur)) return true
      const next = parentOf.get(cur)
      if (!next || next === cur) break
      cur = next
    }
    return false
  }

  /**
   * 一个父/根被中止：撤销它自己与整棵后代树的待复活定时器，并打上终止标记。
   * 用 parentOf 同步覆盖已认识的直接后代；更深层通过 listDescendants 异步补全，
   * 即使补全还没回来，revive() 里的 isTreeAborted() 也会沿 parentOf 链再次拒绝。
   */
  function cancelSubtree(rootId, why) {
    const root = String(rootId)
    cancelPending(root, why)
    for (const [child, parent] of parentOf) {
      if (parent === root) cancelPending(child, why)
    }
    if (typeof ctx.subagents?.listDescendants === 'function') {
      void Promise.resolve()
        .then(() => ctx.subagents.listDescendants(root))
        .then((rows) => {
          for (const row of rows || []) {
            if (row && row.id) cancelPending(String(row.id), `祖先 ${short(root)}：${why}`)
          }
        })
        .catch(() => {})
    }
  }

  /** 这个 Agent 是不是（已确证的）子智能体。 */
  function isChild(agent) {
    const id = String(agent.id)
    if (childIds.has(id)) return true
    try {
      const names = ctx.subagents?.namesOf?.(agent)
      return names ? names.parent !== undefined : false
    } catch {
      return false
    }
  }

  /** 找出所有在世的树根，用于给已回收的子智能体做冷恢复。 */
  function liveRoots() {
    const roots = []
    let list = []
    try {
      list = ctx.agents.list()
    } catch {
      return roots
    }
    for (const agent of list) {
      if (!isChild(agent)) roots.push(agent)
    }
    return roots
  }

  /**
   * 数一个 Agent 收件箱里还有几条没被消费的输入。
   * 用途：自动复活之前先看人有没有已经手动接手（点「重试」/自己发消息），有就不抢。
   */
  function pendingInputCount(agent) {
    try {
      const inbox = agent && agent.inbox
      if (!inbox) return 0
      const a = Array.isArray(inbox.nextTurn) ? inbox.nextTurn.length : 0
      const b = Array.isArray(inbox.nextStep) ? inbox.nextStep.length : 0
      return a + b
    } catch {
      return 0
    }
  }

  /**
   * 复活成功后，主动告诉父一声。
   *
   * 2026-12-11 修（P0-4「复活可见性」）：父只收到官方的
   * "X failed before it finished."，**永远不会知道 X 后来又被救活了**。
   * 实测事故（2026-12-11 22:19–22:27）：
   *   五个 scout 因 429 失败 → 本插件冷恢复复活它们 → 父在 22:26 判定
   *   「死了 4 个」→ 重派 4 个替代品 → 22:31 原版自己跑完又交了一份报告
   *   → 同一批任务跑两遍，双倍额度。
   *
   * 用 `inject`（只入上下文、不唤醒驱动）而不是 followup：
   * 父可能正在忙，插队唤醒会打断它；注入后父下次准备 step 时自然读到。
   *
   * @param {string} childId - 被复活的子会话 id。
   * @param {string} how - 复活方式（在线 / 冷恢复），写进通知便于父判断。
   */
  function notifyParentRevived(childId, how) {
    if (!config.notifyParentOnRevive) return
    const parentId = parentOf.get(childId)
    // 根会话没有父，不用通知。
    if (!parentId || parentId === childId) return
    const parent = (() => {
      try {
        return ctx.agents.get(parentId)
      } catch {
        return undefined
      }
    })()
    if (!parent) {
      log('info', `子 ${short(childId)} 已复活，但父 ${short(parentId)} 不在注册表，无法通知`)
      return
    }
    const childShort = short(childId)
    const text = `[dead-revive] 子智能体 ${childShort} 之前报告的失败已被自动复活处理，它现在重新运行（${how}）。`
      + '如果你因为它"failed before it finished"而派了替代品，请先确认这个原版是否已经产出结果 —— '
      + '两路跑同一批任务会重复消耗额度。'
    try {
      parent.inject(reviveMessage(text, 'plugin'))
      log('info', `已通知父 ${short(parentId)}：子 ${childShort} 复活了（${how}）`)
    } catch (error) {
      log('warn', `通知父 ${short(parentId)} 失败：${String(error && error.message)}`)
    }
  }

  /**
   * 唤醒一个会话：在线直接 followup，已回收走树根冷恢复。
   * @param {string} targetSessionId - 目标会话 id。
   */
  async function revive(targetSessionId) {
    const shortId = short(targetSessionId)
    const text = config.reviveText
    // 2026-12-11 修（P0-2）：被显式中止过的会话不许复活。
    // 标记由「一次新的失败事件」清除（见 onAgentError），避免永久拉黑。
    if (isTreeAborted(targetSessionId)) {
      log('info', `跳过 ${shortId}：该会话或它的父会话已被中止，不自动复活`)
      return
    }
    let live
    try {
      live = ctx.agents.get(targetSessionId)
    } catch {
      live = undefined
    }

    if (live) {
      if (live.status !== 'idle') {
        log('info', `跳过 ${shortId}：还在运行（status=${live.status}）`)
        return
      }
      if (isTreeAborted(live.id)) {
        log('info', `跳过 ${shortId}：在线等待期间被中止`)
        return
      }
      // 收件箱里已经有待处理输入 → 说明人已经点了「重试」或自己发了消息，不要去抢。
      const pending = pendingInputCount(live)
      if (pending > 0) {
        log('info', `跳过 ${shortId}：收件箱已有 ${pending} 条待处理输入（人已经手动接手）`)
        return
      }
      for (const kind of ['plugin', 'user']) {
        try {
          live.followup(reviveMessage(text, kind))
          log('info', `已唤醒（在线·${kind}）${shortId}`)
          notifyParentRevived(targetSessionId, `在线·${kind}`)
          return
        } catch (error) {
          log('warn', `在线唤醒失败 ${shortId}（${kind}）：${String(error && error.message)}`)
        }
      }
    }

    for (const root of liveRoots()) {
      if (isTreeAborted(root.id) || isTreeAborted(targetSessionId)) break
      try {
        await ctx.subagents.sendMessage(
          root,
          targetSessionId,
          [{ type: 'text', text }],
          { signal: AbortSignal.timeout(20000) },
        )
        if (isTreeAborted(targetSessionId)) {
          log('info', `${shortId} 在冷恢复投递瞬间已被停止，不再通知父为复活`)
          return
        }
        log('info', `已唤醒（冷恢复）${shortId} via ${short(root.id)}`)
        notifyParentRevived(targetSessionId, '冷恢复')
        return
      } catch (error) {
        // 换下一个根继续试。
      }
    }
    log('warn', `叫不醒 ${shortId}：不在注册表，且树根冷恢复也失败`)
  }

  /**
   * 排队一次复活：冷却 + 指数退避 + 次数上限。
   * @param {string} id - 目标会话 id。
   * @param {boolean} isChildAgent - 是否已确证是子智能体。
   * @param {string} reason - 失败分类，仅用于日志。
   */
  function schedule(id, isChildAgent, reason) {
    if (!isChildAgent && !config.reviveRoot) {
      log('info', `根会话 ${short(id)} 失败，按配置不自动继续`)
      return
    }
    if (isChildAgent && !config.reviveSubagent) return

    const st = state.get(id) ?? { attempts: 0, timer: undefined }
    state.set(id, st)
    if (st.timer) return
    if (st.attempts >= config.maxAttempts) {
      log('warn', `${short(id)} 已自动复活 ${st.attempts} 次仍失败，停止（请人工接手）`)
      return
    }
    const delay = Math.min(
      config.initialDelayMs * Math.pow(config.backoffMultiplier, st.attempts),
      config.maxDelayMs,
    )
    st.attempts += 1
    log('info', `${short(id)} ${isChildAgent ? '子智能体' : '根会话'}（${reason}）→ ${Math.round(delay / 1000)}s 后第 ${st.attempts} 次复活`)
    st.timer = setTimeout(() => {
      st.timer = undefined
      revive(id).catch((error) => log('error', `复活异常：${String(error && error.message)}`))
    }, delay)
  }

  /** 主钩子：任何 Agent 的整轮失败都会到这里。 */
  function onAgentError(payload) {
    let agent = payload && payload.agent
    let error = payload && payload.error
    if (!agent) {
      try {
        agent = ctx.agents.currentInitiator?.()
      } catch {
        agent = undefined
      }
    }
    if (!agent) return
    const { kind, text, code } = classifyError(error)
    const id = String(agent.id)
    // 包级排除优先于一切：被排除的会话连"失败"都不处理（不发「继续」、不记账）。
    // 同时按 agent id 和它所属的 session id 判一次 —— 排除名单写的是会话 id。
    const sid = agent && agent.session ? String(agent.session.id) : id
    if (isExcluded(id) || isExcluded(sid)) return
    // 已随父被停止的子树：后续失败也不再排队复活；整棵树要人工重新开始时才会解除。
    if (hasAbortedAncestor(id)) {
      log('info', `${short(id)} 的祖先已被停止，本次失败不再自动复活`)
      return
    }
    // 2026-12-11 修（P0-2）：一次**新的**失败事件说明这个 agent 又开始跑活了，
    // 之前的"被中止"标记可以清掉了（否则它将永远不被复活）。
    abortedIds.delete(id)
    // 记下分类，subagent/end 结算时还要用（那时 agent 可能已经被回收）。
    if (lastError.size > 500) lastError.clear()
    lastError.set(id, kind)
    if (kind === 'hard') {
      if (!hardSeen.has(id)) {
        hardSeen.add(id)
        log('warn', `${short(id)} 不可重试的硬失败${code ? `（${code}）` : ''}，不自动复活：${text.slice(0, 160)}`)
      }
      return
    }
    if (kind === 'unknown') {
      log('info', `${short(id)} 未分类失败${code ? `（${code}）` : ''}，不自动复活：${text.slice(0, 160)}`)
      return
    }
    schedule(id, isChild(agent), kind)
  }

  ctx.on('agent/error', onAgentError)

  /** 子智能体开始：登记为「已确证是子会话」。 */
  ctx.on('subagent/start', (info) => {
    if (info && info.id) childIds.add(String(info.id))
    // 每次出现新的 start，说明这是新的运行（不是被停止的那次）；解除它自己的墓碑。
    if (info && info.id) abortedIds.delete(String(info.id))
  })

  /**
   * 子智能体结算：这是判断「子智能体死了」最权威的钩子
   * （agent/error 对根会话也会响，这个不会）。
   */
  ctx.on('subagent/end', (info) => {
    if (!info || !info.id) return
    const id = String(info.id)
    childIds.add(id)
    // 记下直接创建者，复活成功时要用它给父发通知（P0-4 复活可见性）。
    if (info.parentSessionId) parentOf.set(id, String(info.parentSessionId))
    // 2026-12-11 修（P0-2，最要命的一条）：子 agent 被**中止**时，
    // 必须把已经排队的复活定时器撤掉。
    // 原来这里对 stopReason !== 'error' 直接 return，于是：
    //   子 agent 软失败 → 排了 15s 定时器
    //   → 用户点「停止」，cascade-stop 把子 agent 停掉（turn/end = aborted）
    //   → 这里 return 掉了，定时器还在
    //   → 15 秒后这个刚被停掉的 agent 被 followup 复活，继续烧 token
    // 也就是说：**用户的「停止」被本插件撤销**。两个插件一起装就互相打架。
    if (info.stopReason === 'aborted') {
      cancelPending(id, '子智能体被中止')
      return
    }
    if (info.stopReason !== 'error') return
    const kind = lastError.get(id)
    if (kind === 'hard') {
      log('warn', `${short(id)} 子智能体额度/鉴权类失败，不自动复活`)
      return
    }
    if (kind !== 'soft') {
      log('info', `${short(id)} 子智能体失败但分类未知，不自动复活`)
      return
    }
    schedule(id, true, 'soft')
  })

  // ── 全局并发闸门 ────────────────────────────────────────────────────────
  // 挂在官方 `llm/stream` 瀑布上：请求进模型之前先排队，把「在飞请求数」压到
  // maxConcurrentRequests 以下。它是**硬上限**：
  //   - 排队超过 gateMaxWaitMs 只记一次警告，绝不无槽放行（不再突破上限）；
  //   - 请求的 AbortSignal 一取消，立刻退出等待，不再调用下游；
  //   - 拿到槽后若已取消，也立即归还槽、不调用下游。
  // 代价是极端情况下请求会一直排队，直到有槽或被用户取消；这是有意的取舍。
  const gate = (() => {
    const capacity = Math.max(0, Math.floor(Number(config.maxConcurrentRequests) || 0))
    if (capacity === 0) return null
    let active = 0
    let queued = 0
    let peak = 0
    const waiters = []
    const abortReason = (signal) => signal.reason ?? new Error('aborted while waiting for LLM request slot')

    /** 申请一个槽位；成功返回 true 并持有槽，被取消则 reject（不持有槽）。 */
    function acquire(signal) {
      if (signal && signal.aborted) return Promise.reject(abortReason(signal))
      if (active < capacity) {
        active += 1
        if (active > peak) peak = active
        return Promise.resolve(true)
      }
      queued += 1
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject, signal, settled: false, warnTimer: undefined, onAbort: undefined }
        entry.warnTimer = setTimeout(() => {
          if (!entry.settled) {
            log('warn', `闸门排队已超过 ${Math.round(config.gateMaxWaitMs / 1000)}s，仍在等待（当前在飞 ${active}/${capacity}，排队 ${queued}）；不会放行越过上限`)
          }
        }, Math.max(1, Number(config.gateMaxWaitMs) || 1))
        if (typeof entry.warnTimer.unref === 'function') entry.warnTimer.unref()
        entry.onAbort = () => {
          if (entry.settled) return
          entry.settled = true
          clearTimeout(entry.warnTimer)
          const i = waiters.indexOf(entry)
          if (i >= 0) waiters.splice(i, 1)
          queued = Math.max(0, queued - 1)
          log('info', `闸门排队请求已取消，离开队列（当前在飞 ${active}/${capacity}，排队 ${queued}）`)
          reject(abortReason(signal))
        }
        if (signal) signal.addEventListener('abort', entry.onAbort, { once: true })
        waiters.push(entry)
      })
    }
    /**
     * 归还槽位并把队列里的下一个唤醒。
     *
     * 2026-12-11 修（P0-3）：原来的写法是
     *   active -= 1;  const entry = waiters.shift(); if (entry) { entry.resolve(true) }
     * 等待者拿到 true 后会在 llm/stream 的 finally 里**再调一次 release()**，
     * 于是每次交接让 active 净少 1 —— 计数永久性下偏，闸门越跑越松：
     * 实测 10 个槽位 + 5 次交接后 active 显示 0，实际还有 5 个在飞，
     * 新请求全被直接放行，真实并发冲到 13 > 容量 10，429 重新成片出现，
     * 而日志里的"在飞 9/10"看起来一切正常。
     *
     * 正确写法：**槽位直接交给等待者，active 不减**；
     * 只有没有等待者时（真正结束一个请求）才减。
     */
    function release() {
      const entry = waiters.shift()
      if (entry) {
        clearTimeout(entry.warnTimer)
        if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort)
        if (entry.signal && entry.signal.aborted) {
          // 槽位交接前恰好被取消：不把它交给这个等待者，继续找下一个。
          queued = Math.max(0, queued - 1)
          return release()
        }
        queued = Math.max(0, queued - 1)
        // 槽位所有权直接转移给等待者，active 保持不变。
        entry.settled = true
        entry.resolve(true)
        return
      }
      active = Math.max(0, active - 1)
    }
    /** 用完这么久之后打一行统计，便于判断闸门是不是真在起作用。 */
    let sinceLog = Date.now()
    function noteStart(waitedMs) {
      if (waitedMs < 200) return
      if (Date.now() - sinceLog < 60000) return
      sinceLog = Date.now()
      log('info', `闸门统计：在飞 ${active}/${capacity}，排队 ${queued}，历史峰值 ${peak}，本请求等了 ${Math.round(waitedMs / 1000)}s`)
    }
    return { acquire, release, noteStart, capacity }
  })()

  if (gate) {
    ctx.on('llm/stream', (options, next) => {
      return (async function* gated() {
        const t0 = Date.now()
        const signal = options && options.signal
        let held = false
        try {
          held = await gate.acquire(signal)
          if (signal && signal.aborted) throw signal.reason ?? new Error('aborted')
          gate.noteStart(Date.now() - t0)
          yield* next()
        } finally {
          if (held) gate.release()
        }
      })()
    })
  }

  /**
   * 真正跑完一轮成功 → 把计数清零，下次再死可重新给满次数。
   *
   * 2026-12-11 修（P1-4）：原来是在 `agent/status` 变 idle 时清零。
   * 但"变 idle"不等于"成功"——**被复活后的那一轮跑完也会变 idle**，
   * 于是计数被清掉，下次失败又从 0 开始，同一个 agent 可以被无限复活
   * （实测 maxAttempts=2 时跑了 6 次复活）。每多复活一轮，就多撤销一次
   * 用户的「停止」，也白烧一轮额度。
   *
   * 正确的清零信号是「这一轮真的成功结束」：
   *   - 根会话：session 的 turn/end reason=completed
   *   - 子会话：同上（子会话的 turn/end 也会发）
   */
  ctx.on('session/event', (session, event) => {
    if (!session || !event || event.type !== 'turn/end') return
    const reason = event.data && event.data.reason
    const id = String(session.id)
    if (reason && reason.kind === 'aborted') {
      // 用户按父/子停止、或级联把子以 parent 原因停掉：撤销整棵子树待执行的复活。
      const cause = (reason.reason && reason.reason.kind) || 'unknown'
      if (cause === 'user' || cause === 'parent' || cause === 'disposed') {
        cancelSubtree(id, `会话 ${short(id)} 被中止（${cause}）`)
        const st = state.get(id)
        if (st) {
          st.timer = undefined
        }
        log('info', `${short(id)} 被中止（${cause}），撤销子树待执行的复活`)
      }
      return
    }
    if (!reason || reason.kind !== 'completed') return
    const st = state.get(id)
    if (st) {
      state.delete(id)
      abortedIds.delete(id)
      log('info', `${short(id)} 成功完成一轮，复活计数已清零`)
    }
    hardSeen.delete(id)
    lastError.delete(id)
  })

  ctx.effect(
    () => () => {
      for (const st of state.values()) {
        if (st.timer) clearTimeout(st.timer)
      }
      state.clear()
    },
    'dead-revive: clear pending revives',
  )

  log('info', `已挂载 v${REVIVE_VERSION}（maxAttempts=${config.maxAttempts}, 首次延迟=${config.initialDelayMs}ms, 退避=×${config.backoffMultiplier}, 根会话=${config.reviveRoot}, 并发闸门=${config.maxConcurrentRequests || '关'}）`)
}
