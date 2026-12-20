/**
 * DSH Better Team · guard 模块逻辑自测（不依赖 DSH 运行时）
 *
 * 跑法：node test/guard.mjs
 *
 * 由原插件 team-supervisor 的 test-logic.mjs 移植而来：
 *  - import 改成 ../lib/guard.js，apply 多收一个 env 参数；
 *  - 原来"读 logFile"的断言改成读 env.log 收集到的日志（logFile 已上移全局）；
 *  - 原来靠 config.excludeSessions 的两条用例，改成通过 env.isExcluded 注入；
 *  - 其余断言保持原意。
 *
 * 覆盖：
 *  A1. 父回合要结束、且子树有成员在跑 → 调 waitForTreeWork 把回合按住
 *  A2. 父回合要结束、但子树没人跑 → 不等
 *  A3. 子 agent 的回合结束 → 不等（只管根会话）
 *  A4. 用户按停止（signal abort）→ 立刻放行
 *  A5. 等待超过上限 → 放行并记账
 *  B1. owner 已不在注册表的 in_progress 任务 → Lead 释放它（带 revision）
 *  B2. owner 还在（只是 idle）→ 不动
 *  B3. 没有 owner 的 pending 任务 → 不动
 *  C1. 心跳：长时间无进展 → 报告但不自动停
 *  C2. 心跳：autoStopStalled=true → 自动 interrupt
 *  C3. 心跳：根会话不受影响
 *  D1. 失败子任务未处理 → steer 提醒，本回合不结束
 *  D2. 子任务全部成功 → 不提醒
 *  D3. 提醒有上限，不会死循环
 *  D4. 别人的树失败 → 不拦
 *  E1. 排除名单：被排除会话不被 steer
 *  E2. 排除名单：被排除会话不被按住回合
 *  F1. 不传 env（老测试调法）也能工作，排除名单退回"不排除"
 *  F2. 任务板取不到 → 只 warn 一次、不崩、不刷日志
 *  F3. group.enabled === false → 不挂监听、不启定时器
 *  F4. DEFAULTS 不再包含已上移全局的三个键
 */
import assert from 'node:assert/strict'
import { apply, DEFAULTS } from '../lib/guard.js'

// 保活：guard 里的超时定时器是 unref 的（生产环境由 DSH 主进程撑着事件循环），
// 测试进程没有别的东西撑着，事件循环会提前空转退出。所以这里挂一个保活句柄。
const keepAlive = setInterval(() => {}, 50)

/**
 * 造一个可控 ctx。
 * @param {object} opts - 覆盖项。
 */
function makeCtx(opts = {}) {
  const handlers = new Map()
  const calls = { interrupt: [], cancel: [], updateTask: [], waitForTreeWork: 0, listDescendants: 0 }
  const canceled = (self) => (cause, options) => calls.cancel.push({ id: self.id, cause, options })
  const rootAgent = { id: 'sess-root', session: { id: 'sess-root' }, status: 'running', cancel: null }
  const childAgent = { id: 'sess-child-1', session: { id: 'sess-child-1' }, status: 'running', cancel: null }
  rootAgent.cancel = canceled(rootAgent)
  childAgent.cancel = canceled(childAgent)
  const all = opts.agents ?? [rootAgent, childAgent]
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => all,
      get: (id) => all.find((a) => a.id === id),
    },
    subagents: {
      listDescendants: async (sessionId) => {
        calls.listDescendants += 1
        return sessionId === 'sess-root' ? (opts.descendants ?? []) : []
      },
      waitForTreeWork: async (root) => {
        calls.waitForTreeWork += 1
        if (opts.waitForTreeWorkImpl) return opts.waitForTreeWorkImpl(root)
        // 贴近真实：第一次调用有活可等（返回 true），之后没有活了（返回 false）。
        return calls.waitForTreeWork === 1
      },
      rootOf: (agent) => {
        if (agent.id === 'sess-root') return rootAgent
        return rootAgent
      },
      interrupt: (targetId, authority) => calls.interrupt.push({ targetId, authorityKind: authority.kind }),
    },
    agentTeams: {
      listTasks: () => {
        calls.listTasks = (calls.listTasks ?? 0) + 1
        return opts.tasks ?? []
      },
      updateTask: async (caller, request) => {
        if (opts.updateThrows) throw new Error('TEAM_TASK_STALE_REVISION')
        calls.updateTask.push({ callerId: caller.id, request })
        return request
      },
    },
    on: (event, cb) => handlers.set(event, cb),
    effect: () => () => {},
  }
  // 模拟"团队任务板服务本身不存在"的环境（Cordis 没 inject / 会话没开 Team）。
  if (opts.noTeams) delete ctx.agentTeams
  return { ctx, handlers, calls, rootAgent, childAgent }
}

/**
 * 造一个极简 env（生产环境由 lib/shared.js 的 createEnv 提供）。
 * @param {any} ctx - 对应的 ctx（可选服务默认回落到 ctx.agentTeams）。
 * @param {object} opts - 覆盖项：exclude / teams / noService。
 */
function makeEnv(ctx, opts = {}) {
  const logs = []
  const env = {
    log(level, message) {
      logs.push({ level, message })
    },
    short: (s) => String(s ?? '').slice(0, 8),
    isExcluded: opts.isExcluded
      ?? ((id) => (opts.exclude ?? []).some((prefix) => String(id ?? '').startsWith(prefix))),
    service: (serviceName) => {
      if (opts.noService) return undefined
      if (serviceName !== 'agentTeams') return undefined
      return opts.teams !== undefined ? opts.teams : ctx.agentTeams
    },
  }
  /** 把收集到的日志拼成一段文本，替代原来"读日志文件"的断言。 */
  const text = () => logs.map((l) => `${l.level} ${l.message}`).join('\n')
  return { env, logs, text }
}

/** 造一个 AbortSignal 替身。 */
function fakeSignal() {
  const listeners = []
  const signal = {
    aborted: false,
    addEventListener: (_evt, cb) => listeners.push(cb),
    abort() {
      signal.aborted = true
      for (const cb of listeners) cb()
    },
  }
  return signal
}

const runningChild = { kind: 'child', id: 'sess-child-1', activity: 'running', depth: 1 }

// ── A1) 父回合要结束且子树在跑 → 等待 ───────────────────────────────────
{
  const { ctx, handlers, calls, rootAgent } = makeCtx({ descendants: [runningChild] })
  const { env } = makeEnv(ctx)
  apply(ctx, { maxHoldMs: 0 }, env)
  const signal = fakeSignal()
  await handlers.get('agent/turn-stopping')({ agent: rootAgent, signal })
  assert.ok(calls.waitForTreeWork >= 1, '应调用 waitForTreeWork 把回合按住')
  assert.notEqual(calls.waitForTreeWork, 0)
  console.log('✓ A1) 父回合要结束、子树在跑 → 调 waitForTreeWork 等待')
}

// ── A2) 子树没人跑 → 不等 ──────────────────────────────────────────────
{
  const { ctx, handlers, calls, rootAgent } = makeCtx({ descendants: [] })
  const { env } = makeEnv(ctx)
  apply(ctx, { maxHoldMs: 0 }, env)
  const signal = fakeSignal()
  await handlers.get('agent/turn-stopping')({ agent: rootAgent, signal })
  assert.equal(calls.waitForTreeWork, 0, '没人在跑就不该等')
  console.log('✓ A2) 子树无人运行 → 不等待')
}

// ── A3) 子 agent 的回合结束 → 不等 ─────────────────────────────────────
{
  const { ctx, handlers, calls, childAgent } = makeCtx({ descendants: [runningChild] })
  const { env } = makeEnv(ctx)
  apply(ctx, { maxHoldMs: 0 }, env)
  const signal = fakeSignal()
  await handlers.get('agent/turn-stopping')({ agent: childAgent, signal })
  assert.equal(calls.waitForTreeWork, 0, '只管根会话，子 agent 不该等别人的子树')
  console.log('✓ A3) 子 agent 的回合结束 → 不等待')
}

// ── A4) 用户按停止 → 立刻放行 ──────────────────────────────────────────
{
  const { ctx, handlers, calls, rootAgent } = makeCtx({
    descendants: [runningChild],
    waitForTreeWorkImpl: () => new Promise(() => {}), // 永不结束
  })
  const { env } = makeEnv(ctx)
  apply(ctx, { maxHoldMs: 0 }, env)
  const signal = fakeSignal()
  const p = handlers.get('agent/turn-stopping')({ agent: rootAgent, signal })
  await new Promise((r) => setTimeout(r, 30))
  signal.abort()
  await p
  assert.ok(true, '中止后应立刻返回')
  console.log('✓ A4) 用户按停止 → 等待立刻放行')
}

// ── A5) 超过上限 → 放行 ────────────────────────────────────────────────
{
  const { ctx, handlers, rootAgent } = makeCtx({
    descendants: [runningChild],
    waitForTreeWorkImpl: () => new Promise(() => {}),
  })
  const { env, text } = makeEnv(ctx)
  apply(ctx, { maxHoldMs: 40 }, env)
  const signal = fakeSignal()
  const p = handlers.get('agent/turn-stopping')({ agent: rootAgent, signal })
  await p
  assert.ok(text().includes('放行回合'), '超时应放行并记账')
  console.log('✓ A5) 等待超过上限 → 放行并记账')
}

// ── B1) owner 已死的 in_progress 任务 → Lead 释放 ──────────────────────
{
  const tasks = [
    { id: 'task-1', revision: 3, subject: '做A', status: 'in_progress', ownerId: 'sess-dead' },
    { id: 'task-2', revision: 1, subject: '做B', status: 'in_progress', ownerId: 'sess-child-1' },
    { id: 'task-3', revision: 1, subject: '做C', status: 'pending', ownerId: 'sess-dead' },
  ]
  const { ctx, calls } = makeCtx({ tasks })
  const { env } = makeEnv(ctx)
  apply(ctx, { rescueScanMs: 20, heartbeatWatch: false }, env)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(calls.updateTask.length, 1, '只该释放 owner 已死的那张')
  assert.equal(calls.updateTask[0].request.taskId, 'task-1')
  assert.equal(calls.updateTask[0].request.action, 'release')
  assert.equal(calls.updateTask[0].request.expectedRevision, 3)
  assert.equal(calls.updateTask[0].callerId, 'sess-root', '必须由 Lead 发起')
  console.log('✓ B1) owner 已死的任务 → Lead 释放（带 revision，caller=lead）')
}

// ── B2/B3) owner 还活着 / 无 owner → 不动 ───────────────────────────────
{
  const tasks = [
    { id: 'task-2', revision: 1, subject: '做B', status: 'in_progress', ownerId: 'sess-child-1' },
    { id: 'task-3', revision: 1, subject: '做C', status: 'pending', ownerId: 'sess-dead' },
  ]
  const { ctx, calls } = makeCtx({ tasks })
  const { env } = makeEnv(ctx)
  apply(ctx, { rescueScanMs: 20, heartbeatWatch: false }, env)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(calls.updateTask.length, 0, 'owner 还活着或不是 in_progress 的都不该动')
  console.log('✓ B2/B3) owner 仍活着 / 非 in_progress → 不动任务板')
}

// ── C1) 心跳：只报告 ────────────────────────────────────────────────────
{
  const { ctx, handlers, calls } = makeCtx({ descendants: [runningChild] })
  const { env, text } = makeEnv(ctx)
  apply(ctx, { heartbeatWatch: true, heartbeatIntervalMs: 1, heartbeatScanMs: 15, autoStopStalled: false }, env)
  handlers.get('subagent/start')({ id: 'sess-child-1' })
  await new Promise((r) => setTimeout(r, 120))
  assert.ok(text().includes('没有新进展'), '应报告停滞')
  assert.equal(calls.cancel.length, 0, '只报告模式不应停')
  console.log('✓ C1) 心跳检测 → 报告但不自动停')
}

// ── C2) 心跳：自动停 ────────────────────────────────────────────────────
{
  const { ctx, handlers, calls } = makeCtx({ descendants: [runningChild] })
  const { env } = makeEnv(ctx)
  apply(ctx, { heartbeatWatch: true, heartbeatIntervalMs: 1, heartbeatScanMs: 15, autoStopStalled: true }, env)
  handlers.get('subagent/start')({ id: 'sess-child-1' })
  await new Promise((r) => setTimeout(r, 120))
  assert.ok(
    calls.cancel.some((c) => c.id === 'sess-child-1' && c.cause.kind === 'user' && c.options === undefined),
    '自动停模式应调 agent.cancel({kind:"user"}) 且不带 keepInbox（清队列、不自唤醒）',
  )
  console.log('✓ C2) 心跳检测（自动停）→ 取消卡死子 agent 并清空它的排队输入')
}

// ── C3) 根会话不受心跳影响 ──────────────────────────────────────────────
{
  const { ctx, calls } = makeCtx({ descendants: [runningChild] })
  const { env } = makeEnv(ctx)
  apply(ctx, { heartbeatWatch: true, heartbeatIntervalMs: 1, heartbeatScanMs: 15, autoStopStalled: true }, env)
  await new Promise((r) => setTimeout(r, 80))
  const hitRoot = calls.cancel.some((c) => c.id === 'sess-root')
  assert.equal(hitRoot, false, '根会话不应被心跳停掉')
  console.log(`✓ C3) 心跳只管子 agent，根会话不受影响（子 agent 被停 ${calls.cancel.length} 次，属预期）`)
}

// ── D1) 能力 D：子任务失败未处理 → 父回合不许收尾（steer 提醒）───────
{
  const { ctx, handlers, rootAgent } = makeCtx({ descendants: [] })
  const { env } = makeEnv(ctx)
  // 让 steer 可观测
  const steered = []
  rootAgent.steer = (m) => steered.push(m)
  apply(ctx, { maxHoldMs: 0, maxRemindAttempts: 2 }, env)
  // 子 agent 派出 → 失败结算
  handlers.get('subagent/start')({ id: 'sess-child-1', parentSessionId: 'sess-root' })
  handlers.get('subagent/end')({ id: 'sess-child-1', parentSessionId: 'sess-root', stopReason: 'error' })
  // 父要收尾，且子树已经没有在跑的了
  const signal = fakeSignal()
  await handlers.get('agent/turn-stopping')({ agent: rootAgent, signal })
  assert.equal(steered.length, 1, '有失败子任务时必须 steer 提醒，不能直接收尾')
  const txt = JSON.stringify(steered[0])
  assert.ok(txt.includes('没有完成'), '提醒要点明子任务没完成')
  assert.ok(txt.includes('不要把它们当成已完成'), '要明说别当成功')
  assert.ok(txt.includes('plugin:better-team'), 'source 必须是 plugin-owned（生产者自己的 kind）')
  console.log('✓ D1) 子任务失败未处理 → steer 提醒父，本回合不结束')
}

// ── D2) 子任务成功 → 不提醒 ───────────────────────────────────────────
{
  const { ctx, handlers, rootAgent } = makeCtx({ descendants: [] })
  const { env } = makeEnv(ctx)
  const steered = []
  rootAgent.steer = (m) => steered.push(m)
  apply(ctx, { maxHoldMs: 0, maxRemindAttempts: 2 }, env)
  handlers.get('subagent/start')({ id: 'sess-child-1', parentSessionId: 'sess-root' })
  handlers.get('subagent/end')({ id: 'sess-child-1', parentSessionId: 'sess-root', stopReason: 'completed' })
  await handlers.get('agent/turn-stopping')({ agent: rootAgent, signal: fakeSignal() })
  assert.equal(steered.length, 0, '子任务都成功就不该拦')
  console.log('✓ D2) 子任务全部成功 → 正常收尾，不提醒')
}

// ── D3) 提醒有上限，不会死循环 ────────────────────────────────────────
{
  const { ctx, handlers, rootAgent } = makeCtx({ descendants: [] })
  const { env, text } = makeEnv(ctx)
  const steered = []
  rootAgent.steer = (m) => steered.push(m)
  apply(ctx, { maxHoldMs: 0, maxRemindAttempts: 2 }, env)
  handlers.get('subagent/start')({ id: 'sess-child-1', parentSessionId: 'sess-root' })
  handlers.get('subagent/end')({ id: 'sess-child-1', parentSessionId: 'sess-root', stopReason: 'error' })
  for (let i = 0; i < 5; i += 1) {
    await handlers.get('agent/turn-stopping')({ agent: rootAgent, signal: fakeSignal() })
  }
  assert.equal(steered.length, 2, `最多提醒 2 次，实际 ${steered.length}`)
  assert.ok(text().includes('提醒已达上限'), '达到上限应记录并放行')
  console.log('✓ D3) 提醒上限生效（2 次后放行），不会死循环')
}

// ── D4) 失败但属于别人父会话 → 不管 ───────────────────────────────────
{
  const { ctx, handlers, rootAgent } = makeCtx({ descendants: [] })
  const { env } = makeEnv(ctx)
  const steered = []
  rootAgent.steer = (m) => steered.push(m)
  apply(ctx, { maxHoldMs: 0, maxRemindAttempts: 2 }, env)
  handlers.get('subagent/start')({ id: 'sess-other-child', parentSessionId: 'sess-other-parent' })
  handlers.get('subagent/end')({ id: 'sess-other-child', parentSessionId: 'sess-other-parent', stopReason: 'error' })
  await handlers.get('agent/turn-stopping')({ agent: rootAgent, signal: fakeSignal() })
  assert.equal(steered.length, 0, '别人树的失败不该拦这个父')
  console.log('✓ D4) 只拦自己派出去的失败，不误伤别人的树')
}

console.log('\n能力 D 全部通过。')

// ── E1) 排除名单：被排除的会话，失败子任务也不拦 ────────────────────────
// 原用例靠 config.excludeSessions；该键已上移全局，这里改由 env.isExcluded 注入。
{
  const { ctx, handlers, rootAgent } = makeCtx({ descendants: [] })
  const { env } = makeEnv(ctx, { exclude: ['sess-root'] })
  const steered = []
  rootAgent.steer = (m) => steered.push(m)
  apply(ctx, { maxHoldMs: 0, maxRemindAttempts: 2 }, env)
  handlers.get('subagent/start')({ id: 'sess-child-1', parentSessionId: 'sess-root' })
  handlers.get('subagent/end')({ id: 'sess-child-1', parentSessionId: 'sess-root', stopReason: 'error' })
  await handlers.get('agent/turn-stopping')({ agent: rootAgent, signal: fakeSignal() })
  assert.equal(steered.length, 0, '被排除的会话不该被 steer')
  console.log('✓ E1) 排除名单：被排除会话不被 steer 提醒')
}

// ── E2) 排除名单：被排除的会话，有在跑的子也不按住 ──────────────────────
{
  const { ctx, handlers, calls, rootAgent } = makeCtx({ descendants: [runningChild] })
  const { env } = makeEnv(ctx, { exclude: ['sess-root'] })
  apply(ctx, { maxHoldMs: 0 }, env)
  await handlers.get('agent/turn-stopping')({ agent: rootAgent, signal: fakeSignal() })
  assert.equal(calls.waitForTreeWork, 0, '被排除的会话不该被按住回合')
  console.log('✓ E2) 排除名单：被排除会话不被按住回合')
}

console.log('\n排除名单全部通过。')

// ── F1) 不传 env（老测试的调法）→ 照常工作，排除名单退回"不排除" ────────
{
  const { ctx, handlers, calls, rootAgent, childAgent } = makeCtx({ descendants: [runningChild] })
  apply(ctx, { maxHoldMs: 0 })          // 第三个参数省略
  await handlers.get('agent/turn-stopping')({ agent: rootAgent, signal: fakeSignal() })
  assert.ok(calls.waitForTreeWork >= 1, '没有 env 时也应该照常按住回合')
  // 种树事件不缺 handler，且不会因为 env 缺失抛错。
  handlers.get('subagent/start')({ id: 'sess-child-1', parentSessionId: 'sess-root' })
  handlers.get('subagent/end')({ id: 'sess-child-1', parentSessionId: 'sess-root', stopReason: 'error' })
  handlers.get('session/event')({ id: 'sess-child-1' }, { type: 'tool/call' })
  assert.ok(childAgent, '子 agent 桩仍可观测')
  console.log('✓ F1) 不传 env → 照常工作（排除名单空实现）')
}

// ── F2) 任务板取不到 → 只 warn 一次、不崩、不刷日志 ────────────────────
{
  const tasks = [
    { id: 'task-1', revision: 3, subject: '做A', status: 'in_progress', ownerId: 'sess-dead' },
  ]
  const { ctx, calls } = makeCtx({ tasks, noTeams: true })   // ctx 上没有 agentTeams
  const { env, logs } = makeEnv(ctx, { noService: true })    // env.service 也取不到
  apply(ctx, { rescueScanMs: 20, heartbeatWatch: false }, env)
  await new Promise((r) => setTimeout(r, 100))               // 期间扫了好几轮
  assert.equal(calls.updateTask.length, 0, '没有任务板就不该试图改任务')
  const warns = logs.filter((l) => l.message.includes('团队任务板不可用'))
  assert.equal(warns.length, 1, `任务板不可用只该 warn 一次，实际 ${warns.length}`)
  assert.equal(logs.filter((l) => l.level === 'error').length, 0, '降级不该刷 error')
  console.log('✓ F2) 任务板不可用 → 只 warn 一次，能力降级为跳过')
}

// ── F3) group.enabled === false → 不挂监听、不启定时器 ─────────────────
{
  const { ctx, handlers, calls } = makeCtx({ descendants: [runningChild] })
  const { env } = makeEnv(ctx)
  apply(ctx, { enabled: false, rescueScanMs: 10, heartbeatScanMs: 10 }, env)
  assert.equal(handlers.size, 0, '关闭时不该注册任何监听器')
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(calls.waitForTreeWork, 0, '关闭时不该有任何动作')
  assert.equal(calls.listDescendants, 0, '关闭时不该扫描')
  console.log('✓ F3) group.enabled=false → 不挂监听、不启定时器')
}

// ── F4) DEFAULTS 不再包含已上移全局的三个键 ───────────────────────────
{
  for (const key of ['enabled', 'logFile', 'excludeSessions']) {
    assert.ok(!(key in DEFAULTS), `DEFAULTS 不该再有 ${key}（已上移到全局配置）`)
  }
  for (const key of [
    'holdParentTurn', 'maxHoldMs', 'maxRemindAttempts', 'rescueStuckTasks', 'rescueScanMs',
    'heartbeatWatch', 'heartbeatIntervalMs', 'heartbeatScanMs', 'autoStopStalled',
  ]) {
    assert.ok(key in DEFAULTS, `DEFAULTS 应保留 ${key}`)
  }
  console.log('✓ F4) DEFAULTS 键集合正确（9 个组内键，无全局键）')
}

clearInterval(keepAlive)
console.log('\n全部通过。')
