/**
 * dsh-better-team / revive 回归测试。
 *
 * 这份测试是原 dead-revive 三个测试文件的合并移植，**逐个场景保留**：
 *   - test-logic.mjs（9 个场景：软失败复活、硬失败放弃、次数上限、根/子分流、
 *     namesOf 抛错、subagent/end 钩子、收件箱有人接手不抢）→ 第 1 节
 *   - test-fix.mjs（F1–F9：契约/中止不复活/闸门/计数清零/额度识别/
 *     512ms 不误判/复活可见性）→ 第 2 节
 *   - test-gate.mjs（F4/F4b：并发闸门稳态下不漏计）→ 第 3 节
 *
 * 与源测试的两处必要差异（都是合并带来的接口变化，不是逻辑变化）：
 *   1. 配置里不再有 logFile：日志改由 env.log 上交宿主，所以第 2 节用 env 抓日志
 *      来断言"记录了取消/硬失败原因"，不再读临时日志文件。
 *   2. 源 F1 断言"inject 里有 agents + subagents"。现在 inject 由包入口
 *      lib/index.js 统一声明（本模块只被 apply 调用），所以 F1 改为断言本模块的
 *      挂载契约：导出 apply/DEFAULTS、DEFAULTS 恰为 10 个组内键、
 *      group.enabled === false 时不注册任何钩子。
 *
 * 跑法：node D:/探索/dsh-better-team/test/revive.mjs
 */
import assert from 'node:assert/strict'
import { apply, DEFAULTS } from '../lib/revive.js'

let pass = 0
let fail = 0
function check(name, ok) {
  if (ok) { pass++; console.log(`  PASS ${name}`) }
  else { fail++; console.log(`  FAIL ${name}`) }
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

/** 阶段标题（打印用）。 */
function section(title) {
  console.log(`\n===== ${title} =====`)
}

/**
 * 造一个最小可用的假宿主（沿用 test-logic.mjs）。
 * 注意：这里的 events 记录每个事件注册了几个回调，供契约检查用。
 */
function makeHost({ liveAgents = [], sendMessageImpl } = {}) {
  const handlers = new Map()
  const sent = []
  const agentsById = new Map(liveAgents.map((a) => [a.id, a]))
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
    effect(fn) { fn() },
    agents: {
      get: (id) => agentsById.get(id),
      list: () => [...agentsById.values()],
      currentInitiator: () => undefined,
    },
    subagents: {
      namesOf: (agent) => ({ self: agent.name ?? agent.id, parent: agent.parent }),
      sendMessage: async (...args) => {
        sent.push(args)
        if (sendMessageImpl) return sendMessageImpl(...args)
        return 'msg-id'
      },
    },
  }
  return {
    ctx,
    sent,
    handlers,
    emit(event, payload) {
      for (const fn of handlers.get(event) ?? []) fn(payload)
    },
  }
}

/** 造一个假 Agent（沿用 test-logic.mjs）。 */
function makeAgent(id, { root = false, status = 'idle', pending = 0 } = {}) {
  const agent = {
    id,
    name: id,
    parent: root ? undefined : 'lead',
    status,
    inbox: {
      nextTurn: Array.from({ length: pending }, (_, i) => ({ id: `p${i}`, role: 'user', content: [] })),
      nextStep: [],
    },
    followups: [],
    followup(message) {
      const text = message?.content?.[0]?.text
      if (typeof text !== 'string') throw new Error('bad message shape')
      this.followups.push(message)
    },
  }
  return agent
}

/**
 * 造一个共享环境（对应 lib/shared.js 的 createEnv 接口）。
 * env.log 把日志收进数组，测试用它断言"记了原因"。
 */
function makeEnv() {
  const logs = []
  const env = {
    logs,
    log(level, message) { logs.push(`[${level}] ${message}`) },
    short: (id) => String(id ?? '').slice(0, 8),
    isExcluded: () => false,
    service: () => undefined,
  }
  return env
}

/** test-logic 用的极快退避（去掉已上移的 logFile 键）。 */
const FAST = { initialDelayMs: 10, backoffMultiplier: 1, maxDelayMs: 10 }

// ══════════════════════════════════════════════════════════════════════════
// 第 1 节：test-logic.mjs 的 9 个场景（不传 env，保持老测试的调法）
// ══════════════════════════════════════════════════════════════════════════

async function testSoftRevives() {
  console.log('\n[1] 429 限流 → 自动发继续')
  const child = makeAgent('child-1')
  const host = makeHost({ liveAgents: [child] })
  apply(host.ctx, { ...FAST })
  host.emit('agent/error', {
    agent: child,
    error: { code: 'RATE_LIMIT', message: '429 {"type":"rate_limit_error","message":"已达到 Token Plan 速率限制... (2062)"}' },
  })
  await sleep(40)
  check('发出了 1 条继续', child.followups.length === 1)
  check('消息是 user 角色', child.followups[0]?.role === 'user')
  check('文本包含继续', /继续/.test(child.followups[0]?.content?.[0]?.text ?? ''))
}

async function testHardSkips() {
  console.log('\n[2] 2056 用量上限 → 放弃，不发继续')
  const child = makeAgent('child-2')
  const host = makeHost({ liveAgents: [child] })
  apply(host.ctx, { ...FAST })
  host.emit('agent/error', {
    agent: child,
    error: { code: 'RATE_LIMIT', message: '429 ... "已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)"' },
  })
  await sleep(40)
  check('没有发出继续', child.followups.length === 0)
}

async function testMaxAttempts() {
  console.log('\n[3] 次数上限')
  const child = makeAgent('child-3')
  const host = makeHost({ liveAgents: [child] })
  apply(host.ctx, { ...FAST, maxAttempts: 2 })
  for (let i = 0; i < 5; i++) {
    host.emit('agent/error', {
      agent: child,
      error: { code: 'TIMEOUT', message: 'Request timed out.' },
    })
    await sleep(30)
  }
  check('最多只发 2 次（实际 ' + child.followups.length + '）', child.followups.length === 2)
}

async function testRootGate() {
  console.log('\n[4] 根会话默认不自动继续')
  const root = makeAgent('lead', { root: true })
  const host = makeHost({ liveAgents: [root] })
  apply(host.ctx, { ...FAST, reviveRoot: false })
  host.emit('agent/error', {
    agent: root,
    error: { code: 'RATE_LIMIT', message: '429 rate limit exceeded' },
  })
  await sleep(40)
  check('根会话没被自动继续', root.followups.length === 0)
}

async function testColdResume() {
  console.log('\n[5] 已回收的成员 → 走树根冷恢复')
  const root = makeAgent('lead', { root: true })
  const deadChild = makeAgent('dead-child')
  const host = makeHost({ liveAgents: [root] })
  apply(host.ctx, { ...FAST })
  // dead-child 不在注册表里：模拟它已经结算被回收
  host.emit('agent/error', {
    agent: deadChild,
    error: { code: 'RATE_LIMIT', message: '429 rate limit exceeded' },
  })
  await sleep(60)
  check('调用了 subagents.sendMessage 冷恢复', host.sent.length === 1)
  check('发给的是那个死掉的会话', host.sent[0]?.[1] === 'dead-child')
  check('内容是一段 text', host.sent[0]?.[2]?.[0]?.type === 'text')
}

async function testRootWhenNamesOfThrows() {
  console.log('\n[6] 根会话 + namesOf 抛错（2026-12-05 真实事故形态）→ 仍然不救')
  const root = makeAgent('lead', { root: true })
  // 真实宿主里根会话不在任何 subagent 树中，namesOf 会抛。
  const host = makeHost({ liveAgents: [root] })
  host.ctx.subagents.namesOf = () => { throw new Error('not a resident tree member') }
  apply(host.ctx, { ...FAST, reviveRoot: false })
  host.emit('agent/error', {
    agent: root,
    error: { code: 'RATE_LIMIT', message: '429 rate limit exceeded' },
  })
  await sleep(40)
  check('根会话没被误判成子智能体', root.followups.length === 0)
}

async function testRootReviveWithGuard() {
  console.log('\n[8] 根会话开了 reviveRoot，但人已经手动接手 → 不抢')
  const root = makeAgent('lead', { root: true, pending: 1 })
  const host = makeHost({ liveAgents: [root] })
  host.ctx.subagents.namesOf = () => { throw new Error('not a resident tree member') }
  apply(host.ctx, { ...FAST, reviveRoot: true })
  host.emit('agent/error', {
    agent: root,
    error: { code: 'RATE_LIMIT', message: '429 rate limit exceeded' },
  })
  await sleep(40)
  check('收件箱有输入时没有自动继续', root.followups.length === 0)
}

async function testRootReviveEnabled() {
  console.log('\n[9] 根会话开了 reviveRoot 且收件箱为空 → 自动继续')
  const root = makeAgent('lead', { root: true, pending: 0 })
  const host = makeHost({ liveAgents: [root] })
  host.ctx.subagents.namesOf = () => { throw new Error('not a resident tree member') }
  apply(host.ctx, { ...FAST, reviveRoot: true })
  host.emit('agent/error', {
    agent: root,
    error: { code: 'RATE_LIMIT', message: '429 rate limit exceeded' },
  })
  await sleep(40)
  check('根会话被自动继续了', root.followups.length === 1)
}

async function testSubagentEndHook() {
  console.log('\n[7] subagent/end(error) → 自动复活该子智能体')
  const root = makeAgent('lead', { root: true })
  const host = makeHost({ liveAgents: [root] })
  host.ctx.subagents.namesOf = () => { throw new Error('not a resident member') }
  apply(host.ctx, { ...FAST })
  host.emit('agent/error', {
    agent: { id: 'child-7' },
    error: { code: 'RATE_LIMIT', message: '429 rate limit exceeded' },
  })
  host.emit('subagent/end', { id: 'child-7', stopReason: 'error' })
  await sleep(60)
  check('通过 subagent/end 触发了冷恢复', host.sent.length >= 1)
}

// ══════════════════════════════════════════════════════════════════════════
// 第 2 节：test-fix.mjs 的 F1–F9（带 env，日志从 env.log 抓）
// ══════════════════════════════════════════════════════════════════════════

/**
 * 造一个可控 ctx（沿用 test-fix.mjs 的 makeCtx）。
 * @param {object} opts - 可选覆盖。
 */
function makeCtx(opts = {}) {
  const handlers = new Map()
  const calls = { followup: [], sendMessage: [] }
  const agents = new Map()
  const agent = {
    id: 'sess-child-1',
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup: (m) => calls.followup.push(m),
  }
  agents.set('sess-child-1', agent)
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => [...agents.values()],
      get: (id) => agents.get(id),
      currentInitiator: () => agent,
    },
    subagents: {
      namesOf: () => ({ self: 'child-1', parent: 'lead' }),
      sendMessage: async (root, target, content) => {
        calls.sendMessage.push({ root, target, content })
        return { id: 'm1' }
      },
    },
    on: (event, cb) => handlers.set(event, cb),
    effect: () => () => {},
  }
  return { ctx, handlers, calls, agent }
}

// ── F1) 挂载契约（源测试断言 inject，合并后 inject 归包入口，改断言模块契约）──
{
  section('F1) 契约：导出 apply/DEFAULTS，group.enabled=false 不挂钩子')
  assert.equal(typeof apply, 'function', 'apply 必须是函数')
  assert.ok(DEFAULTS && typeof DEFAULTS === 'object', 'DEFAULTS 必须导出')
  const keys = Object.keys(DEFAULTS).sort()
  const expected = [
    'backoffMultiplier', 'gateMaxWaitMs', 'initialDelayMs', 'maxAttempts',
    'maxConcurrentRequests', 'maxDelayMs', 'notifyParentOnRevive',
    'reviveRoot', 'reviveSubagent', 'reviveText',
  ].sort()
  assert.deepEqual(keys, expected, 'DEFAULTS 只能是 10 个组内键（enabled/logFile/excludeSessions 已上移）')
  for (const moved of ['enabled', 'logFile', 'excludeSessions']) {
    assert.ok(!(moved in DEFAULTS), `${moved} 不应再出现在模块 DEFAULTS 里`)
  }
  const off = makeHost()
  apply(off.ctx, { ...FAST, enabled: false }, makeEnv())
  check('导出与 DEFAULTS 契约正确', typeof apply === 'function' && keys.length === 10)
  check('group.enabled === false 时一个钩子都不注册', off.handlers.size === 0)
}

// ── F2/F3) 子 agent 被中止 → 取消待执行复活 + 标记禁止复活 ─────────────────
{
  section('F2/F3) 中止会取消待执行复活，且该会话不再被复活')
  const { ctx, handlers, calls } = makeCtx()
  const env = makeEnv()
  apply(ctx, { reviveRoot: true, reviveSubagent: true, maxAttempts: 4, initialDelayMs: 20 }, env)
  // 先制造一次软失败 → 排上复活定时器
  handlers.get('agent/error')({ agent: { id: 'sess-child-1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }, error: { code: '429', message: 'rate limited' } })
  // 然后子 agent 被中止
  handlers.get('subagent/end')({ id: 'sess-child-1', parentSessionId: 'sess-root', stopReason: 'aborted' })
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(calls.followup.length, 0, '被中止的 agent 不应被复活（用户的停止不能被撤销）')
  assert.equal(calls.sendMessage.length, 0, '被中止的 agent 不应走冷恢复')
  const text = env.logs.join('\n')
  assert.ok(text.includes('已取消待执行的复活') || text.includes('该会话刚被中止'), '应记录取消/跳过原因')
  assert.ok(text.includes('sess-chi'), '日志里的会话 id 应由 env.short 生成的短 id')
  check('中止后不复活、原因有日志、短 id 走 env.short', true)
}

// ── F4) 闸门交接（源 test-fix 这里只有占位，真实压测在第 3 节）────────────
{
  section('F4) 闸门交接（占位；真实压测见第 3 节）')
  // 源 test-fix.mjs 此块只打印"改用统计法验证"，没有断言；真实覆盖在 test-gate.mjs。
  // 这里保留同样的占位语义，避免合并后误以为少跑了一个断言。
  console.log('  （沿用源测试：闸门是 apply() 内部闭包，外部从并发峰值观测，见第 3 节）')
  check('闸门占位场景保留', true)
}

// ── F5) 计数只在成功完成时清零 ──────────────────────────────────────────
{
  section('F5) 计数在「成功完成一轮」时清零（而不是变 idle 就清零）')
  const { ctx, handlers, calls } = makeCtx()
  const env = makeEnv()
  apply(ctx, { reviveRoot: true, reviveSubagent: true, maxAttempts: 2, initialDelayMs: 10 }, env)
  const agentLike = { id: 'sess-child-1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }
  // 连着失败 3 次（maxAttempts=2）
  for (let i = 0; i < 3; i += 1) {
    handlers.get('agent/error')({ agent: agentLike, error: { code: '429', message: 'rate limited' } })
    await new Promise((r) => setTimeout(r, 30))
  }
  const beforeSuccess = calls.followup.length
  // 成功完成一轮 → 计数清零
  handlers.get('session/event')({ id: 'sess-child-1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await new Promise((r) => setTimeout(r, 20))
  // 再失败一次 → 应该又能复活（说明计数确实被清零了）
  handlers.get('agent/error')({ agent: agentLike, error: { code: '429', message: 'rate limited' } })
  await new Promise((r) => setTimeout(r, 40))
  assert.ok(calls.followup.length > beforeSuccess, '成功完成后应重新获得复活额度')
  assert.ok(env.logs.some((l) => l.includes('复活计数已清零')), '应记录计数清零')
  check('成功完成后重新获得复活额度', true)
}

// ── F6/F7) 分类器：额度耗尽=hard，512ms≠5xx ──────────────────────────────
{
  section('F6/F7) 额度耗尽判 hard；"512 ms" 不误判为 5xx')
  const { ctx, handlers, calls } = makeCtx()
  const env = makeEnv()
  apply(ctx, { reviveRoot: true, reviveSubagent: true, maxAttempts: 4, initialDelayMs: 20 }, env)
  const agentLike = { id: 'sess-child-1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }
  // 额度耗尽（供应商标准报文）
  handlers.get('agent/error')({
    agent: agentLike,
    error: { code: 'rate_limit_exceeded', message: 'You exceeded your current quota, please check your plan and billing details.' },
  })
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(calls.followup.length, 0, '额度耗尽不得复活')
  const text = env.logs.join('\n')
  assert.ok(text.includes('硬失败') || text.includes('不自动复活'), '应记录硬失败')
  check('F6 "exceeded your current quota" 判为硬失败', true)

  // F7：源测试头部声称覆盖，但原文件没写断言，这里补上（语义来自 SOFT_PATTERNS 注释）。
  const ctx7 = makeCtx()
  const env7 = makeEnv()
  apply(ctx7.ctx, { reviveRoot: true, reviveSubagent: true, maxAttempts: 4, initialDelayMs: 20 }, env7)
  ctx7.handlers.get('agent/error')({
    agent: { id: 'sess-child-1', status: 'idle', inbox: { nextTurn: [], nextStep: [] } },
    error: { message: 'request failed after 512 ms' },
  })
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(ctx7.calls.followup.length, 0, '"512 ms" 不应被当成 HTTP 5xx 而复活')
  assert.ok(env7.logs.some((l) => l.includes('未分类失败')), '应记录未分类失败')
  check('F7 "512 ms" 不误判为 5xx', true)
}

// ── F8) 复活可见性：复活成功后通知父 ──────────────────────────────────
{
  section('F8) 复活可见性：复活成功后给父 inject 通知（提醒别重复派活）')
  const injected = []
  const handlers = new Map()
  const calls = { followup: [], sendMessage: [] }
  const parent = {
    id: 'sess-parent',
    status: 'running',
    inbox: { nextTurn: [], nextStep: [] },
    inject: (m) => injected.push(m),
  }
  const child = {
    id: 'sess-child-1',
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup: (m) => calls.followup.push(m),
  }
  const all = [parent, child]
  const c = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => all, get: (id) => all.find((a) => a.id === id) },
    subagents: {
      namesOf: () => ({ self: 'c', parent: 'lead' }),
      sendMessage: async (r, t, content) => { calls.sendMessage.push(t); return { id: 'm' } },
    },
    on: (ev, cb) => handlers.set(ev, cb),
    effect: () => () => {},
  }
  const env = makeEnv()
  apply(c, { reviveSubagent: true, maxAttempts: 4, initialDelayMs: 5 }, env)
  // 先让 subagent/end 记下父，再制造软失败让它复活
  handlers.get('subagent/end')({ id: 'sess-child-1', parentSessionId: 'sess-parent', stopReason: 'completed' })
  handlers.get('agent/error')({ agent: child, error: { code: '429', message: 'rate limited' } })
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(calls.followup.length, 1, '应复活子 agent')
  assert.equal(injected.length, 1, '复活后应给父 inject 一条通知')
  const txt = JSON.stringify(injected[0])
  assert.ok(txt.includes('dead-revive') && txt.includes('sess-chi'), '通知应说明是谁复活了')
  assert.ok(txt.includes('替代品'), '通知应提醒父别重复派替代品')
  check('复活后通知父，提醒别重复派活', true)
}

// ── F9) 根会话复活不通知（没有父）──────────────────────────────────────
{
  section('F9) 根会话复活不发通知（它没有父）')
  const injected = []
  const handlers = new Map()
  const root = {
    id: 'sess-root',
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    followup: () => {},
    inject: (m) => injected.push(m),
  }
  const c = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [root], get: (id) => (id === 'sess-root' ? root : undefined) },
    subagents: { namesOf: () => undefined, sendMessage: async () => ({ id: 'm' }) },
    on: (ev, cb) => handlers.set(ev, cb),
    effect: () => () => {},
  }
  const env = makeEnv()
  apply(c, { reviveRoot: true, maxAttempts: 4, initialDelayMs: 5 }, env)
  handlers.get('agent/error')({ agent: root, error: { code: '429', message: 'rate limited' } })
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(injected.length, 0, '根会话没有父，不该发通知')
  check('根会话复活不发通知', true)
}

// ══════════════════════════════════════════════════════════════════════════
// 第 3 节：test-gate.mjs 的并发闸门稳态压测（F4 / F4b）
// ══════════════════════════════════════════════════════════════════════════

/**
 * 闸门是 apply() 内部的闭包，取不到，所以从外面观测它的**真实效果**：
 * 并发峰值必须 ≤ 容量。
 *
 * ⚠️ 关键：旧实现的泄漏**只在"队列排空后新请求到达"时才显形**。
 * 如果所有请求同时发起，旧的 release() 每次交接少减 1，但队列里还有人在等，
 * 下一个被唤醒的人会再减一次，净效果被抵消 —— 所以"同时发 N 个"测不出来。
 * 必须模拟「稳态」：保持若干长请求在飞，同时持续有新请求进来。
 */
async function testGate() {
  section('F4) 稳态下闸门计数不下偏（容量 2 / 11 个请求）')
  const handlers = new Map()
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: { list: () => [], get: () => undefined },
    subagents: { namesOf: () => ({ self: 'x' }), sendMessage: async () => ({ id: 'm' }) },
    on: (event, cb) => handlers.set(event, cb),
    effect: () => () => {},
  }
  const CAPACITY = 2
  apply(ctx, { maxConcurrentRequests: CAPACITY, gateMaxWaitMs: 5000, initialDelayMs: 10 })

  const stream = handlers.get('llm/stream')
  assert.ok(stream, '应注册了 llm/stream 闸门')

  let inFlight = 0
  let maxInFlight = 0

  /** 造一个可控的模型流：进入时计数，等待 hold 毫秒后结束。 */
  function body(hold) {
    return async function* () {
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      await new Promise((r) => setTimeout(r, hold))
      inFlight -= 1
      yield { chunk: true }
    }
  }

  /** 消费一个流。 */
  async function consume(hold) {
    for await (const _ of stream({}, body(hold))) {
      // 只需消费完
    }
  }

  // 稳态：先占满 2 个槽位（长请求），再持续补充新请求。
  // 闸门正确时，新请求必须排队，并发峰值恒为 2；
  // 旧实现下 active 计数下偏，新请求会被直接放行，峰值冲到 3+。
  const holders = [consume(400), consume(400)]
  await new Promise((r) => setTimeout(r, 30))

  const fillers = []
  for (let i = 0; i < 10; i += 1) {
    fillers.push(consume(20))
    await new Promise((r) => setTimeout(r, 25))
  }

  await Promise.all([...holders, ...fillers])

  assert.ok(
    maxInFlight <= CAPACITY,
    `并发峰值应 ≤${CAPACITY}，实际 ${maxInFlight}（active 计数下偏会让闸门失效）`,
  )
  console.log(`  ✓ 容量 ${CAPACITY}、11 个请求，实测并发峰值 ${maxInFlight}`)
  check(`稳态下并发峰值 ≤ ${CAPACITY}`, true)

  section('F4b) 多轮交接后并发峰值仍不超容量')
  // 再来一轮，槽位交接次数更多
  maxInFlight = 0
  const holders2 = [consume(300), consume(300)]
  await new Promise((r) => setTimeout(r, 20))
  const fillers2 = []
  for (let i = 0; i < 14; i += 1) {
    fillers2.push(consume(15))
    await new Promise((r) => setTimeout(r, 20))
  }
  await Promise.all([...holders2, ...fillers2])
  assert.ok(
    maxInFlight <= CAPACITY,
    `多次交接后并发峰值应仍 ≤${CAPACITY}，实际 ${maxInFlight}`,
  )
  console.log(`  ✓ 16 个请求、多轮交接后，并发峰值仍为 ${maxInFlight}`)
  check(`多轮交接后并发峰值 ≤ ${CAPACITY}`, true)
}

// ══════════════════════════════════════════════════════════════════════════
// 跑全部场景（顺序与源测试一致）
// ══════════════════════════════════════════════════════════════════════════

await testSoftRevives()
await testHardSkips()
await testMaxAttempts()
await testRootGate()
await testColdResume()
await testRootWhenNamesOfThrows()
await testRootReviveWithGuard()
await testRootReviveEnabled()
await testSubagentEndHook()

await testGate()

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
