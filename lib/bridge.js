/**
 * 插件页 ↔ 宿主的小接口（HTTP），供「选模型」页面读写。
 *
 * 为什么用 HTTP 而不是配置表单：DSH 的插件配置表单只能编辑**静态字段**，
 * 拿不到"这台机器现在有哪些模型"这种运行时数据。本机装着的
 * `dsh-session-relocate` 就是同一个做法：宿主注册几条 exact 路由，
 * 页面用 fetch 读写，效果就是插件详情页里那排开关。
 *
 * 只暴露三条路由：
 *   GET  /api/dsh-better-team/state  —— 当前选择 + 本机可用模型
 *   POST /api/dsh-better-team/save   —— 保存选择（立刻生效）
 *   GET  /api/dsh-better-team/health —— 存活探针（排查用）
 */
import { live } from './live.js'
import { normalize, saveSettings } from './settings-store.js'

export const PREFIX = '/api/dsh-better-team'
/** 前端从引导全局读前缀，避免两边写死不一致。 */
export const BOOT_GLOBAL = '__DSH_BETTER_TEAM__'

/** 可用模型目录缓存多久（毫秒）：别每开一次页面就把 8 个 provider 问一遍。 */
const CATALOG_TTL_MS = 60 * 1000
let catalogCache = { at: 0, groups: null }

/** 清掉模型目录缓存（测试用；页面想强制刷新也可以调）。 */
export function resetCatalogCache() {
  catalogCache = { at: 0, groups: null }
}

function writeJson(res, status, value) {
  const body = JSON.stringify(value)
  try {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(body)
  } catch {
    /* 连接已断，忽略 */
  }
}

/** 读 JSON 请求体（带大小上限）。 */
async function readJsonBody(req, limit = 256 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * 问本机模型目录：有哪些 provider、各自有哪些模型。
 * @param {() => any} llm - 取 llm 服务的函数。
 * @returns {Promise<Array<{provider: string, name: string, models: Array<{id: string, name: string}>}>>}
 */
export async function listAvailable(llm) {
  const now = Date.now()
  if (catalogCache.groups && now - catalogCache.at < CATALOG_TTL_MS) return catalogCache.groups

  const service = typeof llm === 'function' ? llm() : undefined
  if (!service || typeof service.listProviders !== 'function') return []
  let providers = []
  try {
    providers = service.listProviders() || []
  } catch {
    return []
  }

  const groups = []
  for (const provider of providers) {
    const id = provider && provider.id
    if (!id) continue
    let models = []
    try {
      models = (await service.listModels(id)) || []
    } catch {
      continue
    }
    const rows = models
      .filter((m) => m && m.id)
      .map((m) => ({ id: m.id, name: typeof m.name === 'string' && m.name ? m.name : m.id }))
    if (rows.length > 0) {
      groups.push({
        provider: id,
        name: typeof provider.name === 'string' && provider.name ? provider.name : id,
        models: rows,
      })
    }
  }
  catalogCache = { at: now, groups }
  return groups
}

/**
 * 组出页面要的完整状态。
 * @param {() => any} llm - 取 llm 服务的函数。
 * @returns {Promise<any>} 状态。
 */
export async function buildState(llm) {
  const groups = await listAvailable(llm)
  return {
    ok: true,
    fallback: live.fallback,
    available: groups,
    savedAt: live.savedAt,
  }
}

/**
 * 保存页面提交的选择，并立刻作用到运行时。
 * @param {any} body - 请求体 `{ fallback }`。
 * @param {(level: string, message: string) => void} log - 日志函数。
 * @returns {{ok: boolean, error?: string, fallback: any}}
 */
export function applySave(body, log) {
  const next = normalize(body)
  const saved = saveSettings(next)
  // 无论落盘成不成功，先让运行时用上（本次会话立刻生效）。
  live.fallback = next.fallback
  live.savedAt = Date.now()
  if (log) {
    const chain = Array.isArray(next.fallback) && next.fallback.length > 0
      ? next.fallback.map((x) => `${x.provider}/${x.model}`).join(' → ')
      : '（空，额度兜底不启用）'
    log('info', `插件页保存：备用模型链=${chain}`)
  }
  if (!saved.ok) {
    return { ok: false, error: saved.error, fallback: live.fallback }
  }
  return { ok: true, fallback: live.fallback }
}

/**
 * 挂上路由。宿主没有 webServer（比如无头环境）时安静跳过。
 * @param {any} ctx - 宿主上下文。
 * @param {{ log: (level: string, message: string) => void, llm: () => any, version: string }} options - 依赖。
 */
export function installBridge(ctx, options) {
  const { log, llm, version } = options
  if (!ctx || typeof ctx.inject !== 'function') return

  ctx.inject(['webServer'], (sctx) => {
    sctx.effect(() => {
      const route = (path, methods, handler) => ({
        kind: 'exact',
        path,
        handler: async (req, res) => {
          const method = String((req && req.method) || 'GET').toUpperCase()
          if (!methods.includes(method)) {
            writeJson(res, 405, { ok: false, error: `只接受 ${methods.join('/')}` })
            return
          }
          try {
            const body = method === 'POST' ? await readJsonBody(req) : {}
            writeJson(res, 200, await handler(body))
          } catch (error) {
            writeJson(res, 400, { ok: false, error: String(error && error.message) })
          }
        },
      })

      const routes = [
        route(`${PREFIX}/health`, ['GET'], async () => ({ ok: true, version })),
        route(`${PREFIX}/state`, ['GET'], async () => buildState(llm)),
        route(`${PREFIX}/save`, ['POST'], async (body) => applySave(body, log)),
      ]
      const disposers = routes.map((entry) => sctx.webServer.register(entry))

      // 把前缀告诉前端（前端从 globalThis[BOOT_GLOBAL] 读，读不到就用默认值）。
      const off = sctx.on('webserver/index-inject', (table) => {
        table.push({ kind: 'global', name: BOOT_GLOBAL, value: { prefix: PREFIX, version } })
      })

      log('info', `插件页接口已就绪：${PREFIX}`)
      return () => {
        for (const dispose of disposers) {
          try { dispose() } catch {}
        }
        try { off() } catch {}
      }
    }, 'better-team: bridge')
  })
}
