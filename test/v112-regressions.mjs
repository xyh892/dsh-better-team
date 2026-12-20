/**
 * v1.1.2 回归测试：针对 2026-12-20 审计发现并修复的缺陷。
 * 跑法：node test/v112-regressions.mjs
 *
 * 覆盖：
 *  R-REVIVE-1 错误分类按官方结构化 code + failure.status；额度码不被 rate limit 文案带偏
 *  R-REVIVE-2 父/根被停止 → 撤销整棵子树（含孙辈）待执行的复活；之后新失败也不再排复活
 *  R-REVIVE-3 同一个子第二次复活，父仍能收到第二封通知
 *  R-REROUTE-1 真实有状态 AgentModel：两格/三格链严格按顺序，不跳格、不提前耗尽
 *  R-REROUTE-2 并发多个额度错误同 tick 到达 → 只切一次，不把链一次烧穿
 *  R-REROUTE-3 第一个备用目标不可用 → 跳过它继续试下一个，不浪费后续
 *  R-REROUTE-4 页面保存空数组 = 关闭，不再回落到 config.fallback
 *  R-REROUTE-5 切完自动续跑：在线根 followup；已回收子代理冷恢复并在 subagent/start 换新模型
 *  R-GATE-1 排队中取消 → 立即离开队列、不调用下游
 *  R-GATE-2 排队超过 gateMaxWaitMs 只告警，不放行越过上限
 *  R-GUARD-1 用户主动 aborted 的子任务不当失败提醒
 *  R-GUARD-2 新的失败获得新的提醒预算（旧失败已提醒满就不再重复）
 *  R-GUARD-3 孙辈失败也会在根收尾时被提醒
 *  R-GUARD-4 已中止的 signal 不 steer
 *  R-STOP-1 idle 但收件箱有排队输入的后代也会被取消
 *  R-STOP-2 hook 原因的中止不扩大为级联停树
 */
import assert from 'node:assert/strict'
import { apply as applyRevive, classifyError } from '../lib/revive.js'
import { apply as applyReroute } from '../lib/reroute.js'
import { apply as applyGuard } from '../lib/guard.js'
import { apply as applyStop } from '../lib/stop.js'
import { live } from '../lib/live.js'

let passed = 0
function ok(name) {
  passed += 1
  console.log(`✓ ${name}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeEnv() {
  const logs = []
  const env = {
    logs,
    text: () => logs.join('\n'),
    log(level, message) { logs.push(`[${level}] ${message}`) },
    short: (id) => String(id ?? '').slice(0, 8),
    isExcluded: () => false,
    service: () => undefined,
  }
  return env
}

function makeHandlers() {
  const handlers = new Map()
  return {
    handlers,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
    emit(event, ...args) {
      for (const fn of handlers.get(event) ?? []) fn(...args)
    },
  }
}

// ══════════════════════════════════════════════════════════════════════════
// revive 分类
// ══════════════════════════════════════════════════════════════════════════
{
  const hard = [
    { code: 'QUOTA', message: 'rate limit reached for this quota' },
    { code: 'ACCOUNT_QUOTA', message: 'Your account has reached its rate limit' },
    { code: 'QUOTA', message: 'You exceeded your current quota' },
    { code: 'ACCOUNT_QUOTA', message: 'quota exhausted' },
    { code: 'RATE_LIMIT', message: '已达到 Token Plan 用量上限 (2056)' },
    { code: 'INVALID_CREDENTIAL', message: 'invalid api key' },
    { code: 'AUTH', message: 'unauthorized' },
    { code: 'HTTP_403', message: 'forbidden' },
    { code: 'RATE_LIMIT', message: 'insufficient_quota' },
  ]
  for (const error of hard) {
    assert.equal(classifyError(error).kind, 'hard', `应判 hard：${error.code} / ${error.message}`)
  }
  const soft = [
    { code: 'RATE_LIMIT', message: 'too many requests' },
    { code: 'TIMEOUT', message: 'request failed' },
    { code: 'TRANSPORT', message: 'fetch failed' },
    { code: 'SERVER', message: 'upstream server failed' },
    { code: 'STREAM_CLOSED', message: 'stream ended before finish' },
    { code: 'EMPTY_RESPONSE', message: 'empty response' },
    { code: 'HTTP_429', message: 'Too Many Requests' },
    { code: 'HTTP_503', message: 'Service Unavailable' },
    { code: 'UNKNOWN', message: 'request timed out' },
    { code: 'PI_AI_ERROR', message: '429 rate limit exceeded' },
    { failure: { code: 'RATE_LIMIT', status: 429, message: 'whatever' } },
  ]
  for (const error of soft) {
    assert.equal(classifyError(error).kind, 'soft', `应判 soft：${JSON.stringify(error)}`)
  }
  assert.equal(classifyError({ code: 'UNKNOWN', message: 'upstream server failed' }).kind, 'unknown')
  assert.equal(classifyError({ code: 'TIMEOUT', message: 'failed after 512 ms' }).kind, 'soft')
  assert.equal(classifyError({ message: 'You exceeded your current quota' }).kind, 'hard')
  ok('R-REVIVE-1 结构化错误码分类：规范码/包装码/failure.status；硬文案优先于软码')
}

// revive 共用假宿主
function makeReviveHost(agents = []) {
  const h = makeHandlers()
  const sent = []
  const registry = new Map(agents.map((a) => [a.id, a]))
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on: h.on,
    effect() {},
    agents: {
      get: (id) => registry.get(id),
      list: () => [...registry.values()],
      currentInitiator: () => undefined,
    },
    subagents: {
      namesOf: (agent) => ({ self: agent.id, parent: agent.parent }),
      listDescendants: async () => [],
      sendMessage: async (...args) => {
        sent.push(args)
        return 'msg-id'
      },
    },
  }
  return { ctx, h, sent, registry }
}
function fakeAgent(id, { parent, status = 'idle' } = {}) {
  return {
    id,
    parent,
    status,
    session: { id },
    inbox: { nextTurn: [], nextStep: [] },
    followups: [],
    injected: [],
    followup(message) { this.followups.push(message) },
    inject(message) { this.injected.push(message) },
  }
}

// R-REVIVE-2：父停止撤销整棵子树的待复活
{
  const root = fakeAgent('root', { parent: undefined, status: 'running' })
  const child = fakeAgent('child-A', { parent: 'root' })
  const grand = fakeAgent('grand-B', { parent: 'child-A' })
  const host = makeReviveHost([root]) // 两个子会话已结算并被回收：注册表里没有它们
  ctxList(host, 'root', [{ kind: 'child', id: 'child-A', depth: 1 }, { kind: 'child', id: 'grand-B', depth: 2 }])
  const env = makeEnv()
  applyRevive(host.ctx, { initialDelayMs: 35, backoffMultiplier: 1, maxDelayMs: 35, maxAttempts: 4 }, env)
  host.h.emit('agent/error', { agent: child, error: { code: 'RATE_LIMIT', message: '429 tpm' } })
  host.h.emit('subagent/end', { id: 'child-A', parentSessionId: 'root', stopReason: 'error' })
  host.h.emit('agent/error', { agent: grand, error: { code: 'RATE_LIMIT', message: '429 tpm' } })
  host.h.emit('subagent/end', { id: 'grand-B', parentSessionId: 'child-A', stopReason: 'error' })
  // 用户停止根会话，两个子会话的复活定时器必须全部撤销
  host.h.emit('session/event', { id: 'root' }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  await sleep(100)
  assert.equal(host.sent.length, 0, '父被停止后，任何子/孙都不该被冷恢复')
  assert.equal(root.injected.length, 0, '也不该给父发复活通知')
  assert.ok(env.text().includes('撤销子树待执行的复活'), '应记录撤销原因')
  // 已停止树里的后续失败，不再排复活
  host.h.emit('agent/error', { agent: grand, error: { code: 'RATE_LIMIT', message: '429 again' } })
  await sleep(70)
  assert.equal(host.sent.length, 0, '已停止子树的新失败也不该再被自动复活')
  ok('R-REVIVE-2 父/根停止 → 撤销整棵子树（含孙辈）待执行的复活；后续失败也不再排')
}
function ctxList(host, sessionId, rows) {
  host.ctx.subagents.listDescendants = async (sid) => (sid === sessionId ? rows : [])
}

// R-REVIVE-3：第二次复活父仍收到通知
{
  const root = fakeAgent('root', { parent: undefined, status: 'running' })
  const child = fakeAgent('child-C', { parent: 'root' })
  const host = makeReviveHost([root])
  const env = makeEnv()
  applyRevive(host.ctx, { initialDelayMs: 15, backoffMultiplier: 1, maxDelayMs: 15, maxAttempts: 4 }, env)
  for (let round = 1; round <= 2; round += 1) {
    host.h.emit('agent/error', { agent: child, error: { code: 'RATE_LIMIT', message: '429 tpm' } })
    host.h.emit('subagent/end', { id: 'child-C', parentSessionId: 'root', stopReason: 'error' })
    await sleep(50)
    assert.equal(host.sent.length, round, `第 ${round} 次失败应触发冷恢复`)
    assert.equal(root.injected.length, round, `第 ${round} 次复活父都应收到通知`)
  }
  assert.match(root.injected[1].content[0].text, /child-C/)
  ok('R-REVIVE-3 同一个子第二次复活，父仍收到第二封通知')
}

// ══════════════════════════════════════════════════════════════════════════
// reroute 回归
// ══════════════════════════════════════════════════════════════════════════
function makeRerouteHost({ rootStatus = 'running', children = [], deadChildren = [], resolveImpl } = {}) {
  const h = makeHandlers()
  const selects = []
  const resolves = []
  const followups = []
  const sends = []
  const registry = new Map()
  const mk = (id, status) => {
    let route = { provider: 'a', model: 'old' }
    const agent = {
      id,
      session: { id },
      status,
      inbox: { nextTurn: [], nextStep: [] },
      model: {
        current: () => ({ ...route }),
        select: (sel) => {
          route = { ...sel }
          selects.push({ id, sel: { ...sel } })
        },
      },
      followup(message) { followups.push({ id, message }) },
      route: () => route,
    }
    registry.set(id, agent)
    return agent
  }
  const root = mk('root', rootStatus)
  const liveChildren = children.map((c) => mk(c.id, c.status ?? 'running'))
  const deadObjs = deadChildren.map((d) => {
    let route = { provider: 'a', model: 'old' }
    return {
      id: d.id,
      parent: 'root',
      session: { id: d.id },
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      model: { current: () => ({ ...route }), select: (sel) => { route = { ...sel }; selects.push({ id: d.id, sel: { ...sel } }) } },
      followup() { throw new Error('dead should cold restart') },
      route: () => route,
    }
  })
  const rows = [
    ...liveChildren.map((c, i) => ({ kind: 'child', id: c.id, depth: 1, parentId: 'root', mode: 'continuable', ...(i === 0 ? {} : { depth: 2 }) })),
    ...deadChildren.map((d) => ({ kind: 'child', id: d.id, depth: 1, parentId: 'root', mode: 'continuable' })),
  ]
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on: h.on,
    effect() {},
    agents: { list: () => [...registry.values()], get: (id) => registry.get(id) },
    subagents: {
      rootOf: () => root,
      listDescendants: async () => rows,
      sendMessage: async (...args) => { sends.push(args); return 'msg' },
    },
    llm: {
      resolveCallConfig: async (sel) => {
        resolves.push({ ...sel })
        if (resolveImpl) return resolveImpl(sel)
        return sel
      },
    },
  }
  const env = makeEnv()
  env.service = (name) => (name === 'llm' ? ctx.llm : undefined)
  return { ctx, h, env, root, children: liveChildren, deadObjs, selects, resolves, followups, sends, registry }
}

// R-REROUTE-1：有状态 AgentModel，两格/三格链严格按顺序
{
  for (const length of [2, 3]) {
    live.fallback = null
    const chain = [
      { provider: 'b', model: 'fb1' },
      { provider: 'c', model: 'fb2' },
      { provider: 'd', model: 'fb3' },
    ].slice(0, length)
    const host = makeRerouteHost({ rootStatus: 'running', children: [{ id: 'child-1' }] })
    applyReroute(host.ctx, { fallback: chain, autoResume: false, switchCooldownMs: 0 }, host.env)
    for (let i = 0; i < length; i += 1) {
      host.h.emit('agent/error', { agent: host.children[0], error: { code: 'QUOTA' } })
      await sleep(25)
      const expected = chain[i].provider
      assert.equal(host.root.route().provider, expected, `${length} 格链第 ${i + 1} 次应切到 ${expected}`)
      assert.equal(host.children[0].route().provider, expected, '整棵树都应在同一路由')
    }
    const before = host.selects.length
    host.h.emit('agent/error', { agent: host.children[0], error: { code: 'QUOTA' } })
    await sleep(25)
    assert.equal(host.selects.length, before, '走到底后不再切')
    assert.ok(host.env.text().includes('走到底'))
  }
  ok('R-REROUTE-1 真实有状态 AgentModel：两格/三格链严格按顺序，不跳格、不提前耗尽')
}

// R-REROUTE-2：同 tick 并发只切一次
{
  live.fallback = null
  const chain = [
    { provider: 'b', model: 'fb1' },
    { provider: 'c', model: 'fb2' },
    { provider: 'd', model: 'fb3' },
  ]
  const host = makeRerouteHost({ rootStatus: 'running', children: [{ id: 'child-1' }] })
  applyReroute(host.ctx, { fallback: chain, autoResume: false, switchCooldownMs: 1000 }, host.env)
  for (let i = 0; i < 3; i += 1) {
    host.h.emit('agent/error', { agent: host.children[0], error: { code: 'QUOTA' } })
  }
  await sleep(40)
  assert.equal(host.root.route().provider, 'b', '并发失败只推进一格')
  assert.equal(host.selects.length, 2, '只对两个活 agent 各切一次（root+child）')
  assert.ok(host.selects.every((s) => s.sel.provider === 'b'))
  await sleep(30)
  assert.equal(host.root.route().provider, 'b', '防抖窗口内不会再次推进')
  assert.ok(
    host.env.text().includes('正在切换备用模型') || host.env.text().includes('不重复推进备用链'),
    '并发到达的后续错误应被识别为切换中/防抖内，不重复推进',
  )
  ok('R-REROUTE-2 并发多个额度错误同 tick 到达 → 只切一次，不把链一次烧穿')
}

// R-REROUTE-3：第一个目标不可用 → 继续试下一个
{
  live.fallback = null
  const chain = [
    { provider: 'bad', model: 'fb1' },
    { provider: 'c', model: 'fb2' },
    { provider: 'd', model: 'fb3' },
  ]
  const host = makeRerouteHost({
    rootStatus: 'running',
    resolveImpl: (sel) => {
      if (sel.provider === 'bad') throw new Error('NO_ADAPTER')
      return sel
    },
  })
  applyReroute(host.ctx, { fallback: chain, autoResume: false, switchCooldownMs: 0 }, host.env)
  host.h.emit('agent/error', { agent: host.root, error: { code: 'QUOTA' } })
  await sleep(30)
  assert.equal(host.root.route().provider, 'c', '坏目标跳过，直接切到下一个可用目标')
  assert.equal(host.selects.length, 1, '只对成功目标调用 select')
  assert.ok(host.env.text().includes('校验或切换失败'))
  ok('R-REROUTE-3 第一个备用目标不可用 → 跳过并继续试下一个')
}

// R-REROUTE-4：live.fallback=[] 明确关闭
{
  const host = makeRerouteHost({ rootStatus: 'idle' })
  live.fallback = []
  applyReroute(host.ctx, { fallback: [{ provider: 'b', model: 'fb1' }], autoResume: true }, host.env)
  host.h.emit('agent/error', { agent: host.root, error: { code: 'QUOTA' } })
  await sleep(25)
  assert.equal(host.selects.length, 0, '页面清空勾选后不能回落到 config.fallback')
  assert.equal(host.followups.length, 0)
  live.fallback = null
  ok('R-REROUTE-4 页面保存空数组 = 关闭，不再回落到 config.fallback')
}

// R-REROUTE-5a：在线根自动续跑
{
  live.fallback = null
  const host = makeRerouteHost({ rootStatus: 'idle' })
  applyReroute(host.ctx, { fallback: [{ provider: 'b', model: 'fb1' }], autoResume: true, switchCooldownMs: 1500 }, host.env)
  host.h.emit('agent/error', { agent: host.root, error: { code: 'QUOTA', message: 'quota' } })
  await sleep(30)
  assert.equal(host.root.route().provider, 'b')
  assert.equal(host.followups.length, 1, '切完应自动 followup 续跑')
  assert.equal(host.followups[0].id, 'root')
  assert.equal(host.followups[0].message.source.kind, 'plugin:better-team')
  assert.match(host.followups[0].message.content[0].text, /继续/)
  ok('R-REROUTE-5a 在线根：切模型后自动 followup 续跑，消息带插件来源')
}

// R-REROUTE-5b：已回收子代理冷恢复并换模型
{
  live.fallback = null
  const host = makeRerouteHost({ rootStatus: 'running', deadChildren: [{ id: 'dead-1' }] })
  const dead = host.deadObjs[0]
  applyReroute(host.ctx, { fallback: [{ provider: 'b', model: 'fb1' }], autoResume: true, switchCooldownMs: 1500 }, host.env)
  host.h.emit('agent/error', { agent: dead, error: { code: 'RATE_LIMIT', message: 'x' } })
  host.h.emit('agent/error', { agent: dead, error: { code: 'RATE_LIMIT', message: 'x' } })
  host.h.emit('agent/error', { agent: dead, error: { code: 'RATE_LIMIT', message: 'x' } })
  await sleep(35)
  assert.equal(host.sends.length, 1, '对已回收的失败子应冷恢复一次（sendMessage root→child）')
  assert.equal(host.sends[0][0].id, 'root')
  assert.equal(host.sends[0][1], 'dead-1')
  // 模拟官方 materialize 发出 subagent/start：rescuePlan 应把它换到新路由
  host.registry.set('dead-1', dead)
  host.h.emit('subagent/start', { id: 'dead-1', parentSessionId: 'root' })
  assert.equal(dead.route().provider, 'b', '冷恢复的瞬间应切到新模型，赶在第一个 step 之前')
ok('R-REROUTE-5b 已回收子代理：冷恢复一次并在 subagent/start 换新模型')
}

// R-REROUTE-6：防抖窗口里等待续跑时用户按停止 → 撤销待续跑
{
  live.fallback = null
  const host = makeRerouteHost({ rootStatus: 'idle' })
  applyReroute(host.ctx, { fallback: [{ provider: 'b', model: 'fb1' }, { provider: 'c', model: 'fb2' }], autoResume: true, switchCooldownMs: 70 }, host.env)
  host.h.emit('agent/error', { agent: host.root, error: { code: 'QUOTA' } })
  await sleep(15)
  assert.equal(host.followups.length, 1, '首次切换后应立即续跑一次')
  // 防抖窗口内又收到一个失败：登记为待续跑（约 55ms 后触发）
  host.h.emit('agent/error', { agent: host.root, error: { code: 'QUOTA' } })
  await sleep(10)
  host.h.emit('session/event', { id: 'root' }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  await sleep(110)
  assert.equal(host.followups.length, 1, '用户停止后不得再自动续跑（哪怕切模型带来的模型调用已花掉）')
  assert.equal(host.root.route().provider, 'b', '也不会再推进备链')
  assert.ok(host.env.text().includes('撤销它的待续跑'))
  ok('R-REROUTE-6 防抖窗口里等待续跑时用户按停止 → 撤销待续跑，不把已停止的回合续起来')
}

// ══════════════════════════════════════════════════════════════════════════
// 全局并发闸门
// ══════════════════════════════════════════════════════════════════════════
function makeGateHost(config = {}) {
  const h = makeHandlers()
  const env = makeEnv()
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on: h.on,
    effect() {},
    agents: { list: () => [], get: () => undefined },
    subagents: { namesOf: () => undefined },
  }
  applyRevive(ctx, { maxConcurrentRequests: 1, gateMaxWaitMs: 40, initialDelayMs: 9999, ...config }, env)
  const streamHandler = (h.handlers.get('llm/stream') ?? [])[0]
  assert.equal(typeof streamHandler, 'function', '应注册 llm/stream 闸门')
  return { streamHandler, env }
}
function openStream(streamHandler, name, tracker, signal) {
  let releaseResolve
  const release = new Promise((resolve) => { releaseResolve = resolve })
  const next = () => (async function* () {
    tracker.starts.push(name)
    tracker.active += 1
    tracker.peak = Math.max(tracker.peak, tracker.active)
    try {
      yield `${name}:chunk1`
      await release
      yield `${name}:done`
    } finally {
      tracker.active -= 1
    }
  })()
  const iterable = streamHandler({ signal }, next)
  const done = (async () => {
    const chunks = []
    for await (const chunk of iterable) chunks.push(chunk)
    return chunks
  })()
  return { done, release: () => releaseResolve() }
}

// R-GATE-1：排队中取消
{
  const { streamHandler } = makeGateHost({ gateMaxWaitMs: 5000 })
  const tracker = { starts: [], active: 0, peak: 0 }
  const A = openStream(streamHandler, 'A', tracker)
  await sleep(10)
  const controller = new AbortController()
  const B = openStream(streamHandler, 'B', tracker, controller.signal)
  const bRejected = assert.rejects(B.done, (err) => err && err.name === 'AbortError')
  await sleep(10)
  assert.deepEqual(tracker.starts, ['A'], 'B 应还在排队，未调用下游')
  controller.abort()
  await bRejected
  assert.deepEqual(tracker.starts, ['A'], '取消后绝不调用 B 的下游')
  assert.ok(tracker.peak <= 1)
  A.release()
  const aChunks = await A.done
  assert.deepEqual(aChunks, ['A:chunk1', 'A:done'])
  // 取消的 B 不泄漏槽位：后续 C 能立即获得槽
  const C = openStream(streamHandler, 'C', tracker)
  await sleep(10)
  assert.deepEqual(tracker.starts, ['A', 'C'], 'C 应能拿到释放的槽')
  C.release()
  await C.done
  assert.equal(tracker.peak, 1, '全程在飞并发不超过 1')
  ok('R-GATE-1 排队中取消 → 立即离开队列、不调用下游、不泄漏槽位')
}

// R-GATE-2：超时只告警，不放行越界
{
  const { streamHandler, env } = makeGateHost({ gateMaxWaitMs: 25 })
  const tracker = { starts: [], active: 0, peak: 0 }
  const A = openStream(streamHandler, 'A', tracker)
  await sleep(5)
  const B = openStream(streamHandler, 'B', tracker)
  const C = openStream(streamHandler, 'C', tracker)
  await sleep(80) // 超过 gateMaxWaitMs 两倍多
  assert.deepEqual(tracker.starts, ['A'], '超时绝不能放行 B/C 越过上限')
  assert.ok(env.text().includes('不会放行越过上限'))
  A.release()
  await A.done
  await sleep(20)
  assert.deepEqual(tracker.starts, ['A', 'B'], 'A 完成后只让队首 B 进入')
  B.release()
  await B.done
  await sleep(20)
  assert.deepEqual(tracker.starts, ['A', 'B', 'C'], 'B 完成后才轮到 C')
  C.release()
  await C.done
  assert.equal(tracker.peak, 1, '峰值并发必须 ≤ 1')
  ok('R-GATE-2 排队超过 gateMaxWaitMs 只告警，不放行越过上限（硬上限）')
}

// ══════════════════════════════════════════════════════════════════════════
// guard 提醒语义
// ══════════════════════════════════════════════════════════════════════════
function makeGuardHost() {
  const h = makeHandlers()
  const env = makeEnv()
  const root = {
    id: 'root',
    session: { id: 'root', seq: 1 },
    status: 'running',
    steers: [],
    steer(message) { this.steers.push(message) },
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on: h.on,
    effect() {},
    agents: { list: () => [root], get: () => undefined },
    subagents: {
      rootOf: () => root,
      listDescendants: async () => [],
      waitForTreeWork: async () => false,
    },
  }
  applyGuard(ctx, { maxHoldMs: 1000, maxRemindAttempts: 2, rescueStuckTasks: false, heartbeatWatch: false }, env)
  const signal = { aborted: false, addEventListener() {} }
  return { h, env, root, signal }
}

// R-GUARD-1：aborted 不当失败
{
  const { h, env, root, signal } = makeGuardHost()
  h.emit('subagent/start', { id: 'child-A', parentSessionId: 'root' })
  h.emit('subagent/end', { id: 'child-A', parentSessionId: 'root', stopReason: 'aborted' })
  await h.emit('agent/turn-stopping', { agent: root, signal })
  assert.equal(root.steers.length, 0, '用户主动停止的子任务不该提醒父重做')
  assert.ok(env.text().includes('不当作失败提醒'))
  ok('R-GUARD-1 用户主动 aborted 的子任务不当失败提醒')
}

// R-GUARD-2：新失败获得新预算，旧失败不重复
{
  const { h, root, signal } = makeGuardHost()
  h.emit('subagent/start', { id: 'child-A', parentSessionId: 'root' })
  h.emit('subagent/end', { id: 'child-A', parentSessionId: 'root', stopReason: 'error' })
  for (let i = 0; i < 4; i += 1) await h.emit('agent/turn-stopping', { agent: root, signal })
  assert.equal(root.steers.length, 2, '第一起失败最多提醒 2 次')
  h.emit('subagent/start', { id: 'child-B', parentSessionId: 'root' })
  h.emit('subagent/end', { id: 'child-B', parentSessionId: 'root', stopReason: 'error' })
  await h.emit('agent/turn-stopping', { agent: root, signal })
  assert.equal(root.steers.length, 3, '新失败应该有新的提醒预算')
  const text = root.steers[2].content[0].text
  assert.ok(text.includes('child-B'), '新提醒应包含新的失败子任务')
  assert.ok(!text.includes('child-A'), '已提醒满的旧失败不再重复列出')
  assert.ok(!text.includes('多为额度/限流/超时'), '不再把未完成一律归因额度/限流')
  ok('R-GUARD-2 新的失败获得新的提醒预算；旧失败不重复；文案不再武断归因')
}

// R-GUARD-3：孙辈失败也提醒根
{
  const { h, root, signal } = makeGuardHost()
  h.emit('subagent/start', { id: 'child-A', parentSessionId: 'root' })
  h.emit('subagent/start', { id: 'grand-B', parentSessionId: 'child-A' })
  h.emit('subagent/end', { id: 'grand-B', parentSessionId: 'child-A', stopReason: 'error' })
  h.emit('subagent/end', { id: 'child-A', parentSessionId: 'root', stopReason: 'completed' })
  await h.emit('agent/turn-stopping', { agent: root, signal })
  assert.equal(root.steers.length, 1, '直接子完成但孙辈失败，根也该被告知')
  assert.ok(root.steers[0].content[0].text.includes('grand-B'))
  ok('R-GUARD-3 孙辈失败也会在根收尾时被提醒')
}

// R-GUARD-4：signal 已 abort 不 steer
{
  const { h, root } = makeGuardHost()
  h.emit('subagent/start', { id: 'child-A', parentSessionId: 'root' })
  h.emit('subagent/end', { id: 'child-A', parentSessionId: 'root', stopReason: 'error' })
  await h.emit('agent/turn-stopping', { agent: root, signal: { aborted: true, addEventListener() {} } })
  assert.equal(root.steers.length, 0, '已中止的回合不得再 steer 续命')
  ok('R-GUARD-4 已中止的 signal 不 steer')
}

// ══════════════════════════════════════════════════════════════════════════
// stopTree
// ══════════════════════════════════════════════════════════════════════════
function makeStopHost(child) {
  const h = makeHandlers()
  const env = makeEnv()
  const calls = []
  child.cancel = (cause, options) => calls.push({ id: child.id, cause, options })
  const parent = { id: 'parent', session: { id: 'parent' } }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on: h.on,
    effect() {},
    agents: { list: () => [parent, child], get: (id) => (id === child.id ? child : undefined) },
    subagents: { listDescendants: async () => [{ kind: 'child', id: child.id, depth: 1, parentId: 'parent', activity: 'inactive' }] },
  }
  applyStop(ctx, { dryRun: false }, env)
  return { h, env, calls, parent }
}
{
  // idle 但收件箱压着排队输入 → 必须取消（否则之后会被自己的队列唤醒）
  const child = { id: 'idle-pending', status: 'idle', inbox: { nextTurn: [{ id: 'p1' }], nextStep: [] } }
  const { h, calls, parent } = makeStopHost(child)
  h.emit('session/event', parent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  await sleep(25)
  assert.equal(calls.length, 1, 'idle 但有排队输入的后代应被 cancel({kind:"parent"})')
  assert.equal(calls[0].cause.kind, 'parent')
  assert.equal(calls[0].options, undefined, '不带 options 才能清 inbox')
  ok('R-STOP-1 idle 但收件箱有排队输入的后代也会被取消')
}
{
  // hook 原因中止不扩大为级联
  const child = { id: 'running-child', status: 'running', inbox: { nextTurn: [], nextStep: [] } }
  const { h, env, calls, parent } = makeStopHost(child)
  h.emit('session/event', parent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'internal' } } } })
  await sleep(25)
  assert.equal(calls.length, 0, 'hook 中止不应级联停树')
  assert.ok(env.text().includes('不是用户/父级停止，不级联'))
  ok('R-STOP-2 hook 原因的中止不扩大为级联停树')
}

live.fallback = null
console.log(`\n全部通过：${passed} 条 v1.1.2 回归测试`)
