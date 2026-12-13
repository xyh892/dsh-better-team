/**
 * DSH Better Team —— 把 DSH 智能团队（Agent Teams）的几处真实缺口补上。
 *
 * 这个包不是一个新功能，而是**四处修补合并成一个插件**：
 *
 *   1. stopTree  按「停止」= 级联收掉整棵子树
 *                官方只取消当前会话的回合，子智能体继续烧 token。
 *   2. guard     父回合不早退 / 回收无主任务 / 卡死心跳
 *                官方"父回合结束时不等子智能体"，且任务 owner 死后永不释放。
 *   3. revive    死成员自动复活 + 全局并发闸门
 *                官方对整轮失败没有任何兜底，且没有全机并发上限。
 *   4. reroute   整棵树换模型 + 额度耗尽自动降级 + 死成员换新模型救援
 *                官方只能切当前会话，切不到已经派出去的子智能体。
 *
 * 四项能力都是"只补缺口、不碰官方包"，卸载即还原。
 */
import { DEFAULTS, normalizeConfig } from './config.js'
import { createEnv } from './shared.js'
import { loadSettings } from './settings-store.js'
import { live } from './live.js'
import { installBridge } from './bridge.js'
import * as stopTree from './stop.js'
import * as guard from './guard.js'
import * as revive from './revive.js'
import * as reroute from './reroute.js'

/** Cordis 插件名（设置里显示的就是它）。 */
export const name = 'better-team'

/**
 * 依赖的宿主服务。
 *
 * 这里只声明**一定存在**的两个：
 * - agents    —— 查 agent 真实状态、调 agent.cancel()；
 * - subagents —— 沿持久化目录列后代、冷恢复发消息。
 *
 * 团队任务板（agentTeams）和模型路由（llm）走 ctx.get() 可选取用，
 * 这样在没开智能团队的会话里插件照样能装上，相关能力自动降级而不是整个插件挂掉。
 */
export const inject = ['agents', 'subagents']

/** 要挂载的四个模块，顺序即挂载顺序。 */
const MODULES = [
  { group: 'stopTree', tag: 'stop', label: '按停止级联收子树', mod: stopTree },
  { group: 'guard', tag: 'guard', label: '父回合不早退/任务回收/心跳', mod: guard },
  { group: 'revive', tag: 'revive', label: '死成员复活/并发闸门', mod: revive },
  { group: 'reroute', tag: 'reroute', label: '整树换模型', mod: reroute },
]

/**
 * 挂载插件。
 * @param {any} ctx - 宿主上下文。
 * @param {any} rawConfig - patch 层给的配置。
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  if (!config.enabled) {
    createEnv(ctx, config, 'core').log('info', '总开关关闭（enabled=false），四个能力都不挂载')
    return
  }

  // 插件页「选模型」里保存过的选择：先灌进运行时，再挂模块，
  // 这样 reroute 一上来就能用上用户勾的那条链。
  const saved = loadSettings()
  if (saved.fallback !== null) live.fallback = saved.fallback
  if (saved.autoFallback !== null) live.autoFallback = saved.autoFallback

  const coreEnv = createEnv(ctx, config, 'core')

  // 插件页接口（列出本机模型 / 保存选择）。没有 webServer 的环境会自己跳过，
  // 所以四个能力照样工作，只是页面上没有可点的东西。
  installBridge(ctx, {
    log: coreEnv.log,
    version: '1.0.0',
    llm: () => {
      try {
        const found = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
        return found || undefined
      } catch {
        return undefined
      }
    },
  })

  const state = []
  for (const item of MODULES) {
    const group = config[item.group]
    if (group && group.enabled === false) {
      state.push(`${item.tag}=off`)
      continue
    }
    const env = createEnv(ctx, config, item.tag)
    try {
      item.mod.apply(ctx, group || {}, env)
      state.push(`${item.tag}=on`)
    } catch (error) {
      // 单个能力挂载失败不影响其它三个：宁可少一项，也不要整个插件消失。
      state.push(`${item.tag}=fail`)
      env.log('error', `${item.label} 挂载失败：${String(error && error.message)}`)
    }
  }

  coreEnv.log(
    'info',
    `DSH Better Team 已挂载（${state.join('，')}）`
      + `${config.logFile ? `；日志：${config.logFile}` : '；日志只进宿主日志（logFile 为空）'}`,
  )
}

/** 供测试与文档引用。 */
export { DEFAULTS }
