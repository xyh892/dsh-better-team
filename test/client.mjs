/**
 * 插件页那一半的自测（宿主路由 + 网页端模块）。
 *
 * 跑法：node test/client.mjs
 *
 * 为什么这样测：真实宿主的路由要登录态才访问得到（未登录一律 401），
 * 所以这里在进程内把 `webServer.register` 换成记录器，直接验：
 *   P1. 宿主侧确实注册了 state / save / health 三条路由，路径和前缀都对
 *   P2. health 路由的处理器真的返回 JSON（用假 req/res 跑一遍）
 *   P3. 网页端模块能被 DSH 的模块加载器接住，并往 plugins.bundle.config / plugins.row.config 注册
 */
import assert from 'node:assert/strict'

let passed = 0
function ok(name) {
  passed += 1
  console.log(`✓ ${name}`)
}

// ── P1/P2) 宿主侧：路由注册 + 处理器跑通 ─────────────────────────────
{
  const { apply } = await import('../lib/index.js')
  const registered = []
  const events = []

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on(type, fn) {
      events.push({ type, fn })
      return () => {}
    },
    effect(cb) {
      const dispose = cb()
      return () => { if (typeof dispose === 'function') dispose() }
    },
    get(name) {
      if (name === 'llm') {
        return {
          listProviders: () => [{ id: 'demo', name: 'Demo' }],
          listModels: async () => [{ id: 'demo-1', name: 'Demo One' }],
        }
      }
      return undefined
    },
    // 关键：模拟 Cordis 的 ctx.inject(['webServer'], cb)
    inject(names, cb) {
      assert.deepEqual(names, ['webServer'])
      cb({
        effect: (fn) => { const d = fn(); return () => { if (typeof d === 'function') d() } },
        on: (type, fn) => { events.push({ type, fn }); return () => {} },
        webServer: {
          register(route) {
            registered.push(route)
            return () => {}
          },
        },
      })
    },
    agents: { list: () => [], get: () => undefined },
    subagents: { listDescendants: async () => [], rootOf: (a) => a, namesOf: () => [] },
  }

  apply(ctx, {})
  const paths = registered.map((r) => r.path).sort()
  assert.deepEqual(paths, [
    '/api/dsh-better-team/health',
    '/api/dsh-better-team/save',
    '/api/dsh-better-team/state',
  ])
  for (const route of registered) assert.equal(route.kind, 'exact', '必须用 exact 路由')
  ok('P1) 宿主注册了 state / save / health 三条 exact 路由')

  // 引导全局（前端靠它拿前缀）
  const injectEvent = events.find((e) => e.type === 'webserver/index-inject')
  assert.ok(injectEvent, '应该监听 webserver/index-inject')
  const table = []
  injectEvent.fn(table)
  assert.equal(table[0].name, '__DSH_BETTER_TEAM__')
  assert.equal(table[0].value.prefix, '/api/dsh-better-team')
  ok('P2) 通过引导全局把前缀下发给前端')

  // 真跑一次 health 处理器
  const health = registered.find((r) => r.path.endsWith('/health'))
  const captured = { status: 0, headers: {}, body: '' }
  const res = {
    set statusCode(v) { captured.status = v },
    setHeader(k, v) { captured.headers[k] = v },
    end(body) { captured.body = body },
  }
  await health.handler({ method: 'GET' }, res)
  assert.equal(captured.status, 200)
  assert.match(captured.headers['content-type'], /application\/json/)
  const payload = JSON.parse(captured.body)
  assert.equal(payload.ok, true, 'health 应返回 ok:true')
  ok('P3) health 处理器真的返回 JSON（假 req/res 跑通）')

  // state 处理器能拿到本机模型目录
  const state = registered.find((r) => r.path.endsWith('/state'))
  const captured2 = { status: 0, body: '' }
  const res2 = {
    set statusCode(v) { captured2.status = v },
    setHeader() {},
    end(body) { captured2.body = body },
  }
  await state.handler({ method: 'GET' }, res2)
  const statePayload = JSON.parse(captured2.body)
  assert.equal(statePayload.ok, true)
  assert.equal(statePayload.available[0].provider, 'demo')
  assert.equal(statePayload.available[0].models[0].id, 'demo-1')
  ok('P4) state 处理器能列出本机模型（页面勾选的数据源）')
}

// ── P5) 网页端模块：能被模块加载器接住并注册两个配置槽 ────────────────
{
  const slots = []
  const injects = []
  const fakeReact = {
    createElement() { return null },
    useState() { return [null, () => {}] },
    useEffect() {},
  }
  let loaded = null
  globalThis.window = {
    __ModuleLoader__: {
      load(entry) { loaded = entry },
    },
  }
  const path = new URL('../lib/client.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
  await import(`file:///${path.replace(/\\/g, '/')}`)

  assert.ok(loaded, '应该调用 window.__ModuleLoader__.load')
  assert.equal(loaded.id, 'dsh-better-team', '模块 id 必须是包名')
  const mod = loaded.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected require: ${name}`)
  })
  assert.deepEqual(mod.inject, ['slots'], '网页端声明依赖 slots')
  assert.equal(typeof mod.apply, 'function')

  const ctx = {
    slots: {
      inject(name, cb) { injects.push(name); cb() },
      register(options) { slots.push(options); return () => {} },
    },
  }
  mod.apply(ctx)
  assert.deepEqual(injects.sort(), ['plugins.bundle.config', 'plugins.row.config'])
  const bundle = slots.find((s) => s.name === 'plugins.bundle.config')
  assert.ok(bundle, '要注册包级配置页')
  assert.equal(bundle.key, 'dsh-better-team')
  const rows = slots.filter((s) => s.name === 'plugins.row.config')
  assert.equal(rows.length, 2, '行级配置页两种 key 写法都登记')
  ok('P5) 网页端模块可加载，并注册了包级 + 行级配置页')
}

console.log(`\n全部通过：${passed} 个用例。`)
