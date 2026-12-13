/**
 * 运行时可改的配置（由插件页的「选模型」页面写入）。
 *
 * 为什么单独一个模块：`config`（profile 里那一行）是**只读快照**，
 * 插件跑起来之后想改它必须走 configEditor，会把整行重启一次。
 * 而选模型这件事应该是「改完立刻生效、不用重载插件」，
 * 所以这里放一份内存覆盖值，reroute 每次解析备用链时优先读它。
 *
 * - `fallback` —— 用户在插件页里勾的备用链；null = 没选过（按 config 走，都没有就不启用）。
 * - `savedAt`  —— 最后一次写入时间（排查用）。
 */
export const live = {
  fallback: null,
  savedAt: 0,
}
