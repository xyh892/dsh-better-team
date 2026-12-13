/**
 * 整包装配测试：不是测某个模块，而是测「入口把四个模块挂起来之后，真的能动」。
 *
 * 单测证明各模块自己的逻辑对；这个文件证明三件事：
 * 1. 入口在默认配置下把四组监听都挂上了（不是只挂了一个）；
 * 2. 总开关 / 单组开关真的能关掉对应监听；
 * 3. 一条真实的"回合被中止"事件，能顺着入口 → stop 模块 → ctx.agents 停到在跑的子 agent。
 */
import { apply } from '../lib/index.js'

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log(`  PASS ${name}`) }
  else { fail += 1; console.log(`  FAIL ${name}${detail ? ` —— ${detail}` : ''}`) }
}

/**
 * 造一个最小的假宿主。
 * @param {{ children?: any[], running?: boolean }} [opts]
 */
function makeCtx(opts = {}) {
  const handlers = new Map()
  const logs = []
  const cancelled = []
  const children = opts.children ?? []
  const running = opts.running ?? false

  const ctx = {
    logger: {
      info: (m) => logs.push(['info', m]),
      warn: (m) => logs.push(['warn', m]),
      error: (m) => logs.push(['error', m]),
      debug: (m) => logs.push(['debug', m]),
    },
    on(type, fn) {
      if (!handlers.has(type)) handlers.set(type, [])
      handlers.get(type).push(fn)
      return () => {}
    },
    /**
     * Cordis 的资源登记口：回调返回一个清理函数。
     * 真宿主上它保证插件卸载时定时器被清掉；假宿主这里只需要"调用一次并留下 disposer"。
     */
    effect(cb) {
      let dispose
      try { dispose = cb() } catch { dispose = undefined }
      return () => { try { if (typeof dispose === 'function') dispose() } catch {} }
    },
    get(name) {
      if (name === 'agentTeams') return { listTasks: async () => [], updateTask: async () => ({}) }
      if (name === 'llm') return { resolveCallConfig: async () => ({ ok: true }), listProviders: () => [] }
      return undefined
    },
    agents: {
      list: () => [],
      get: (id) => (String(id).startsWith('child-') && running
        ? { id, status: 'running', session: { id }, cancel: (cause) => cancelled.push([id, cause]) }
        : undefined),
      currentInitiator: () => undefined,
    },
    subagents: {
      listDescendants: async () => children,
      rootOf: (agent) => agent,
      sendMessage: async () => ({}),
      namesOf: () => [],
    },
    __handlers: handlers,
    __logs: logs,
    __cancelled: cancelled,
  }
  return ctx
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

console.log('装配测试')

// ── 1. 默认配置：四组监听都在，且总装日志只出现一次 ─────────────────────
{
  const ctx = makeCtx()
  apply(ctx, {})
  const types = [...ctx.__handlers.keys()].sort()
  check('挂上了 session/event', types.includes('session/event'))
  check('挂上了 agent/turn-stopping', types.includes('agent/turn-stopping'))
  check('挂上了 agent/error', types.includes('agent/error'))
  check('挂上了 subagent/start', types.includes('subagent/start'))
  check('挂上了 subagent/end', types.includes('subagent/end'))
  check('挂上了 llm/stream（并发闸门）', types.includes('llm/stream'))

  const mounted = ctx.__logs.filter(([, m]) => String(m).includes('DSH Better Team 已挂载'))
  check('总装日志只打一条', mounted.length === 1, `实际 ${mounted.length} 条`)
  const line = mounted[0] ? mounted[0][1] : ''
  check(
    '四项能力全部标记为 on',
    ['stop=on', 'guard=on', 'revive=on', 'reroute=on'].every((s) => line.includes(s)),
    line,
  )
}

// ── 2. 总开关关掉：一条监听都不挂 ───────────────────────────────────────
{
  const ctx = makeCtx()
  apply(ctx, { enabled: false })
  check('enabled:false 时零监听', ctx.__handlers.size === 0, `实际 ${ctx.__handlers.size} 类`)
}

// ── 3. 单组开关：关掉 stopTree，其它组还在 ──────────────────────────────
{
  const ctx = makeCtx()
  apply(ctx, { stopTree: { enabled: false } })
  const line = (ctx.__logs.find(([, m]) => String(m).includes('DSH Better Team 已挂载')) || [, ''])[1]
  check('stopTree 关掉后标记为 off', line.includes('stop=off'), line)
  check('其它三项不受影响', ['guard=on', 'revive=on', 'reroute=on'].every((s) => line.includes(s)), line)
}

// ── 4. 端到端：回合被中止 → 真的 cancel 到在跑的子 agent ────────────────
{
  const ctx = makeCtx({
    running: true,
    children: [{ id: 'child-a', kind: 'child', parentId: 'p', depth: 1, activity: 'running' }],
  })
  apply(ctx, {})
  const handlers = ctx.__handlers.get('session/event') || []
  for (const fn of handlers) {
    fn({ id: 'root-1' }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  }
  await sleep(20)
  check('子 agent 被 cancel 了', ctx.__cancelled.length === 1, `实际 ${ctx.__cancelled.length} 次`)
  check('用的是官方归档同款配方 kind=parent', ctx.__cancelled[0]?.[1]?.kind === 'parent')
}

// ── 5. 排除名单：被排除的会话不被级联 ──────────────────────────────────
{
  const ctx = makeCtx({
    running: true,
    children: [{ id: 'child-a', kind: 'child', parentId: 'p', depth: 1, activity: 'running' }],
  })
  apply(ctx, { excludeSessions: ['root-1'] })
  const handlers = ctx.__handlers.get('session/event') || []
  for (const fn of handlers) {
    fn({ id: 'root-1' }, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  }
  await sleep(20)
  check('排除名单生效，没有 cancel', ctx.__cancelled.length === 0, `实际 ${ctx.__cancelled.length} 次`)
}

// ── 6. 正常完成不碰子 agent（这条最重要：别把"完成"当"中止"）──────────────
{
  const ctx = makeCtx({
    running: true,
    children: [{ id: 'child-a', kind: 'child', parentId: 'p', depth: 1, activity: 'running' }],
  })
  apply(ctx, {})
  for (const fn of ctx.__handlers.get('session/event') || []) {
    fn({ id: 'root-1' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  }
  await sleep(20)
  check('回合正常完成时不 cancel 子 agent', ctx.__cancelled.length === 0, `实际 ${ctx.__cancelled.length} 次`)
}

console.log(fail === 0 ? `\n装配测试全部通过：${pass} 条` : `\n装配测试 ${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
