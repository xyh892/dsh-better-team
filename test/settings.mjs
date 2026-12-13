/**
 * 插件页「选模型」这条链的自测：设置文件 + 宿主接口的纯逻辑部分。
 *
 * 跑法：node test/settings.mjs
 *
 * 覆盖：
 *  S1. normalize 会丢掉不完整的条目、保留 reasoningEffort
 *  S2. 存取往返（用临时 DSH_HOME，不碰真实配置）
 *  S3. applySave 立刻作用到运行时（live），并且落盘
 *  S4. listAvailable 只列有模型的 provider，返回 provider 名
 *  S5. buildState 把"当前选择 + 本机可用模型"一起返回
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let passed = 0
function ok(name) {
  passed += 1
  console.log(`✓ ${name}`)
}

// 先把 DSH_HOME 指到临时目录，别污染真实设置。
const sandbox = mkdtempSync(join(tmpdir(), 'better-team-settings-'))
process.env.DSH_HOME = sandbox

const { normalize, saveSettings, loadSettings, settingsFile } = await import('../lib/settings-store.js')
const { live } = await import('../lib/live.js')
const { applySave, buildState, listAvailable, resetCatalogCache } = await import('../lib/bridge.js')

// ── S1) normalize ─────────────────────────────────────────────────────
{
  const cleaned = normalize({
    fallback: [
      { provider: 'a', model: 'm1' },
      { provider: 'a' },                    // 缺 model → 丢
      { model: 'm2' },                      // 缺 provider → 丢
      { provider: 'b', model: 'm3', reasoningEffort: 'high' },
      null,
    ],
    somethingElse: 1,
  })
  assert.deepEqual(cleaned.fallback, [
    { provider: 'a', model: 'm1' },
    { provider: 'b', model: 'm3', reasoningEffort: 'high' },
  ])
  assert.equal('autoFallback' in cleaned, false, '不再有"自动挑"这种字段')
  assert.equal('somethingElse' in cleaned, false, '未知字段不该带进来')
  ok('S1) normalize 过滤不完整条目、保留 reasoningEffort、不保留自动字段')
}

// ── S2) 存取往返 ──────────────────────────────────────────────────────
{
  const file = settingsFile()
  assert.ok(file.startsWith(sandbox), `设置文件应落在临时目录：${file}`)
  const result = saveSettings({ fallback: [{ provider: 'x', model: 'y' }] })
  assert.equal(result.ok, true)
  assert.ok(existsSync(file), '文件应真的写出来')
  const back = loadSettings()
  assert.deepEqual(back.fallback, [{ provider: 'x', model: 'y' }])
  ok('S2) 设置能落盘并原样读回（临时目录）')
}

// ── S3) applySave 立刻生效 ────────────────────────────────────────────
{
  const saved = applySave({ fallback: [{ provider: 'p', model: 'q' }] }, () => {})
  assert.equal(saved.ok, true)
  assert.deepEqual(live.fallback, [{ provider: 'p', model: 'q' }])
  assert.deepEqual(loadSettings().fallback, [{ provider: 'p', model: 'q' }], '也要落盘')
  ok('S3) 保存后运行时立刻生效 + 落盘')
}

// ── S4) listAvailable ────────────────────────────────────────────────
{
  const fakeLlm = () => ({
    listProviders: () => [
      { id: 'p1', name: 'Provider One' },
      { id: 'p2', name: 'Provider Two' },
      { id: 'p3', name: 'Empty' },
    ],
    listModels: async (id) => {
      if (id === 'p1') return [{ id: 'm1', name: 'Model One' }, { id: 'm2' }]
      if (id === 'p3') return []
      throw new Error('catalog down')
    },
  })
  const groups = await listAvailable(fakeLlm)
  assert.equal(groups.length, 1, '只有 p1 有模型；p2 抛错、p3 空都该跳过')
  assert.equal(groups[0].provider, 'p1')
  assert.equal(groups[0].name, 'Provider One')
  assert.deepEqual(groups[0].models.map((m) => m.id), ['m1', 'm2'])
  assert.equal(groups[0].models[1].name, 'm2', '没有 name 时用 id 兜底')
  ok('S4) listAvailable 跳过抛错/空的 provider，没有 name 用 id 兜底')
}

// ── S5) buildState ───────────────────────────────────────────────────
{
  // 目录有 60 秒缓存，换一份假数据前先清掉，否则 S4 的结果会被复用。
  resetCatalogCache()
  live.fallback = [{ provider: 'p1', model: 'm1' }]
  const state = await buildState(() => ({
    listProviders: () => [{ id: 'p1', name: 'Provider One' }],
    listModels: async () => [{ id: 'm1', name: 'Model One' }],
  }))
  assert.equal(state.ok, true)
  assert.deepEqual(state.fallback, [{ provider: 'p1', model: 'm1' }])
  assert.equal('autoFallback' in state, false, '状态里不该再有自动挑的开关')
  assert.equal(state.available.length, 1)
  ok('S5) buildState 同时给出当前选择与本机可用模型')
}

rmSync(sandbox, { recursive: true, force: true })
console.log(`\n全部通过：${passed} 个用例。`)
