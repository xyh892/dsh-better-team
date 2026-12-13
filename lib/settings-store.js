/**
 * 插件自己的设置文件（选模型页面存的那份）。
 *
 * 为什么不写进 profile 的 cordis.patch.yml：
 * 那份文件是用户的，里面还有别的插件、注释和 `!!js` 表达式；
 * 官方明确要求插件不要自己去改它（要改走 configEditor）。
 * 所以本插件把自己的选择存在 `$DSH_HOME/storages/better-team/settings.json`，
 * 位置独立、格式简单、坏了大不了删掉重选。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 设置文件路径；`DSH_HOME` 缺失时返回空串（由调用方当作"无法保存"）。 */
export function settingsFile() {
  const home = process.env.DSH_HOME || process.env.DSH_PROFILE_DIR || ''
  if (!home) return ''
  return join(home, 'storages', 'better-team', 'settings.json')
}

/**
 * 把任意输入洗成合法设置。
 *
 * 只保留一个字段：用户手选的备用模型链。
 * 没有"自动挑"这种字段——插件不替用户选模型。
 *
 * @param {any} raw - 文件内容或请求体。
 * @returns {{fallback: Array<{provider: string, model: string, reasoningEffort?: string}>|null}}
 */
export function normalize(raw) {
  /** @type {any} */
  const out = { fallback: null }
  if (!raw || typeof raw !== 'object') return out
  if (Array.isArray(raw.fallback)) {
    out.fallback = raw.fallback
      .filter((x) => x && typeof x.provider === 'string' && x.provider && typeof x.model === 'string' && x.model)
      .map((x) => {
        /** @type {any} */
        const one = { provider: x.provider, model: x.model }
        if (typeof x.reasoningEffort === 'string' && x.reasoningEffort) one.reasoningEffort = x.reasoningEffort
        return one
      })
  }
  return out
}

/** 读设置；读不到或坏了都返回"没设置过"，不抛错。 */
export function loadSettings() {
  const file = settingsFile()
  if (!file) return { fallback: null }
  try {
    return normalize(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return { fallback: null }
  }
}

/**
 * 写设置。
 * @param {any} next - 要保存的内容（会先 normalize）。
 * @returns {{ok: boolean, file?: string, error?: string, value?: any}}
 */
export function saveSettings(next) {
  const file = settingsFile()
  if (!file) return { ok: false, error: 'DSH_HOME 未设置，无法保存' }
  const value = normalize(next)
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify({ ...value, savedAt: Date.now() }, null, 2)}\n`, 'utf8')
    return { ok: true, file, value }
  } catch (error) {
    return { ok: false, error: String(error && error.message) }
  }
}
