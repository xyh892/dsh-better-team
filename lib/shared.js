/**
 * 共享环境：四个能力模块都用同一套日志、短 id、排除名单、可选服务取用。
 *
 * 为什么要有这一层：四个原始插件各自带一份 log()/short()/isExcluded()，
 * 合并后如果各留一份，就会出现"日志文件四个、排除名单各读各的、格式还都不一样"。
 * 统一到这里之后，用户只需要在一个地方配 logFile 和 excludeSessions。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * 造一个模块私有环境。
 * @param {any} ctx - 宿主上下文。
 * @param {any} config - 全量配置（见 config.js）。
 * @param {string} tag - 模块标签，用于日志前缀。
 * @returns {any} env 对象。
 */
export function createEnv(ctx, config, tag) {
  const logFile = typeof config.logFile === 'string' ? config.logFile : ''
  const excluded = Array.isArray(config.excludeSessions) ? config.excludeSessions : []
  const label = tag ? `better-team/${tag}` : 'better-team'

  /**
   * 写日志：宿主日志为主，配置了 logFile 才额外落文件。
   * 任何一步失败都不影响主流程（日志本身不该把插件搞崩）。
   */
  function log(level, message) {
    try {
      const fn = ctx.logger?.[level]
      if (typeof fn === 'function') fn.call(ctx.logger, `${tag ? `[${tag}] ` : ''}${message}`)
    } catch {}
    if (!logFile) return
    try {
      mkdirSync(dirname(logFile), { recursive: true })
      appendFileSync(logFile, `${new Date().toISOString()} [${level}] [${tag}] ${message}\n`, 'utf8')
    } catch {}
  }

  /** 短 id，日志里用（前 8 位够区分）。 */
  function short(id) {
    return String(id ?? '').slice(0, 8)
  }

  /**
   * 某会话是否在排除名单里（按 id 前缀匹配）。
   *
   * 注意（写进文档的已知边界）：这是**前缀匹配**，写 `session-f8d4917e`
   * 只会命中这个会话本身，不会自动覆盖它派出去的子会话。
   * 想让整棵树都不被干预，把子会话的前缀也一并列出来。
   */
  function isExcluded(sessionId) {
    if (excluded.length === 0) return false
    const sid = String(sessionId ?? '')
    if (!sid) return false
    return excluded.some((prefix) => sid.startsWith(prefix))
  }

  /**
   * 安全取用一个可选服务。
   *
   * 为什么不用 `ctx.xxx`：Cordis 的 `ctx.<service>` 只对 inject 里声明过的服务可用，
   * 没声明就直接抛 `cannot get property "xxx" without inject`。
   * `ctx.get(name)` 是官方提供的"可选查找"，取不到返回 undefined，不抛。
   * 本插件只 inject 了必定存在的 agents / subagents，所以团队任务板（agentTeams）
   * 和模型路由（llm）都走这里 —— 没有这两个服务的环境里，相关能力自动降级。
   */
  function service(name) {
    try {
      const found = typeof ctx.get === 'function' ? ctx.get(name) : undefined
      if (found) return found
    } catch {}
    try {
      const direct = ctx[name]
      if (direct) return direct
    } catch {}
    return undefined
  }

  return { log, short, isExcluded, service, label, config }
}
