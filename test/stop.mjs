/**
 * better-team / stop 模块逻辑自测（不依赖 DSH 运行时）
 *
 * 跑法：node test/stop.mjs
 *
 * 来源：dsh-cascade-stop/test-logic.mjs 原样移植，只改 import 路径
 * （apply 的第三参 env 可省略，所以老的 apply(fakeCtx, config) 两参调用照样能跑）。
 *
 * 覆盖（2026-12-11 第三版，对应最终实现）：
 *  C1. 回合正常完成（completed）→ 完全不动
 *  C2. 回合失败（error）→ 完全不动
 *  C3. 回合被中止（aborted）→ 停掉在跑的后代
 *  C4. 只停**真实在跑**的（用 agent.status，不信 activity）
 *  C5. dryRun=true → 只记日志不真停
 *  C6. 孙子也能停（listDescendants 走 durable catalog，中间子被回收也查得到）
 *  C7. cancel 失败不影响其它分支
 *  C8. **不调用 drainDescendants / interrupt**
 *  C9. cancel 不带 options（keepInbox 默认 false）→ 真停的保证
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/stop.js'

const logFile = join(mkdtempSync(join(tmpdir(), 'cascade-stop-')), 'log.txt')

/**
 * 造一个可控 ctx。
 * @param {object} opts - 覆盖项。
 */
function makeCtx(opts = {}) {
  const handlers = new Map()
  const calls = { cancel: [], drain: [], interrupt: [] }
  const parent = { id: 'sess-parent', session: { id: 'sess-parent' }, status: 'running' }
  const child = {
    id: 'sess-child',
    session: { id: 'sess-child' },
    status: 'running',
    cancel: (cause, options) => {
      calls.cancel.push({ id: 'sess-child', cause, options })
      if (opts.cancelThrows) throw new Error('cancel failed')
    },
  }
  const grandchild = {
    id: 'sess-grandchild',
    session: { id: 'sess-grandchild' },
    status: 'running',
    cancel: (cause, options) => {
      calls.cancel.push({ id: 'sess-grandchild', cause, options })
    },
  }
  const all = [parent, child, grandchild]
  // durable catalog：parent → child → grandchild（子被回收也不影响这份目录）
  const catalog = [
    { kind: 'child', id: 'sess-child', parentId: 'sess-parent', depth: 1, activity: 'running' },
    { kind: 'child', id: 'sess-grandchild', parentId: 'sess-child', depth: 2, activity: 'running' },
  ]
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      list: () => all,
      get: (id) => all.find((a) => a.id === id),
    },
    subagents: {
      listDescendants: async (sessionId) => {
        // 只返回该会话子树里的行
        if (sessionId === 'sess-parent') return catalog
        if (sessionId === 'sess-child') return catalog.filter((r) => r.parentId === 'sess-child')
        return []
      },
      // 这两个方法**不该**被本插件用到；一旦被调用测试就会失败。
      drainDescendants: async (roots) => calls.drain.push(...roots.map((r) => r.id)),
      interrupt: (target, authority) => calls.interrupt.push({ target, kind: authority.kind }),
    },
    on: (event, cb) => handlers.set(event, cb),
    effect: () => () => {},
  }
  return { ctx, handlers, calls, parent, child, grandchild }
}

/** 发一个 turn/end 事件，并等级联（异步）跑完。 */
async function fire(handlers, session, kind) {
  // v1.1.2：只有 user / parent 原因的 aborted 才级联（hook/disposed 不扩大范围）。
  const reason = kind === 'aborted' ? { kind: 'aborted', reason: { kind: 'user' } } : { kind }
  handlers.get('session/event')(session, { type: 'turn/end', data: { turn: 1, reason } })
  await new Promise((r) => setTimeout(r, 20))
}

// ── C1/C2) 正常完成与失败 → 完全不动 ──────────────────────────────────
{
  const { ctx, handlers, calls } = makeCtx()
  apply(ctx, { logFile })
  await fire(handlers, { id: 'sess-parent' }, 'completed')
  await fire(handlers, { id: 'sess-parent' }, 'error')
  assert.equal(calls.cancel.length, 0, '正常完成/失败不该停子 agent')
  console.log('✓ C1/C2) 回合 completed / error → 完全不动子 agent')
}

// ── C3) 回合被中止 → 停掉在跑的后代 ───────────────────────────────────
{
  const { ctx, handlers, calls } = makeCtx()
  apply(ctx, { logFile })
  await fire(handlers, { id: 'sess-parent' }, 'aborted')
  const ids = calls.cancel.map((c) => c.id).sort()
  assert.deepEqual(ids, ['sess-child', 'sess-grandchild'], '应停掉子与孙')
  console.log('✓ C3) 回合 aborted → 停掉在跑的后代')
}

// ── C4) 只停真实在跑的 ───────────────────────────────────────────────
{
  const { ctx, handlers, calls } = makeCtx()
  // 孙子 status 改成 idle（session 还在盘上，但 agent 早闲了）
  ctx.agents.list().find((a) => a.id === 'sess-grandchild').status = 'idle'
  apply(ctx, { logFile })
  await fire(handlers, { id: 'sess-parent' }, 'aborted')
  assert.deepEqual(calls.cancel.map((c) => c.id), ['sess-child'], 'idle 的成员不该被停')
  console.log('✓ C4) 用真实 agent.status 过滤（不信 activity）')
}

// ── C5) dryRun → 只记日志 ─────────────────────────────────────────────
{
  const dryLog = join(mkdtempSync(join(tmpdir(), 'cascade-dry-')), 'log.txt')
  const { ctx, handlers, calls } = makeCtx()
  apply(ctx, { logFile: dryLog, dryRun: true })
  await fire(handlers, { id: 'sess-parent' }, 'aborted')
  assert.equal(calls.cancel.length, 0, 'dryRun 不该真停')
  assert.ok(readFileSync(dryLog, 'utf8').includes('[dryRun]'), 'dryRun 应记录本应停止')
  console.log('✓ C5) dryRun → 只记日志不真停')
}

// ── C6) 孙子也能停（中间子被回收也不影响）─────────────────────────────
{
  const { ctx, handlers, calls } = makeCtx()
  // 把子从注册表里去掉（模拟子被回收），孙子还活着
  const list = ctx.agents.list()
  ctx.agents.list = () => list.filter((a) => a.id !== 'sess-child')
  ctx.agents.get = (id) => list.filter((a) => a.id !== 'sess-child').find((a) => a.id === id)
  apply(ctx, { logFile })
  await fire(handlers, { id: 'sess-parent' }, 'aborted')
  assert.deepEqual(calls.cancel.map((c) => c.id), ['sess-grandchild'], '孙子（子已回收）也要能停')
  console.log('✓ C6) 走 durable catalog，中间子被回收也查得到孙子')
}

// ── C7) cancel 失败不影响其它分支 ─────────────────────────────────────
{
  const { ctx, handlers, calls } = makeCtx({ cancelThrows: true })
  apply(ctx, { logFile })
  await fire(handlers, { id: 'sess-parent' }, 'aborted')
  assert.ok(calls.cancel.map((c) => c.id).includes('sess-grandchild'), '一个分支失败不影响其它分支')
  console.log('✓ C7) 一个分支 cancel 失败 → 其它分支照常停')
}

// ── C8) 不调用 drainDescendants / interrupt ───────────────────────────
{
  const { ctx, handlers, calls } = makeCtx()
  apply(ctx, { logFile })
  await fire(handlers, { id: 'sess-parent' }, 'aborted')
  assert.equal(calls.drain.length, 0, '不该用 drainDescendants（它会永久关掉整棵树）')
  assert.equal(calls.interrupt.length, 0, '不该用 interrupt（keepInbox 硬编码，停不住）')
  console.log('✓ C8) 不用 drainDescendants，也不用 interrupt')
}

// ── C9) cancel 不带 options → 真停 ───────────────────────────────────
{
  const { ctx, handlers, calls } = makeCtx()
  apply(ctx, { logFile })
  await fire(handlers, { id: 'sess-parent' }, 'aborted')
  for (const c of calls.cancel) {
    assert.equal(c.options, undefined, 'cancel 必须不带 options（keepInbox 默认 false 才能真停）')
    assert.equal(c.cause.kind, 'parent')
  }
  console.log('✓ C9) cancel({kind:"parent"}) 不带 options —— 官方归档路径同款配方')
}

console.log('\n全部通过。')
