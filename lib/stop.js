/**
 * better-team / stop —— 按「停止」= 级联停掉整棵子树（原插件 cascade-stop）
 *
 * ## 这个模块补的是官方哪个缺口
 *
 * 官方两个入口的行为不一致（已逐条核实到 DSH 源码，2026-12-11）：
 *
 * 1. GUI 的「停止」按钮走 `session/cancel`，官方接口描述原文：
 *      "Cancel one active Agent turn without dropping its pending inbox."
 *    服务端实现（packages/api/session-controller/src/commands.ts）：
 *      agent.cancel({ kind: 'user' }, { keepInbox: true })
 *    → **只取消这一个会话的当前回合，不级联到它派出去的子会话。**
 *
 * 2. DSH 其实有级联，但只接在「关闭/归档会话」上：
 *      packages/subagent/src/archive-admission.ts
 *        ctx.on('workspace/session-stop', ({ sessionId }) => {
 *          for (const child of runningDescendants(sessionId)) child.cancel({ kind: 'parent' })
 *        })
 *    → 归档会话会停子 agent；**按停止不会**。
 *
 * 本模块就是把上面这段官方逻辑，从「归档会话」挪到「回合被中止」上。
 *
 * ## 合并说明
 *
 * 原插件名 cascade-stop，合并进 dsh-better-team 后行为不变：
 * 判定条件、触发时机、cancel 配方、日志文案全部逐字保留，
 * 只替换了三处**来源**——配置改由包入口传进来的 stopTree 组提供、
 * 日志改走共享 env（不再自己开日志文件）、短 id 改走共享 env。
 * 原来的 enabled / logFile 键已上移为包级配置（见 config.js / shared.js），
 * 本模块不再持有它们。
 *
 * ## 为什么照抄官方，而不是自己发明（2026-12-11 踩过的两个坑）
 *
 * ### 坑 1：`interrupt` 停不住
 * `ctx.subagents.interrupt()` 走 manager.ts 的这一行：
 *      activation.handle.agent.cancel({ kind }, { keepInbox: true })
 * `keepInbox` 是**官方写死的**，插件改不了。后果（agent-loop/src/agent.ts）：
 *      cancel() 不清 inbox、不清 wakeRequested；回合收尾时
 *      `if (wakeRequested && this.inbox.hasPending) this.wakeDriver()`
 * → **收件箱里还有排队输入的子 agent，被 interrupt 后会自己又开一轮**，
 *   「停」根本没停住，只是打断了一下当前回合。
 *
 * ### 坑 2：`drainDescendants` 会把整棵树永久关掉
 * `ctx.subagents.drainDescendants([root])` 语义是
 * "Close admission and stop all instances in the selected subagent trees"，
 * 实现（manager.ts）：
 *      for (const root of roots) this.closingRoots.add(root)
 * 而 `closingRoots` 只在 **根 agent 离开注册表**（agent/disposed）时才清理。
 * → 排空之后，**这个会话再也派不出子 agent 了**（连发消息给树成员都会被拒：
 *    "subagent tree ... is draining; the operation was not admitted"）。
 *   这比原问题更糟。**本插件因此不使用 drainDescendants。**
 *
 * ### 正解：官方归档路径用的那一行
 *      child.cancel({ kind: 'parent' })      ← 不带 options，keepInbox 默认 false
 * 于是 cancel() 会：
 *      this.inbox.clear()        // 清掉排队输入 → 不会再自我唤醒
 *      this.phase.wakeRequested = false
 *      this.phase.abort.abort(cause)   // 打断当前回合
 * → **真停**，而且**不碰树的门**，会话还能继续用。
 *
 * ## 怎么找到「这个会话派出去的所有后代」（含孙子）
 *
 * 用官方 `ctx.subagents.listDescendants(sessionId)`：
 * 它从**任意**会话出发，沿 durable catalog（会话日志）递归向下，
 * 每行带 `parentId`、任意深度，且**不要求中间的 agent 还活着**
 * （读的是持久化的 catalog，不是活的注册表）。
 * → 中间的子被回收了，孙子照样能查到。
 *
 * ## 怎么判断「还在跑」
 *
 * **不能用 `listDescendants().activity`**——它的真实含义是
 * "这个 session 还存在于会话库里"（list-children.ts：
 *   activity: sessions.get(entry.id) === undefined ? 'inactive' : 'running'），
 * 跟 agent 是否在跑无关。真正的判据是 `ctx.agents.get(id)?.status === 'running'`。
 *
 * ## 边界与安全
 *
 * - 只在「回合被中止」时触发；正常完成（completed）与回合失败（error）都不动。
 * - 一个分支取消失败不影响其它分支（逐个 try/catch）。
 * - dryRun: true 时只记日志不真停，用来验证判定是否准确。
 * - probeSessionId：指定会话 id，挂载后立刻对它跑一次级联（实机验证用）。
 *
 * ## 依赖
 *
 * 只用 `ctx.agents` / `ctx.subagents` 两个**必定存在**的服务，
 * 且这两个已在包入口 index.js 的 inject 里声明（Cordis 的 ctx.<name>
 * 未声明就直接抛 `cannot get property "xxx" without inject`，2026-12-11 实测踩过）。
 * 本模块不用团队任务板和模型路由，所以不需要 env.service() 这类可选取用。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * 本模块默认值。
 * 全局的 enabled / logFile / excludeSessions 已上移到 config.js，
 * 所以这里只剩模块自己的两个键；patch 层给的是整体替换，因此必须给全量。
 */
export const DEFAULTS = Object.freeze({
  /** true = 只记日志不真停（验证判定用）。 */
  dryRun: false,
  /**
   * 手动触发级联的会话 id（会话 id 或其前 8 位）。
   * 填了之后插件会在挂载后立刻对这棵会话树跑一次级联（用于实机验证）。
   * 平时保持空字符串。
   */
  probeSessionId: '',
})

/**
 * 挂载本模块（由包入口 apply 调用）。
 * @param {any} ctx - 宿主上下文。
 * @param {Partial<typeof DEFAULTS> & { enabled?: boolean }} [group] - stopTree 组的配置。
 * @param {any} [env] - 共享环境（log / short）；老测试是两参调用，所以可省略。
 */
export function apply(ctx, group, env) {
  const config = { ...DEFAULTS, ...(group && typeof group === 'object' ? group : {}) }
  // 组级开关：包入口也会先判一次，这里再判一次，单模块测试直接调 apply 时也成立。
  if (group && group.enabled === false) return

  /**
   * 兜底日志：env 不存在时（老测试、直接调 apply）才走这里。
   * 与合并前完全一致——ctx.logger 为辅、文件为主；logFile 现在通常不存在，
   * 缺失时自然只写 ctx.logger。
   */
  function fallbackLog(level, message) {
    const line = `${new Date().toISOString()} [${level}] ${message}`
    try {
      const fn = ctx.logger?.[level]
      if (typeof fn === 'function') fn.call(ctx.logger, `cascade-stop: ${message}`)
    } catch {}
    if (!config.logFile) return
    try {
      mkdirSync(dirname(config.logFile), { recursive: true })
      appendFileSync(config.logFile, `${line}\n`, 'utf8')
    } catch {}
  }

  /** 兜底短 id：env.short 不存在时用。 */
  function fallbackShort(id) {
    return String(id ?? '').slice(0, 8)
  }

  /** 写日志：优先用共享 env（统一前缀与统一日志文件）。 */
  const log = (level, message) =>
    (env && typeof env.log === 'function' ? env.log(level, message) : fallbackLog(level, message))

  /** 短 id：优先用共享 env。 */
  const short = (id) => (env && typeof env.short === 'function' ? env.short(id) : fallbackShort(id))

  /**
   * 该会话是否在包级排除名单里。
   *
   * 为什么要有：包级 `excludeSessions` 的承诺是「这些会话不会被任何能力干预」，
   * 所以级联停子树也必须先看它 —— 否则"排除了还被停"就是打自己的脸。
   * 注意是**前缀匹配**，只命中列出来的那个会话本身（见 README 的已知边界）。
   */
  const isExcluded = (sessionId) =>
    (env && typeof env.isExcluded === 'function' ? env.isExcluded(sessionId) : false)

  /**
   * 某棵会话树下真正在跑的后代（任意深度，含孙子）。
   *
   * 用官方 `listDescendants`：它沿 durable catalog 递归向下，
   * **不要求中间的 agent 还活着**（子被回收了，孙子照样查得到）。
   *
   * @param {string} sessionId - 会话 id。
   * @returns {Promise<any[]>} 在跑的 Agent 列表。
   */
  async function runningDescendants(sessionId) {
    let rows = []
    try {
      rows = (await ctx.subagents.listDescendants(sessionId)) || []
    } catch (error) {
      log('warn', `列后代失败（${short(sessionId)}）：${String(error && error.message)}`)
      return []
    }
    const running = []
    for (const row of rows) {
      if (!row || row.kind !== 'child') continue
      const agent = ctx.agents.get ? ctx.agents.get(row.id) : undefined
      if (agent === undefined) continue
      // 真实判据：agent 在注册表里且 status==='running'；
      // v1.1.2 追加：已经 idle 但收件箱里还压着排队输入的子孙也要取消——
      // cancel({kind:'parent'}) 不带 options 会清空它们的 inbox/wakeRequested，防止之后自己又醒来跑。
      const inbox = agent.inbox
      const pending = inbox
        ? (inbox.nextTurn?.length || 0) + (inbox.nextStep?.length || 0)
        : 0
      if (agent.status === 'running' || pending > 0) running.push(agent)
    }
    return running
  }

  /**
   * 把某个会话的整棵子树停掉。
   * @param {string} sessionId - 会话 id。
   * @param {string} why - 触发原因（写日志用）。
   */
  async function cascade(sessionId, why) {
    // 包级排除优先于一切：被排除的会话，连级联也不做。
    if (isExcluded(sessionId)) {
      log('info', `会话 ${short(sessionId)} 被中止（${why}）：在排除名单里，不级联`)
      return
    }
    const running = await runningDescendants(sessionId)
    if (running.length === 0) {
      log('info', `会话 ${short(sessionId)} 被中止（${why}）：没有在跑的后代，无需级联`)
      return
    }
    const names = running.map((a) => short(a.id)).join(', ')
    if (config.dryRun) {
      log('info', `[dryRun] 会话 ${short(sessionId)} 被中止（${why}）：本应停掉在跑的子 agent（${names}）`)
      return
    }

    let stopped = 0
    let failed = 0
    for (const child of running) {
      try {
        // 官方归档路径用的就是这一行：不带 options → keepInbox=false →
        // inbox 被清、wakeRequested 被清 → 子 agent 不会再自己开新一轮。
        child.cancel({ kind: 'parent' })
        stopped += 1
      } catch (error) {
        failed += 1
        log('warn', `取消子 agent ${short(child.id)} 失败：${String(error && error.message)}`)
      }
    }
    log(
      'info',
      `会话 ${short(sessionId)} 被中止（${why}）：已停掉 ${stopped} 个在跑的后代（${names}）`
        + `${failed > 0 ? `，${failed} 个失败` : ''}`,
    )
  }

  /**
   * 回合结束事件：只有「被中止」才级联。
   * 正常完成（completed）与回合失败（error）一律不碰子智能体。
   */
  ctx.on('session/event', (session, event) => {
    if (!session || !event || event.type !== 'turn/end') return
    const reason = event.data && event.data.reason
    if (!reason || reason.kind !== 'aborted') return
    const cause = (reason.reason && reason.reason.kind) || 'unknown'
    // v1.1.2：只对「用户按停止」或「父级已停止的级联」收子树。
    // hook 中止（内部钩子中止单回合）与 disposed（正常销毁收尾）不在这里扩大范围。
    if (cause !== 'user' && cause !== 'parent') {
      log('info', `会话 ${short(session.id)} 回合被中止（${cause}）：不是用户/父级停止，不级联`)
      return
    }
    void cascade(session.id, `回合被中止：${cause}`).catch((error) => {
      log('error', `级联失败：${String(error && error.message)}`)
    })
  })

  log('info', `已挂载（dryRun=${config.dryRun}）`)

  // 实机验证入口：指定会话 id 就立刻对它跑一次级联。
  if (config.probeSessionId) {
    void (async () => {
      try {
        const all = ctx.agents.list() || []
        const target = all.find(
          (a) => a && a.session && String(a.session.id).startsWith(String(config.probeSessionId)),
        )
        if (!target) {
          log('warn', `[probe] 没找到会话 ${config.probeSessionId}；现有会话：${all.map((a) => String(a.session?.id).slice(0, 8)).join(',')}`)
          return
        }
        const sid = target.session.id
        log('info', `[probe] 对会话 ${short(sid)} 手动触发一次级联`)

        // 先把运行时 API 探明写下来（inject 漏声明就会在这一步暴露）。
        const api = {
          listDescendants: typeof ctx.subagents?.listDescendants === 'function',
          rootOf: typeof ctx.subagents?.rootOf === 'function',
          interrupt: typeof ctx.subagents?.interrupt === 'function',
          drainDescendants: typeof ctx.subagents?.drainDescendants === 'function',
          agentsGet: typeof ctx.agents?.get === 'function',
        }
        log('info', `[probe] 运行时 API：${JSON.stringify(api)}`)

        // 把 durable catalog 与真实 running 状态对照着打出来。
        const rows = await ctx.subagents.listDescendants(sid)
        const detail = rows.map((row) => {
          const agent = ctx.agents.get(row.id)
          return `${short(row.id)}@d${row.depth}(activity=${row.activity},status=${agent ? agent.status : '不在注册表'})`
        })
        log('info', `[probe] 后代清单（${rows.length}）：${detail.join(' | ') || '无'}`)

        await cascade(sid, 'probe 手动触发')
      } catch (error) {
        log('warn', `[probe] 失败：${String(error && error.message)}`)
      }
    })()
  }
}
