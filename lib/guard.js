/**
 * DSH Better Team · guard —— 智能团队协调器（原插件 team-supervisor）
 *
 * ## 这个模块补的是官方的哪几处缺口
 *
 *  A. 【父回合早退：主对话先返回了，子对话还没跑完】
 *     父的回合正常结束时，它派出去的子 agent 继续独立跑。
 *     官方注释：*"Creation descendants continue independently"*。
 *     官方 headless 宿主的正确做法（packages/subagent/README.zh.md）：
 *       "Headless 宿主交替等待 `agent.whenIdle()` 与 `waitForTreeWork(agent)`，
 *        直至没有子级工作"
 *     → 也就是说**等待是宿主的责任**，TUI 这条路没人做。
 *     本模块用 `agent/turn-stopping`（**这个事件是被 await 的**，
 *     agent-loop/src/agent.ts: `await this.dispatch.serial('agent/turn-stopping', ...)`）
 *     把父的回合**按住**，直到子树里没有在跑的工作为止。
 *
 *  B. 【无自动 owner 释放：子 agent 死了，它认领的任务永远卡在 in_progress】
 *     官方文档自己写明（packages/dsh-agent-team/README.md）：
 *       "No automatic ownership release — inactivity, interruption, process exit,
 *        and failed work do not release a task owner."
 *     死掉的 owner 自己发不出 release（authorizeOwner 只认"owner 本人或 Lead"），
 *     任务就永久卡住，阻塞整棵树。
 *     → 本模块定期巡检任务板：owner 已经不在注册表里（真的死了）的 in_progress 任务，
 *       由 Team Lead 代为 release，退回 pending 可被重新认领。
 *
 *  C. 【无心跳：子 agent 卡死不结算 → 永远烧 token】
 *     DSH 全链路没有"子 agent 心跳"。provider 层只有"流空闲超时"（默认 300s）
 *     和"HTTP 请求超时"（**没有默认值，不配不生效**），它们管的是"一次模型请求"，
 *     不是"一个子 agent 的一生"。子 agent 可以无限期停在 running 状态。
 *     → 本模块加心跳检测（保守阈值），**默认只报告不自动停**——
 *       长任务是合法的，误杀正在干活的子 agent 比不杀更糟。
 *
 *  D. 【附带：收尾前提醒】父回合要收尾时，若还有「派出去但没完成」的子任务，
 *     用 steer 提醒父，逼它在「补做」或「点名缺口」之间做一个（详见 DEFAULTS 注释）。
 *
 * ## 与原插件的关系
 *
 * 原插件名 team-supervisor，合并进 dsh-better-team 后行为不变：
 * 判断条件、边界处理、中文注释 1:1 照搬；只改了四个"来源"——
 *
 *   1. 配置来源：模块只接收 group（本文件 DEFAULTS 的键），
 *      `enabled` / `logFile` / `excludeSessions` 三项已上移到全局配置（lib/config.js），
 *      模块内部不再读它们。
 *   2. 日志来源：改用共享 env.log(level, message)，**不再自己写日志文件**。
 *   3. 排除名单来源：改用 env.isExcluded(sessionId)（全局 excludeSessions 由 shared.js 实现）；
 *      **env 不存在时退回空实现 `() => false`**（老测试就是这么调 apply 的，一律不排除）。
 *   4. 可选服务 agentTeams：优先 env.service('agentTeams')，其次才尝试 ctx.agentTeams；
 *      两者都取不到时只记一条 warn，任务板相关能力降级为跳过，不抛错、不刷日志。
 *
 * 两处**有意改名**（与"行为不变"的唯一出入，都是身份标识，不影响判定逻辑）：
 * 1. steer 消息的 source.kind 从 `plugin:team-supervisor` 改成 `plugin:better-team`
 *    —— v4 要求 source.kind 是**生产者自己**的 kind，现在的生产者是这个包；
 *    继续用旧名会让"这是谁写的消息"对不上帐（dead-revive 当年就因为写错 source 整轮崩过）。
 * 2. 提醒正文前缀从 `[team-supervisor]` 改成 `[better-team]`，同上。
 */

/** 模块自己的默认值。patch 层整体替换，所以这里给全量。 */
export const DEFAULTS = Object.freeze({
  /** 能力 A：按住父回合，等子树工作完成。 */
  holdParentTurn: true,
  /** 能力 A：最多按住父回合多久（毫秒）。0 = 不限制。 */
  maxHoldMs: 30 * 60 * 1000,
  /** 能力 B：巡检任务板，回收无主任务。 */
  rescueStuckTasks: true,
  /** 能力 B：巡检间隔（毫秒）。 */
  rescueScanMs: 60 * 1000,
  /** 能力 C：子 agent 心跳检测。 */
  heartbeatWatch: true,
  /** 能力 C：心跳阈值（毫秒）：子 agent 连续这么久没有任何进展就算可疑。 */
  heartbeatIntervalMs: 30 * 60 * 1000,
  /** 能力 C：扫描间隔（毫秒）。 */
  heartbeatScanMs: 60 * 1000,
  /** true = 心跳判定为卡死后自动把它停掉；false = 只报告。 */
  autoStopStalled: false,
  /**
   * 能力 D：父回合要收尾时，若还有「派出去但没完成」的子任务，
   * 最多提醒父几次（0 = 关闭这项检查）。
   *
   * 为什么需要：能力 A 只判「子树里还有没有在跑的成员」。
   * 但失败的子 agent 早已不在注册表 —— 只看「在不在跑」会漏掉，
   * 父就会把失败任务当成已完成交付（2026-12-11 实测：3 个 scout 因额度失败，
   * 父 23:04 输出「都做完了」，实际那 3 个任务没做完）。
   *
   * 用 steer 提醒会让本回合**不结束**、机器重读收件箱再跑一步，
   * 于是父必须在「补做」或「明确点名缺口」之间做一个，不能装作全好了。
   * 有次数上限是为了防自激死循环。
   */
  maxRemindAttempts: 2,
})

/**
 * 挂载本模块。
 * @param {any} ctx - 宿主上下文。
 * @param {Partial<typeof DEFAULTS> & { enabled?: boolean }} group - 本组配置（全局键已剔除）。
 * @param {any} [env] - 共享环境：{ log, short, isExcluded, service }；老测试可以不给。
 */
export function apply(ctx, group, env) {
  const config = { ...DEFAULTS, ...(group || {}) }
  if (group && group.enabled === false) return

  /**
   * 写日志：走共享 env（shared.js 的 createEnv，宿主日志 + 可选 logFile）。
   * env 不存在时退回宿主日志，**不再自己写文件**（logFile 已上移全局）。
   */
  const log = env && typeof env.log === 'function'
    ? (level, message) => env.log(level, message)
    : (level, message) => {
        try {
          const fn = ctx.logger?.[level]
          if (typeof fn === 'function') fn.call(ctx.logger, `[guard] ${message}`)
        } catch {}
      }

  /** 短 id：同样来自 env；env 不存在时退回本地实现（前 8 位）。 */
  const short = env && typeof env.short === 'function'
    ? (id) => env.short(id)
    : (id) => String(id ?? '').slice(0, 8)

  /**
   * 这个会话是否在全局排除名单里（含其子树）。
   *
   * 注意：原来的 `excludeSessions` 已上移到全局配置，所以**这里不再从 config 读**，
   * 统一交给 env.isExcluded（由 lib/shared.js 按全局 excludeSessions 前缀匹配）。
   * env 不存在时退回空实现：不排除任何会话。
   * @param {string} sessionId - 会话 id。
   * @returns {boolean} 是否排除。
   */
  const isExcluded = env && typeof env.isExcluded === 'function'
    ? (sessionId) => env.isExcluded(sessionId)
    : () => false

  /**
   * Team 任务板（可选服务）。
   *
   * 为什么不直接 `ctx.agentTeams`：本包只 inject 了 agents / subagents，
   * 没声明的服务直接访问会抛 `cannot get property "agentTeams" without inject`。
   * 所以先问 env.service（shared.js 内部用 ctx.get() 可选查找），取不到再兜底试一次直接访问。
   * 都拿不到 → 记一条 warn（只此一次），任务板相关能力降级为跳过。
   */
  const teams = (env && env.service ? env.service('agentTeams') : undefined)
    || (() => { try { return ctx.agentTeams } catch { return undefined } })()

  if (!teams) {
    // 只记一次；之后 sweepTasks 每个扫描周期都会直接 return，不再刷屏。
    log('warn', '团队任务板不可用（ctx.agentTeams 不存在），回收无主任务与读任务板的能力降级为跳过')
  }

  /** 活着的 Agent 列表。 */
  function liveAgents() {
    try {
      return ctx.agents.list() || []
    } catch {
      return []
    }
  }

  /** 某棵树下真正在跑的后代（用真实 agent 状态）。 */
  async function runningDescendants(rootSessionId) {
    const subagents = ctx.subagents
    if (!subagents || typeof subagents.listDescendants !== 'function') return []
    let rows = []
    try {
      rows = (await subagents.listDescendants(rootSessionId)) || []
    } catch {
      return []
    }
    return rows.filter((row) => {
      if (!row || row.kind !== 'child') return false
      const agent = ctx.agents.get ? ctx.agents.get(row.id) : undefined
      return agent !== undefined && agent.status === 'running'
    })
  }

  /** 所有活着的树根（lead）。 */
  function liveRoots() {
    const roots = []
    for (const agent of liveAgents()) {
      if (!agent) continue
      try {
        if (ctx.subagents.rootOf(agent) === agent) roots.push(agent)
      } catch {
        // 不是树的成员，跳过。
      }
    }
    return roots
  }

  // ────────────────────────────────────────────────────────────────────
  // 能力 D：子任务失败可见性 —— 「子没跑完，父不许当成功收尾」
  // ────────────────────────────────────────────────────────────────────
  /**
   * 派出去的每个子 agent 及其最终结局。
   *
   * 为什么需要它（2026-12-11 用户当面纠正，实测事故）：
   * 能力 A 只判「子树里还有没有在跑的成员」。但真实事故是：
   *   3 个 scout 在 22:52–22:57 因额度耗尽失败 → 早已不在注册表
   *   → 23:04 父回合收尾时「没有在跑的后代」判断为真 → 钩子放行
   *   → 父**把失败的 3 个任务当成已完成**，输出「都做完了」交付。
   * 也就是说：只看「在不在跑」不够，还必须知道「跑完的成没成」。
   *
   * 官方 `subagent/end` 的 `stopReason` 正是这个权威信号：
   *   completed → 正常完成；error / aborted / max-tokens / refusal → 没完成。
   * 而 `subagent/end` 的载荷带 `parentSessionId`，所以能把结局记到父名下。
   */
  const dispatched = new Map()
  /** 子会话 → 直接创建者会话 id（用于把任意深度的失败后代归到树根）。 */
  const parentOf = new Map()

  ctx.on('subagent/start', (info) => {
    if (!info || !info.id) return
    // 合并了原来「能力 C」的进展打点：同一次事件只注册一个监听器，
    // 免得依赖 Cordis 支持多监听器，也让单测的 Map 桩不会互相覆盖。
    touch(String(info.id))
    if (info.parentSessionId) parentOf.set(String(info.id), String(info.parentSessionId))
    dispatched.set(String(info.id), {
      parentId: info.parentSessionId ? String(info.parentSessionId) : undefined,
      status: 'running',
      stopReason: undefined,
      reminders: 0,
      at: Date.now(),
    })
  })

  ctx.on('subagent/end', (info) => {
    if (!info || !info.id) return
    const id = String(info.id)
    lastProgress.delete(id)   // 合并原来「能力 C」的清理
    const prev = dispatched.get(id) || {}
    if (info.parentSessionId) parentOf.set(id, String(info.parentSessionId))
    const stop = info.stopReason
    // v1.1.2：用户主动停止（aborted）不是失败，不进入提醒清单；
    // completed = 正常完成，其余（error/max-tokens/refusal）才记为「未完成」。
    const status = stop === 'completed' ? 'ok' : stop === 'aborted' ? 'stopped' : 'failed'
    dispatched.set(id, {
      parentId: info.parentSessionId ? String(info.parentSessionId) : prev.parentId,
      status,
      stopReason: stop,
      reminders: status === 'failed' ? 0 : (prev.reminders || 0),
      at: prev.at ?? Date.now(),
    })
    if (status === 'failed') {
      log('warn', `子 agent ${short(id)} 失败（stopReason=${String(stop)}），父 ${short(info.parentSessionId)} 需要知道`)
    } else if (status === 'stopped') {
      log('info', `子 agent ${short(id)} 被停止（aborted），不当作失败提醒`)
    }
  })

  /**
   * 取某个父会话子树里「失败且还没提醒满」的后代（含孙辈）。
   * @param {string} rootSessionId - 收尾的父/根会话 id。
   * @param {number} maxRemindAttempts - 每个失败子任务最多提醒几次。
   * @returns {Array<{id: string, stopReason: string, record: any}>} 失败清单。
   */
  function failedChildrenOf(rootSessionId, maxRemindAttempts) {
    const out = []
    for (const [id, rec] of dispatched) {
      if (rec.status !== 'failed') continue
      if ((rec.reminders || 0) >= maxRemindAttempts) continue
      // 沿创建关系向上找，是否属于当前收尾的根会话（兼容没有 parentOf 的旧事件）。
      let cur = id
      let belongs = false
      for (let depth = 0; cur && depth < 64; depth += 1) {
        const parent = parentOf.get(cur) ?? (cur === id ? rec.parentId : undefined)
        if (!parent) break
        if (parent === rootSessionId) { belongs = true; break }
        cur = parent
      }
      if (belongs) out.push({ id, stopReason: String(rec.stopReason), record: rec })
    }
    return out
  }

  /** 提醒消息（plugin-authored，v4 要求 source.kind 是 plugin:<name>）。 */
  function reminderMessage(text) {
    const id = globalThis.crypto?.randomUUID?.() ?? `ts-${Date.now()}`
    return {
      id,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'plugin:better-team' },
    }
  }

  // ────────────────────────────────────────────────────────────────────
  // 能力 A：按住父回合，直到子树工作完成
  // ────────────────────────────────────────────────────────────────────
  /**
   * 等一个 AbortSignal 中止，返回一个 Promise。
   * @param {AbortSignal} signal - 信号。
   * @returns {Promise<void>} 中止时 resolve。
   */
  function aborted(signal) {
    if (!signal) return Promise.resolve()
    if (signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      const onAbort = () => resolve()
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    if (!config.holdParentTurn) return
    if (!agent) return
    // 用户已按停止：不再 steer 提醒，也不再等待子树。
    if (signal && signal.aborted) return
    // 排除名单里的会话整棵树都不干预（不按住、不 steer 提醒）。
    if (agent.session && isExcluded(agent.session.id)) return
    // 只有根会话需要等；子 agent 自己结束回合时不用管别人的子树。
    let isRoot = false
    try {
      isRoot = ctx.subagents.rootOf(agent) === agent
    } catch {
      return
    }
    if (!isRoot) return

    // ── 能力 D：先把「派出去但没成」的子任务挑出来 ──
    // 这一段的顺序很讲究：**先判失败，再判在跑**。
    // 因为失败的子 agent 已经不在注册表里了，只判「在不在跑」会漏掉它们，
    // 父就会把失败任务当成已完成输出（2026-12-11 实测事故）。
    const failed = failedChildrenOf(agent.session.id, config.maxRemindAttempts)
    if (failed.length > 0 && config.maxRemindAttempts > 0) {
      const detail = failed.slice(0, 8).map((f) => `${short(f.id)}(${f.stopReason})`).join('、')
      const text = `[better-team] 你的子树里有 ${failed.length} 个子任务**没有完成**：${detail}。`
        + '括号里是官方结算的停止原因（如 error=出错、max-tokens=达到输出上限、refusal=模型拒绝；'
        + '如果你刚才是主动停止它们的，这是预期结果，不必重做）。'
        + '**不要把它们当成已完成**：如果不是有意停止，请补做或在给用户的最终答复里明确点名'
        + '「哪几个子任务没有完成、原因与缺什么」。'
      try {
        // steer 会让本回合不结束、机器重读收件箱、再跑一步 —— 官方语义：
        // "a listener that objects steers (agent.steer(...)) and the machine
        //  re-reads its inbox: fresh steering runs another step, none closes the turn."
        const before = failed.map((f) => f.record.reminders || 0)
        agent.steer(reminderMessage(text))
        for (const f of failed) f.record.reminders = (f.record.reminders || 0) + 1
        log(
          'warn',
          `父会话 ${short(agent.session.id)} 准备收尾，但子树有 ${failed.length} 个子任务失败未处理（${detail}）`
            + ` → 已 steer 提醒（本批第 ${Math.min(...before) + 1}/${config.maxRemindAttempts} 次），本回合不结束`,
        )
        return
      } catch (error) {
        log('warn', `steer 提醒失败（${short(agent.session.id)}）：${String(error && error.message)}，改为放行`)
      }
    } else if (config.maxRemindAttempts > 0) {
      // 本子树仍有失败记录，但每个都已提醒满 maxRemindAttempts 次：放行并记账。
      const exhausted = failedChildrenOf(agent.session.id, Infinity)
      if (exhausted.length > 0) {
        log(
          'warn',
          `父会话 ${short(agent.session.id)} 收尾时仍有 ${exhausted.length} 个子任务未完成，`
            + `但提醒已达上限（每个最多 ${config.maxRemindAttempts} 次），放行 —— 交付里应点名这些缺口`,
        )
      }
    }

    const running = await runningDescendants(agent.session.id)
    if (running.length === 0) return

    const started = Date.now()
    const names = running.map((r) => short(r.id)).join(', ')
    log('info', `父会话 ${short(agent.session.id)} 准备结束回合，但子树还有 ${running.length} 个成员在跑（${names}）→ 等待它们完成`)

    // 有界等待：用户按停止（signal abort）或到达上限就放行。
    // 内层循环照抄 DSH 无头 SDK 的做法（dsh-agent SDK server）：
    //   await agent.whenIdle(); const idleSeq = agent.session.seq
    //   const children = await waitForTreeWork(agent)
    //   if (!children && agent.status === 'idle' && agent.session.seq === idleSeq) → 真的结束了
    // 「session.seq 没变」这一条很关键：等待期间如果有结算通知把父叫醒并推进了会话，
    // 说明还有活要干，不能就这么收尾。
    const deadline = config.maxHoldMs > 0 ? started + config.maxHoldMs : Infinity
    let outcome = 'done'
    let iterations = 0
    // 整段等待只挂一个 abort 监听，避免每轮都往 signal 上累加 listener。
    const abortPromise = signal
      ? new Promise((resolve) => {
          if (signal.aborted) resolve('aborted')
          else signal.addEventListener('abort', () => resolve('aborted'), { once: true })
        })
      : null
    for (;;) {
      iterations += 1
      // 防自旋：waitForTreeWork 理论上会阻塞到子树空闲，但如果它立刻返回 true
      // （比如子 agent 状态抖动），空转会烧 CPU。限次 + 最小间隔。
      if (iterations > 1) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 200)
          if (typeof timer.unref === 'function') timer.unref()
        })
      }
      if (signal && signal.aborted) { outcome = 'aborted'; break }
      const seqBefore = agent.session?.seq
      const contenders = [
        ctx.subagents.waitForTreeWork(agent).catch((error) => {
          log('warn', `waitForTreeWork 失败（${short(agent.session.id)}）：${String(error && error.message)}`)
          return false
        }),
      ]
      if (abortPromise) contenders.push(abortPromise)
      if (config.maxHoldMs > 0) {
        contenders.push(new Promise((resolve) => {
          const remain = Math.max(0, deadline - Date.now())
          const timer = setTimeout(() => resolve('timeout'), remain)
          if (typeof timer.unref === 'function') timer.unref()
        }))
      }
      const joined = await Promise.race(contenders)
      if (joined === 'timeout') {
        outcome = 'timeout'
        break
      }
      if (joined === 'aborted' || (signal && signal.aborted)) {
        outcome = 'aborted'
        break
      }
      const seqAfter = agent.session?.seq
      // 退出条件：子树里没有活干了（joined=false），或者等待期间会话被推进了
      // （结算通知被投递进来了 → 父有新输入要处理，放行让机器再读一次 inbox）。
      // 注意：在这个钩子里父**正在运行**（回合正要收尾），所以不能拿 status==='idle' 当条件
      // ——那是无头 SDK 那套循环的前提（宿主导致、回合已结束）。
      if (!joined || seqAfter !== seqBefore) {
        outcome = 'done'
        break
      }
      // 还有活 → 继续等，但别无限等。
      if (Date.now() >= deadline) {
        outcome = 'timeout'
        break
      }
    }

    const waited = Date.now() - started
    if (outcome === 'timeout') {
      log(
        'warn',
        `父会话 ${short(agent.session.id)} 等待子树超过 ${Math.round(config.maxHoldMs / 1000)} 秒，放行回合`
          + '（子 agent 仍在跑，之后完成时会按官方机制自动通知父会话）',
      )
      return
    }
    if (outcome === 'aborted') {
      log('info', `父会话 ${short(agent.session.id)} 的等待被中止（用户按了停止），立刻放行`)
      return
    }
    log('info', `父会话 ${short(agent.session.id)} 的子树已完成（等了 ${Math.round(waited / 1000)} 秒），回合可以收尾`)
  })

  // ────────────────────────────────────────────────────────────────────
  // 能力 B：巡检任务板，回收无主任务
  // ────────────────────────────────────────────────────────────────────
  const rescued = new Set()

  /** 巡检一次任务板。 */
  async function sweepTasks() {
    // 任务板走可选服务（见上方 teams 的取用方式）：取不到就整体跳过，不抛错。
    if (!teams || typeof teams.listTasks !== 'function' || typeof teams.updateTask !== 'function') return
    for (const root of liveRoots()) {
      // Team 模式没开的会话根本没有任务板，别去读（会报
      // "enable Agent Teams for this Session before using the task board"）。
      try {
        if (typeof teams.isEnabled === 'function' && !teams.isEnabled(root)) continue
      } catch {
        continue
      }
      let tasks = []
      try {
        tasks = teams.listTasks(root) || []
      } catch (error) {
        log('warn', `读任务板失败（root=${short(root.id)}）：${String(error && error.message)}`)
        continue
      }
      for (const task of tasks) {
        if (!task || task.status !== 'in_progress') continue
        const ownerId = task.ownerId
        if (!ownerId || ownerId === root.id) continue
        // owner 还在注册表里 → 它只是 idle，不是死了，不动。
        const owner = ctx.agents.get ? ctx.agents.get(ownerId) : undefined
        if (owner !== undefined) continue
        const key = `${root.id}/${task.id}/${task.revision}`
        if (rescued.has(key)) continue
        rescued.add(key)
        try {
          await teams.updateTask(root, {
            taskId: task.id,
            expectedRevision: task.revision,
            action: 'release',
          })
          log(
            'info',
            `任务 ${task.id}（${String(task.subject || '').slice(0, 40)}）的 owner ${short(ownerId)} 已不在注册表，`
              + `由 Team Lead 释放，退回 pending 可被重新认领`,
          )
        } catch (error) {
          rescued.delete(key)
          log('warn', `释放任务 ${task.id} 失败：${String(error && error.message)}`)
        }
      }
    }
  }

  // ────────────────────────────────────────────────────────────────────
  // 能力 C：子 agent 心跳检测
  // ────────────────────────────────────────────────────────────────────
  const lastProgress = new Map()
  /** 已报告过的停滞会话：sessionId → 上次报告时的"无进展时长"。 */
  const stalledReported = new Map()

  /** 记录某个会话的最近一次进展时间。 */
  function touch(sessionId) {
    lastProgress.set(sessionId, Date.now())
  }

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return
    if (
      event.type === 'assistant/message' ||
      event.type === 'step/start' ||
      event.type === 'tool/call'
    ) {
      touch(session.id)
    }
  })

  /** 扫描：找长时间没有进展的 running 子 agent。 */
  async function scanStalled() {
    const now = Date.now()
    for (const agent of liveAgents()) {
      if (!agent || agent.status !== 'running') continue
      const sessionId = agent.session?.id
      if (!sessionId) continue
      // 只看子 agent（有 rootOf 关系的），根会话是用户的，不归我们管。
      let isChild = false
      try {
        isChild = ctx.subagents.rootOf(agent) !== agent
      } catch {
        continue
      }
      if (!isChild) continue
      const seen = lastProgress.get(sessionId)
      // 第一次见到这个 agent：还不知道它是在干活还是卡住，先记个起点，下轮再判。
      // （2026-12-11 修：原来这里写成 since = now，等于说"从 1970 年起就没进展"，
      //  每个扫描周期都会误报一次。）
      if (seen === undefined) {
        lastProgress.set(sessionId, now)
        continue
      }
      const since = now - seen
      if (since < config.heartbeatIntervalMs) continue
      // 同一个 agent 不反复刷屏：再等一个阈值周期才报下一次。
      const lastReported = stalledReported.get(sessionId)
      if (lastReported !== undefined && now - lastReported < config.heartbeatIntervalMs) continue
      stalledReported.set(sessionId, now)
      log(
        'warn',
        `子 agent ${short(sessionId)} 已连续 ${Math.round(since / 1000)} 秒没有新进展`
          + `（阈值 ${Math.round(config.heartbeatIntervalMs / 1000)} 秒）。`
          + (config.autoStopStalled ? '将自动停止它。' : '仅报告，不自动停止。'),
      )
      if (!config.autoStopStalled) continue
      try {
        // v1.1.2：不用 ctx.subagents.interrupt（它硬编码 keepInbox:true，被取消的子
        // 可能被自己遗留的排队输入再次唤醒）。这里用官方 cancel 配方并清掉收件箱。
        agent.cancel({ kind: 'user' })
        log('info', `已取消疑似卡死的子 agent ${short(sessionId)}（清空它的排队输入，不再自唤醒）`)
      } catch (error) {
        log('warn', `取消疑似卡死的子 agent ${short(sessionId)} 失败：${String(error && error.message)}`)
      }
    }
  }

  // 定时器
  const timers = []
  if (config.rescueStuckTasks && config.rescueScanMs > 0) {
    const t = setInterval(() => {
      void sweepTasks().catch((error) => log('error', `任务巡检异常：${String(error && error.message)}`))
    }, config.rescueScanMs)
    if (typeof t.unref === 'function') t.unref()
    timers.push(t)
  }
  if (config.heartbeatWatch && config.heartbeatScanMs > 0) {
    const t = setInterval(() => {
      void scanStalled().catch((error) => log('error', `心跳扫描异常：${String(error && error.message)}`))
    }, config.heartbeatScanMs)
    if (typeof t.unref === 'function') t.unref()
    timers.push(t)
  }

  ctx.effect(
    () => () => {
      for (const t of timers) clearInterval(t)
      timers.length = 0
    },
    'team-supervisor: clear timers',
  )

  log(
    'info',
    `已挂载（按住父回合=${config.holdParentTurn ? `最多 ${Math.round(config.maxHoldMs / 1000)}s` : '关'}, `
      + `任务回收=${config.rescueStuckTasks ? `每 ${Math.round(config.rescueScanMs / 1000)}s` : '关'}, `
      + `心跳=${config.heartbeatWatch ? `${Math.round(config.heartbeatIntervalMs / 1000)}s` : '关'}`
      + `${config.autoStopStalled ? '（自动停）' : '（仅报告）'}）`,
  )
}
