/**
 * DSH Better Team —— 网页端：插件页里的「额度用完换到哪个模型」面板。
 *
 * 设计原则（用户定调）：
 * - **插件不替用户挑模型**。模型有贵有便宜，替用户选等于替他花钱。
 * - 用户在这里多选模型，勾选顺序就是额度用完后的尝试顺序。
 * - 一个都不选 = 这项功能不启用。
 *
 * 形态对齐官方 Subagent 设置页：分组框 + 提供方小标题 +
 * 每行「模型名 / 提供方 · provider/model」+ 滚动 + 底部保存。
 *
 * 数据来自宿主注册的三条路由（见 lib/bridge.js）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-better-team',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var react = require('react')

    var STYLE_ID = 'dsh-better-team-styles'
    var DEFAULT_PREFIX = '/api/dsh-better-team'

    var CSS = [
      '.bt-card{border-radius:12px;padding:20px;margin:8px 0;background:var(--dsw-alias-bg-l1,rgba(255,255,255,.02));border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22))}',
      '.bt-section{margin-bottom:16px}',
      '.bt-secTitle{font-size:13px;font-weight:600;line-height:1.5;margin-bottom:2px}',
      '.bt-secDesc{font-size:12px;line-height:1.7;color:var(--dsw-alias-label-secondary,rgba(200,205,225,.7));max-width:70ch}',
      '.bt-fieldset{margin-top:12px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:10px;overflow:hidden}',
      '.bt-legend{font-size:12px;line-height:1.6;padding:8px 12px;color:var(--dsw-alias-label-secondary,rgba(200,205,225,.7));border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.16))}',
      '.bt-scroll{max-height:320px;overflow:auto}',
      '.bt-provider{font-size:11px;font-weight:600;letter-spacing:.02em;padding:10px 12px 4px;color:var(--dsw-alias-label-secondary,rgba(200,205,225,.65))}',
      '.bt-row{display:flex;align-items:flex-start;gap:10px;padding:8px 12px;cursor:pointer}',
      '.bt-row:hover{background:var(--dsw-alias-fill-secondary,rgba(128,127,127,.1))}',
      '.bt-check{width:15px;height:15px;margin-top:2px;flex:none;accent-color:#4c8dff;cursor:pointer}',
      '.bt-rowText{min-width:0;flex:1;display:flex;flex-direction:column;gap:1px}',
      '.bt-rowName{font-size:13px;line-height:1.45}',
      '.bt-rowMeta{font-size:11px;line-height:1.45;color:var(--dsw-alias-label-tertiary,rgba(200,205,225,.5));overflow-wrap:anywhere}',
      '.bt-order{flex:none;align-self:center;font-size:11px;min-width:18px;text-align:right;color:var(--dsw-alias-label-tertiary,rgba(200,205,225,.5))}',
      '.bt-foot{display:flex;align-items:center;gap:12px;margin-top:16px}',
      '.bt-btn{font:inherit;font-size:13px;line-height:1;padding:8px 18px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.3));background:var(--dsw-alias-fill-secondary,rgba(128,128,128,.12));color:inherit;cursor:pointer}',
      '.bt-btn[data-primary="true"]{background:#4c8dff;border-color:#4c8dff;color:#fff}',
      '.bt-btn:disabled{opacity:.45;cursor:default}',
      '.bt-status{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,rgba(200,205,225,.7))}',
      '.bt-status[data-error="true"]{color:#ff453a}',
      '.bt-empty{font-size:12px;padding:14px 12px;color:var(--dsw-alias-label-tertiary,rgba(200,205,225,.5))}',
    ].join('')

    function ensureStyles() {
      if (typeof document === 'undefined') return
      // 热更新时样式也要跟着换：内容不同就替换，而不是"有了就跳过"。
      var existing = document.getElementById(STYLE_ID)
      if (existing) {
        if (existing.textContent !== CSS) existing.textContent = CSS
        return
      }
      var style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
    }

    function prefix() {
      if (typeof globalThis === 'undefined') return DEFAULT_PREFIX
      var boot = globalThis.__DSH_BETTER_TEAM__
      return boot && typeof boot.prefix === 'string' && boot.prefix ? boot.prefix : DEFAULT_PREFIX
    }

    function isChinese() {
      var lang = globalThis.navigator !== undefined ? globalThis.navigator.language : ''
      return typeof lang === 'string' && /^zh/i.test(lang)
    }

    function labels() {
      if (isChinese()) {
        return {
          title: '额度用完时，换到哪个模型',
          desc: '子智能体或主对话因为额度用光、被限流而失败时，插件会按你勾选的顺序换到下一个模型继续跑。',
          note: '和官方的「允许 Agent 为子智能体选择模型」互补：那个决定一开始用谁，这里决定中途换谁。',
          hint: '一个都不勾 = 这项不启用。插件不会替你挑模型。',
          legend: '可以换过去的模型（按勾选顺序依次尝试）',
          save: '保存',
          saved: '已保存，立刻生效',
          none: '还没选任何模型：额度用完时不会自动换，需要你自己处理。',
          loading: '正在读取本机模型…',
          empty: '本机没有读到可用的模型',
          failed: '读取失败',
        }
      }
      return {
        title: 'Where to switch when the quota runs out',
        desc: 'When a subagent or the main conversation fails because the quota ran out or the provider is rate-limiting, the plugin moves the whole tree to the next model in the order you picked.',
        note: 'Complements the official “models agents may choose for their subagents”: that one picks the starting model, this one picks the replacement.',
        hint: 'Nothing selected means this feature stays off. The plugin never picks models for you.',
        legend: 'Models to switch to (tried in the order selected)',
        save: 'Save',
        saved: 'Saved; effective immediately',
        none: 'No model selected: nothing switches automatically when the quota runs out.',
        loading: 'Reading models on this machine…',
        empty: 'No available model was found',
        failed: 'Failed to read',
      }
    }

    function api(path, body) {
      var options = body === undefined
        ? { method: 'GET', credentials: 'same-origin' }
        : {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }
      return fetch(prefix() + path, options).then(function (response) {
        return response.json().then(function (payload) { return payload }, function () {
          return { ok: false, error: 'HTTP ' + String(response.status) }
        })
      })
    }

    function keyOf(provider, model) { return provider + '\u0000' + model }

    function Setting() {
      var t = labels()
      var state = react.useState({ loading: true, error: '', available: [], selected: [], meta: {} })
      var view = state[0]
      var set = state[1]
      var saving = react.useState(false)
      var busy = saving[0]
      var setBusy = saving[1]
      var notice = react.useState({ text: '', error: false })
      var msg = notice[0]
      var setMsg = notice[1]

      react.useEffect(function () {
        var alive = true
        api('/state').then(function (payload) {
          if (!alive) return
          if (!payload || payload.ok !== true) {
            set({ loading: false, error: (payload && payload.error) || t.failed, available: [], selected: [] })
            return
          }
          var meta = {}
          ;(payload.fallback || []).forEach(function (x) {
            if (x && x.reasoningEffort) meta[keyOf(x.provider, x.model)] = { reasoningEffort: x.reasoningEffort }
          })
          set({
            loading: false,
            error: '',
            available: payload.available || [],
            selected: (payload.fallback || []).map(function (x) { return keyOf(x.provider, x.model) }),
            meta: meta,
          })
        }, function (error) {
          if (alive) set({ loading: false, error: String(error && error.message), available: [], selected: [] })
        })
        return function () { alive = false }
      }, [])

      function toggleModel(provider, model) {
        var key = keyOf(provider, model)
        setMsg({ text: '', error: false })
        set(function (prev) {
          var next = prev.selected.slice()
          var at = next.indexOf(key)
          if (at === -1) next.push(key)
          else next.splice(at, 1)
          return { loading: prev.loading, error: prev.error, available: prev.available, selected: next, meta: prev.meta }
        })
      }

      function save() {
        setBusy(true)
        setMsg({ text: '', error: false })
        var fallback = view.selected.map(function (key) {
          var parts = key.split('\u0000')
          var kept = view.meta[key]
          return {
            provider: parts[0],
            model: parts[1],
            ...(kept && kept.reasoningEffort ? { reasoningEffort: kept.reasoningEffort } : {}),
          }
        })
        api('/save', { fallback: fallback }).then(function (payload) {
          setBusy(false)
          if (payload && payload.ok === true) setMsg({ text: t.saved, error: false })
          else setMsg({ text: (payload && payload.error) || t.failed, error: true })
        }, function (error) {
          setBusy(false)
          setMsg({ text: String(error && error.message), error: true })
        })
      }

      var body
      if (view.loading) {
        body = react.createElement('div', { className: 'bt-empty' }, t.loading)
      } else if (view.error) {
        body = react.createElement('div', { className: 'bt-empty' }, view.error)
      } else if (view.available.length === 0) {
        body = react.createElement('div', { className: 'bt-empty' }, t.empty)
      } else {
        var rows = []
        view.available.forEach(function (group) {
          rows.push(react.createElement('div', { className: 'bt-provider', key: 'p:' + group.provider }, group.name))
          group.models.forEach(function (model) {
            var key = keyOf(group.provider, model.id)
            var order = view.selected.indexOf(key)
            rows.push(react.createElement('label', { className: 'bt-row', key: key, title: group.provider + '/' + model.id }, [
              react.createElement('input', {
                type: 'checkbox',
                className: 'bt-check',
                checked: order !== -1,
                onChange: function () { toggleModel(group.provider, model.id) },
              }),
              react.createElement('span', { className: 'bt-rowText', key: 'text' }, [
                react.createElement('span', { className: 'bt-rowName', key: 'name' }, model.name),
                react.createElement('span', { className: 'bt-rowMeta', key: 'meta' },
                  group.name + ' · ' + group.provider + '/' + model.id),
              ]),
              react.createElement('span', { className: 'bt-order', key: 'order' }, order === -1 ? '' : String(order + 1)),
            ]))
          })
        })
        body = react.createElement('div', { className: 'bt-scroll' }, rows)
      }

      var children = [
        react.createElement('div', { className: 'bt-section', key: 'head' }, [
          react.createElement('div', { className: 'bt-secTitle', key: 'title' }, t.title),
          react.createElement('div', { className: 'bt-secDesc', key: 'desc' }, t.desc),
          react.createElement('div', { className: 'bt-secDesc', key: 'note' }, t.note),
        ]),
        react.createElement('div', { className: 'bt-fieldset', key: 'list' }, [
          react.createElement('div', { className: 'bt-legend', key: 'legend' }, t.legend),
          body,
        ]),
        react.createElement('div', { className: 'bt-section', key: 'hint', style: { marginTop: '10px' } }, [
          react.createElement('div', { className: 'bt-secDesc', key: 'text' },
            view.selected.length === 0 ? t.none : t.hint),
        ]),
        react.createElement('div', { className: 'bt-foot', key: 'foot' }, [
          react.createElement('button', {
            key: 'save',
            type: 'button',
            className: 'bt-btn',
            'data-primary': 'true',
            disabled: busy || view.loading,
            onClick: save,
          }, t.save),
          react.createElement('span', {
            key: 'msg',
            className: 'bt-status',
            'data-error': msg.error ? 'true' : 'false',
          }, msg.text),
        ]),
      ]

      return react.createElement('div', { className: 'bt-card' }, children)
    }

    function apply(ctx) {
      ensureStyles()
      if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') return

      ctx.slots.inject('plugins.bundle.config', function () {
        return ctx.slots.register(
          { name: 'plugins.bundle.config', key: 'dsh-better-team', id: 'better-team-config-bundle', order: 100 },
          Setting,
        )
      })

      ctx.slots.inject('plugins.row.config', function () {
        var keys = ['dsh-better-team#better-team', 'dsh-better-team#dsh-better-team']
        var entries = []
        for (var i = 0; i < keys.length; i += 1) {
          entries.push(ctx.slots.register(
            { name: 'plugins.row.config', key: keys[i], id: 'better-team-config-row-' + i, order: 100 },
            Setting,
          ))
        }
        return function () {
          for (var j = 0; j < entries.length; j += 1) {
            if (typeof entries[j] === 'function') {
              try { entries[j]() } catch (error) { /* ignore */ }
            }
          }
        }
      })
    }

    exports.apply = apply
    exports.inject = ['slots']
    exports.__ui = { Setting: Setting, labels: labels, prefix: prefix }
    return module.exports
  },
})
