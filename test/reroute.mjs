/**
 * reroute 模块逻辑自测（不依赖 DSH 运行时）
 *
 * 跑法：node test/reroute.mjs
 *
 * 说明：本文件由 D:\dsh\plugins\model-hotswap\test-logic.mjs 移植而来。
 * 两处必要的移植差异：
 *   - 日志不再落临时文件，改成 env.log 收集到数组（合并后日志来源统一到 shared.js）；
 *   - 假的 ctx.llm 不再由模块直接读，改为 env.service('llm') 返回同一个假对象。
 * 覆盖：
 *  H1. 手动切换：给整棵树（根 + 子 + 孙）都切到目标路由
 *  H2. 切之前校验路由；路由不可用 → 整批不切
 *  H3. QUOTA 错误 → 立刻切到 fallback[0]
 *  H4. ACCOUNT_QUOTA 错误 → 立刻切
 *  H5. RATE_LIMIT 未达阈值 → 先不动
 *  H6. RATE_LIMIT 达到阈值 → 切
 *  H7. fallback 链按顺序推进，不重复用同一格
 *  H8. fallback 链走到底 → 停止，不循环
 *  H9. INVALID_CREDENTIAL → 不切（切了也没用）
 *  H10. applyToTree=false → 只切出错的 agent
 *  C1. 模块契约：DEFAULTS 键集正确，group.enabled=false 直接返回
 *  C2. llm 服务缺失 → 只警告一次、不崩、不切
 *  C3. env 不存在（老调用方式）→ 仍能用 ctx.llm 正常切换
 *  R1/R2. 救援：只救顶层已死的、复活瞬间换成主对话当前模型
 *  X1. excludeSessions（现在由包级 env.isExcluded 提供）→ 被排除会话不自动切
 */
import assert from 'node:assert/strict'
import { apply, DEFAULTS } from '../lib/reroute.js'

/** 已通过的用例数（失败会直接抛，进程退出码非 0）。 */
let passed = 0
function ok(name) {
  passed += 1
  console.log(`✓ ${name}`)
}

/**
 * 造一个可控 ctx。
 * @param {object} opts - 覆盖项。
 */
function makeCtx(opts = {}) {
  const handlers = new Map()
  const calls = { select: [], resolve: [] }
  const mk = (id, status = 'running') => ({
    id,
    session: { id },
    status,
    model: {
      current: () => opts.currentOf ? opts.currentOf(id) : { provider: 'a', model: 'old' },
      select: (sel) => calls.select.push({ id, sel }),
    },
  })
  const root = mk('sess-root')
  const child = mk('sess-child')
  const grandchild = mk('sess-grandchild')
  const all = [root, child, grandchild]
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => all,
      get: (id) => all.find((a) => a.id === id),
    },
    subagents: {
      rootOf: (agent) => (opts.rootThrows ? (() => { throw new Error('no owner') })() : root),
      listDescendants: async () => [
        { kind: 'child', id: 'sess-child', depth: 1 },
        { kind: 'child', id: 'sess-grandchild', depth: 2 },
      ],
    },
    llm: {
      resolveCallConfig: async (sel) => {
        calls.resolve.push(sel)
        if (opts.resolveThrows) throw new Error('route unavailable')
        return sel
      },
      // 自动备用链要用的两个接口（真机上由 ctx.llm 提供）。
      listProviders: () => (opts.providers ?? [
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
        { id: 'c', name: 'C' },
      ]),
      listModels: async (provider) => (opts.modelsOf
        ? opts.modelsOf(provider)
        : [{ provider, id: `${provider}-m1`, name: `${provider} m1` }]),
    },
    on: (event, cb) => handlers.set(event, cb),
    effect: () => () => {},
  }
  return { ctx, handlers, calls, root, child, grandchild }
}

/**
 * 造一个假的包级环境（真实实现见 lib/shared.js）。
 * @param {object} ctx - makeCtx 造出来的 ctx（假 llm 从它的 ctx.llm 拿）。
 * @param {object} opts - 覆盖项：excludeSessions / noLlm。
 */
function makeEnv(ctx, opts = {}) {
  const logs = []
  const env = {
    log: (level, message) => logs.push(`[${level}] ${message}`),
    short: (id) => String(id ?? '').slice(0, 8),
    isExcluded: (sessionId) => {
      const list = (opts.excludeSessions || []).map(String)
      return list.some((p) => String(sessionId ?? '').startsWith(p))
    },
    // 原测试是直接塞 ctx.llm；合并后模块只从 env.service('llm') 取，所以在这里转交同一个假对象。
    service: (name) => (name === 'llm' && !opts.noLlm ? ctx.llm : undefined),
  }
  return { env, logs }
}

/** 一次到位：ctx + env + 日志收集。 */
function setup(opts = {}) {
  const made = makeCtx(opts)
  const { env, logs } = makeEnv(made.ctx, opts)
  return { ...made, env, logs }
}

const FALLBACK = [
  { provider: 'b', model: 'fb1' },
  { provider: 'c', model: 'fb2' },
]

// ── H1/H2) 手动切换整棵树 ─────────────────────────────────────────────
{
  const { ctx, calls, env } = setup()
  apply(ctx, { manualTarget: { provider: 'b', model: 'new' } }, env)
  await new Promise((r) => setTimeout(r, 40))
  const ids = calls.select.map((c) => c.id).sort()
  assert.deepEqual(ids, ['sess-child', 'sess-grandchild', 'sess-root'], '根+子+孙都要切')
  for (const c of calls.select) {
    assert.equal(c.sel.provider, 'b')
    assert.equal(c.sel.model, 'new')
  }
  ok('H1) 手动切换：整棵树（根+子+孙）全部切到目标路由')
}

// ── H2) 路由不可用 → 整批不切 ────────────────────────────────────────
{
  const { ctx, calls, env } = setup({ resolveThrows: true })
  apply(ctx, { manualTarget: { provider: 'bad', model: 'bad' } }, env)
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(calls.select.length, 0, '路由不可用时一个都不该切')
  assert.ok(calls.resolve.length >= 1, '应该先校验')
  ok('H2) 目标路由不可用 → 整批放弃（不会把树切死）')
}

// ── H3) QUOTA → 立刻切 fallback[0] ────────────────────────────────────
{
  const { ctx, handlers, calls, child, env } = setup()
  apply(ctx, { fallback: FALLBACK }, env)
  handlers.get('agent/error')({ agent: child, error: { code: 'QUOTA', message: 'insufficient_quota' } })
  await new Promise((r) => setTimeout(r, 50))
  assert.ok(calls.select.length >= 3, '额度耗尽应切整棵树')
  assert.equal(calls.select[0].sel.provider, 'b', '应切到 fallback[0]')
  assert.equal(calls.select[0].sel.model, 'fb1')
  ok('H3) QUOTA（额度耗尽）→ 立刻切到 fallback[0]，整棵树')
}

// ── H11) 用户没选模型 → 不替用户挑，直接不切 ──────────────────────────
{
  const { ctx, handlers, calls, child, env, logs } = setup()
  apply(ctx, { fallback: [] }, env)
  handlers.get('agent/error')({ agent: child, error: { code: 'QUOTA' } })
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(calls.select.length, 0, '用户没选模型时，绝不能替他挑一个去切')
  assert.ok(
    logs.some((l) => l.includes('额度兜底不启用')),
    '应该明确告诉用户"你没选，所以这项没启用"',
  )
  ok('H11) 没选备用模型 → 不自动切，只提示对方去选')
}

// ── H12) 用户选了三个 → 按他选的顺序依次换 ────────────────────────────
{
  const THREE = [
    { provider: 'b', model: 'fb1' },
    { provider: 'c', model: 'fb2' },
    { provider: 'd', model: 'fb3' },
  ]
  const { ctx, handlers, calls, child, env } = setup()
  // 顺序推进用例：关掉并发防抖窗口，手动制造「新一轮失败」。
  apply(ctx, { fallback: THREE, manualTarget: null, switchCooldownMs: 0 }, env)
  handlers.get('agent/error')({ agent: child, error: { code: 'QUOTA' } })
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(calls.select[0].sel.provider, 'b', '第一次换到用户勾的第 1 个')
  handlers.get('agent/error')({ agent: child, error: { code: 'QUOTA' } })
  await new Promise((r) => setTimeout(r, 60))
  const after2 = calls.select.slice(-3)
  assert.equal(after2[0].sel.provider, 'c', '第二次换到第 2 个')
  handlers.get('agent/error')({ agent: child, error: { code: 'QUOTA' } })
  await new Promise((r) => setTimeout(r, 60))
  const after3 = calls.select.slice(-3)
  assert.equal(after3[0].sel.provider, 'd', '第三次换到第 3 个')
  ok('H12) 用户勾的多个模型按顺序依次使用')
}

// ── H4) ACCOUNT_QUOTA → 立刻切 ────────────────────────────────────────
{
  const { ctx, handlers, calls, child, env } = setup()
  apply(ctx, { fallback: FALLBACK }, env)
  handlers.get('agent/error')({ agent: child, error: { code: 'ACCOUNT_QUOTA' } })
  await new Promise((r) => setTimeout(r, 50))
  assert.ok(calls.select.length >= 3)
  assert.equal(calls.select[0].sel.provider, 'b')
  ok('H4) ACCOUNT_QUOTA → 立刻切')
}

// ── H5/H6) RATE_LIMIT 阈值 ────────────────────────────────────────────
{
  const { ctx, handlers, calls, child, env } = setup()
  apply(ctx, { fallback: FALLBACK, rateLimitThreshold: 3 }, env)
  handlers.get('agent/error')({ agent: child, error: { code: 'RATE_LIMIT' } })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(calls.select.length, 0, '第 1 次限流不该切')
  handlers.get('agent/error')({ agent: child, error: { code: 'RATE_LIMIT' } })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(calls.select.length, 0, '第 2 次限流仍不该切')
  handlers.get('agent/error')({ agent: child, error: { code: 'RATE_LIMIT' } })
  await new Promise((r) => setTimeout(r, 50))
  assert.ok(calls.select.length >= 3, '第 3 次限流应触发切换')
  ok('H5/H6) 限流：前 2 次不动，第 3 次触发切换')
}

// ── H7) fallback 按顺序推进 ───────────────────────────────────────────
{
  const { ctx, handlers, calls, child, env } = setup()
  apply(ctx, { fallback: FALLBACK, switchCooldownMs: 0 }, env)
  handlers.get('agent/error')({ agent: child, error: { code: 'QUOTA' } })
  await new Promise((r) => setTimeout(r, 50))
  const firstRound = calls.select.length
  assert.equal(calls.select[0].sel.provider, 'b')
  // 第二次额度失败 → 应推进到 fallback[1]
  handlers.get('agent/error')({ agent: child, error: { code: 'QUOTA' } })
  await new Promise((r) => setTimeout(r, 50))
  const second = calls.select.slice(firstRound)
  assert.ok(second.length >= 3, '第二次应再切一遍')
  assert.equal(second[0].sel.provider, 'c', '应推进到 fallback[1]')
  assert.equal(second[0].sel.model, 'fb2')
  ok('H7) fallback 链按顺序推进：b/fb1 → c/fb2')
}

// ── H8) 链走到底就停 ──────────────────────────────────────────────────
{
  const { ctx, handlers, calls, child, env, logs } = setup()
  apply(ctx, { fallback: FALLBACK, switchCooldownMs: 0 }, env)
  for (let i = 0; i < 5; i += 1) {
    handlers.get('agent/error')({ agent: child, error: { code: 'QUOTA' } })
    await new Promise((r) => setTimeout(r, 30))
  }
  // 2 格 fallback → 最多切 2 次整棵树 = 6 次 select
  assert.ok(calls.select.length <= 6, `不该无限切，实际切了 ${calls.select.length} 次`)
  const text = logs.join('\n')
  assert.ok(text.includes('走到底'), '走到底应记录并停止')
  ok(`H8) fallback 走到底后停止（共切 ${calls.select.length} 次，不循环）`)
}

// ── H9) INVALID_CREDENTIAL → 不切 ─────────────────────────────────────
{
  const { ctx, handlers, calls, child, env } = setup()
  apply(ctx, { fallback: FALLBACK }, env)
  handlers.get('agent/error')({ agent: child, error: { code: 'INVALID_CREDENTIAL' } })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(calls.select.length, 0, '密钥失效切了也没用，不该切')
  ok('H9) INVALID_CREDENTIAL → 不切（切了也没用）')
}

// ── H10) applyToTree=false → 只切出错的 agent ─────────────────────────
{
  const { ctx, handlers, calls, child, env } = setup()
  apply(ctx, { fallback: FALLBACK, applyToTree: false }, env)
  handlers.get('agent/error')({ agent: child, error: { code: 'QUOTA' } })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(calls.select.length, 1, '只切出错的那一个')
  assert.equal(calls.select[0].id, 'sess-child')
  ok('H10) applyToTree=false → 只切出错的 agent')
}

// ── C1) 模块契约 ──────────────────────────────────────────────────────
{
  // 键名与源插件一致，但去掉已上移包级的三项。
  assert.deepEqual(
    Object.keys(DEFAULTS).sort(),
    [
      'applyToTree', 'autoOnQuota', 'autoResume', 'fallback', 'manualTarget', 'probe',
      'rateLimitThreshold', 'rescueExclude', 'rescueLimit', 'rescueMaxDepth',
      'rescueSessionPrefix', 'rescueText', 'switchCooldownMs',
    ].sort(),
  )
  for (const moved of ['enabled', 'logFile', 'excludeSessions']) {
    assert.equal(moved in DEFAULTS, false, `${moved} 已上移到包级，不该出现在模块 DEFAULTS 里`)
  }
  // group.enabled=false → 立刻返回，连事件都不该注册。
  const { ctx, handlers, env } = setup()
  apply(ctx, { enabled: false, manualTarget: { provider: 'b', model: 'new' } }, env)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(handlers.size, 0, '关闭时不该注册任何事件')
  ok('C1) 模块契约：DEFAULTS 键集正确、group.enabled=false 直接返回')
}

// ── C2) llm 服务缺失 → 只警告一次、不崩、不切 ────────────────────────
{
  const { ctx, handlers, calls, child, env, logs } = setup({ noLlm: true })
  apply(ctx, { fallback: FALLBACK, manualTarget: { provider: 'b', model: 'new' } }, env)
  handlers.get('agent/error')({ agent: child, error: { code: 'QUOTA' } })
  handlers.get('agent/error')({ agent: child, error: { code: 'QUOTA' } })
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(calls.select.length, 0, '没有模型路由服务校验不了，就不切')
  const warn = logs.filter((l) => l.includes('模型路由服务不可用（ctx.llm 不存在），整树换模型能力降级为跳过'))
  assert.equal(warn.length, 1, `这条降级警告只该记一次，实际 ${warn.length} 次`)
  ok('C2) llm 服务缺失 → 降级跳过，只警告一次，不崩')
}

// ── C3) env 不存在（老调用方式）→ 退回空实现，仍能用 ctx.llm ─────────
{
  const { ctx, calls } = setup()
  // 老测试就是 apply(ctx, config) 两个参数；env 缺失时日志/短 id/排除名单都退回空实现。
  apply(ctx, { manualTarget: { provider: 'b', model: 'old-style' } })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(calls.select.length, 3, 'env 缺失时仍应完成整树切换')
  assert.equal(calls.select[0].sel.model, 'old-style')
  ok('C3) env 不存在 → 退回空实现，仍可用 ctx.llm 正常切换')
}

// ── R1) 救援：只救顶层（d1）里死掉的、用主对话当前模型拉起 ─────────────
{
  const handlers = new Map()
  const calls = { select: [], sendMessage: [] }
  const root = {
    id: 'sess-root', session: { id: 'sess-root' }, status: 'running',
    model: {
      current: () => ({ provider: 'newprov', model: 'newmodel', reasoningEffort: 'high' }),
      select: (s) => calls.select.push({ id: 'sess-root', sel: s }),
    },
  }
  // 一个复活后才会出现的子 agent（subagent/start 时才拿得到）
  const revived = {
    id: 'sess-dead-1', session: { id: 'sess-dead-1' }, status: 'running',
    model: { current: () => ({ provider: 'old', model: 'oldm' }), select: (s) => calls.select.push({ id: 'sess-dead-1', sel: s }) },
  }
  const all = [root]
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => all,
      get: (id) => all.find((a) => a.id === id),
    },
    subagents: {
      rootOf: (a) => root,
      listDescendants: async () => [
        { kind: 'child', id: 'sess-dead-1', depth: 1, mode: 'continuable' },
        { kind: 'child', id: 'sess-dead-2', depth: 1, mode: 'continuable' },   // 被 rescueLimit 截断
        { kind: 'child', id: 'sess-deep-1', depth: 2, mode: 'continuable' },   // 深于 rescueMaxDepth
        { kind: 'child', id: 'sess-alive-1', depth: 1, mode: 'continuable' },  // 还活着
        { kind: 'child', id: 'sess-excl-1', depth: 1, mode: 'continuable' },   // 被排除
      ],
      sendMessage: async (sender, target, content) => {
        calls.sendMessage.push(target)
        if (target === 'sess-dead-1') {
          all.push(revived)   // 模拟冷恢复成功：agent 进注册表
          // 真实流程里 materialize 内部会**同步** emit subagent/start，
          // 且早于投递初始 prompt —— 插件就靠这个窗口换模型。
          handlers.get('subagent/start')({ id: 'sess-dead-1', parentSessionId: 'sess-root' })
        }
        return { id: 'm' }
      },
    },
    llm: { resolveCallConfig: async (s) => s },
    on: (ev, cb) => handlers.set(ev, cb),
    effect: () => () => {},
  }
  const { env } = makeEnv(ctx)
  apply(ctx, {
    rescueSessionPrefix: 'sess-root',
    rescueMaxDepth: 1,
    rescueLimit: 1,
    rescueExclude: ['sess-excl-1'],
  }, env)
  await new Promise((r) => setTimeout(r, 120))
  assert.deepEqual(calls.sendMessage, ['sess-dead-1'],
    '只该拉起：d1 + 未在注册表 + 未被排除 + 限 1 个')
  // 关键：复活瞬间要换模型（subagent/start 钩子里同步 select）
  const hit = calls.select.find((c) => c.id === 'sess-dead-1')
  assert.ok(hit, '复活的子 agent 必须被换模型')
  assert.equal(hit.sel.provider, 'newprov', '应使用主对话当前的 provider')
  assert.equal(hit.sel.model, 'newmodel', '应使用主对话当前的 model')
  assert.equal(hit.sel.reasoningEffort, 'high')
  ok('R1) 救援：只救顶层未在册的，且用主对话当前模型（赶在第一个 step 前）')
}

// ── R2) 没有需要救的 → 一个都不拉起 ───────────────────────────────────
{
  const handlers = new Map()
  const calls = { sendMessage: [], select: [] }
  const root = {
    id: 'sess-root', session: { id: 'sess-root' }, status: 'running',
    model: { current: () => ({ provider: 'p', model: 'm' }), select: () => {} },
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [root], get: (id) => (id === 'sess-root' ? root : undefined) },
    subagents: {
      rootOf: () => root,
      listDescendants: async () => [{ kind: 'child', id: 'sess-x', depth: 1, mode: 'continuable' }],
      sendMessage: async (s, t) => { calls.sendMessage.push(t); return { id: 'm' } },
    },
    llm: { resolveCallConfig: async (s) => s },
    on: (ev, cb) => handlers.set(ev, cb),
    effect: () => () => {},
  }
  const { env } = makeEnv(ctx)
  apply(ctx, { rescueSessionPrefix: 'sess-root' }, env)
  await new Promise((r) => setTimeout(r, 80))
  // sess-x 不在 all 里（=已死）→ 其实会被拉起；这里把 get 限定成只认 root，等价于"不在注册表"
  assert.deepEqual(calls.sendMessage, ['sess-x'], '不在注册表的可继续后代应被拉起')
  ok('R2) 判定：不在注册表 + continuable → 认定为可救')
}

// ── X1) excludeSessions：被排除的会话，额度耗尽也不自动切 ──────────────
{
  // 排除名单已上移到包级（shared.js 的 env.isExcluded）；模块只负责调用它。
  const { ctx, handlers, calls, child, env } = setup({ excludeSessions: ['sess-child'] })
  apply(ctx, { fallback: FALLBACK }, env)
  handlers.get('agent/error')({ agent: child, error: { code: 'QUOTA' } })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(calls.select.length, 0, '被排除的会话不该被自动切模型')
  ok('X1) excludeSessions（经 env.isExcluded）：被排除会话额度耗尽也不自动切')
}

console.log(`\n全部通过：${passed} 个用例。`)
