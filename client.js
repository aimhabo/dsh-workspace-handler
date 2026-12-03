/**
 * dsh-workspace-handler · CLIENT half —— 「门禁 · 工作区权限」整页
 *
 * 捆绑格式（client-modules 协议）：经典脚本，只有 `window.__ModuleLoader__.load`
 * 一个入口；工厂里唯一的模块依赖是宿主共享的 react（浏览器模块表提供）。
 * 文件不含模块语法，也不依赖任何宿主 Client 私有包。
 *
 * 挂载面（两个官方槽位，由 apply 内 ctx.slots.inject + ctx.slots.register 注册）：
 *   ① `sidebar.panellist`：root 作用域 list，`id:'workspace-gate'`, `order:6`,
 *      `label:'门禁'` —— 紧贴宿主「技能」（order 5）下方、官方「自动化任务」
 *      （order 10）之前，与旧门禁同一位；图标是内联 SVG 盾牌（抄 icon.svg 的 path）。
 *   ② `main`：root 作用域 keyed，`{ name:'main', key:'workspace-gate' }` —— 主区整页。
 *   两个入口都套了 `Boundary`（componentDidCatch），组件抛错时只留错误占位，不会让
 *   slot 变空白。
 *
 * 页面（单页两栏，全中文）：
 *   顶栏   标题 +「默认：未配置的路径一律拒绝」+ 刷新 + 状态提示 + 门禁总开关分段
 *   左栏   作用域列表：全局 + 每个工作区（label / 完整路径 tooltip / 条目数）
 *          底部「添加工作区」（目录选择器）+「手动输入」退路
 *   右栏   当前作用域：条目表（路径 / 三级分段 / 删除）
 *          「添加目录」表单（粘贴绝对路径 + 选择文件夹 + 级别分段 + 添加）
 *          「最近审计」折叠区（最多 20 条）
 *   状态   错误条 / 成功提示 / 空态文案 / 按钮 disabled / 读取中占位
 *
 * 数据流（宿主半 HTTP 契约见 docs/design-v1.md §7，前缀 /__dsh-workspace-handler）：
 *   挂载 → GET  /state?auditLimit=20
 *   窗口 focus → 静默再拉一次 /state
 *   写操作（/entry、/entry/remove、/workspace、/enabled）返回 { ok, report } 时
 *   直接用 report 更新界面，拿不到 report 才回退到 /state；失败一律显示错误条。
 *   选中的作用域记在 localStorage（'dsh-workspace-handler:scope'）。
 *
 * 样式：只用宿主主题 token（`--dsw-alias-*`），少量字面色只作 fallback；控件样式
 * 仿宿主设置页（13px 正文 / 12px 辅助 / 圆角 8px / 行高 30px 左右）。全局选择器
 * 只有本组件内的 `<style>` 元素（组件卸载即移除），其余全部内联 style。
 *
 * 测试钩子在 data-* 上：data-dsh-panel-entry、data-dsh-plugin、data-gate-scope、
 * data-gate-entry、data-gate-segmented、data-gate-add、data-gate-empty、
 * data-gate-audit、data-gate-error。
 */

window.__ModuleLoader__.load({
  id: 'dsh-workspace-handler',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useState } = React
    const h = React.createElement

    const BASE = '/__dsh-workspace-handler'
    const PANEL_ID = 'workspace-gate'
    const PANEL_ORDER = 6
    const AUDIT_LIMIT = 20
    const SCOPE_STORE_KEY = 'dsh-workspace-handler:scope'
    const PATH_ERROR =
      '请输入绝对路径：盘符路径（如 E:\\shared\\libs）或 UNC 路径（\\\\server\\share\\dir）'

    /** 宿主真实主题 token（`--dsw-alias-*`）；旧 `--dsw-color-*` / 字面色只作兜底。 */
    const C = {
      text: 'var(--dsw-alias-label-primary, var(--dsw-color-text, #e8e8e8))',
      dim: 'var(--dsw-alias-label-secondary, var(--dsw-color-text-secondary, #9aa0a6))',
      card: 'var(--dsw-alias-bg-layer-1, rgba(255,255,255,0.04))',
      card2: 'var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.03))',
      border: 'var(--dsw-alias-border-l1, rgba(255,255,255,0.12))',
      border2: 'var(--dsw-alias-border-l2, rgba(255,255,255,0.2))',
      ok: 'var(--dsw-alias-state-success-primary, #4ade80)',
      warn: 'var(--dsw-alias-state-warn-primary, #fbbf24)',
      bad: 'var(--dsw-alias-state-error-primary, #f87171)',
      idle: 'var(--dsw-alias-state-idle-primary, #9aa0a6)',
      accent: 'var(--dsw-alias-brand-primary, #4d6bfe)',
      /** 主按钮：显式蓝底白字，不依赖主题 token 的明暗（旧实现蓝底黑字在深色主题下不可见）。 */
      accentSolid: '#4d6bfe',
      onAccent: '#ffffff',
    }

    /** 三级颜色：越靠右权限越大。用显式色值保证选中态「底色 + 白字」始终有对比度。 */
    const LEVEL_COLOR = { read: C.warn, write: C.accentSolid, full: C.bad }
    const LEVEL_FALLBACK = { deny: '禁', read: '读', write: '读写', full: '读写删' }
    const OP_LABEL_FALLBACK = { traverse: '浏览', read: '读取', write: '写入', delete: '删除' }
    const DEFAULT_OPS = {
      read: ['traverse', 'read'],
      write: ['traverse', 'read', 'write'],
      full: ['traverse', 'read', 'write', 'delete'],
    }
    const DEFAULT_LEVELS = [
      { id: 'read', label: '读', hint: '列目录 / 读文件；不能写入或删除', allowedOps: DEFAULT_OPS.read },
      { id: 'write', label: '读写', hint: '可以写入 / 修改；不能删除', allowedOps: DEFAULT_OPS.write },
      { id: 'full', label: '读写删', hint: '可以写入 / 修改 / 删除', allowedOps: DEFAULT_OPS.full },
    ]

    // ------------------------------------------------------------------
    // 基础工具
    // ------------------------------------------------------------------

    function errText(err) {
      if (!err) return '未知错误'
      const text = err && err.message ? String(err.message) : String(err)
      return text || '未知错误'
    }

    async function call(path, init) {
      const res = await fetch(path, init)
      let body = null
      try {
        body = await res.json()
      } catch (err) {
        body = null
      }
      if (!res.ok || (body && body.ok === false)) {
        throw new Error((body && body.error) || 'HTTP ' + res.status)
      }
      return body
    }

    function post(path, payload) {
      return call(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload || {}),
      })
    }

    function stripTrailingSeparators(value) {
      return String(value || '').replace(/[\\/]+$/, '')
    }

    /** 与宿主半 normalizePathKey 对齐的近似键（比较 / 去重用；写入时永远送原始路径）。 */
    function pathKeyOf(value) {
      return stripTrailingSeparators(String(value || '').replace(/\//g, '\\')).toLowerCase()
    }

    function scopeIdFor(root) {
      return 'ws:' + pathKeyOf(root)
    }

    function basenameOf(root) {
      const text = stripTrailingSeparators(String(root || ''))
      if (!text) return '（未命名）'
      const parts = text.split(/[\\/]/)
      const last = parts.length ? parts[parts.length - 1] : ''
      return last || text
    }

    /** 只认绝对路径：盘符（E:\ 或 E:/）或 UNC（\\server\share）。 */
    function isAbsolutePath(value) {
      const text = String(value || '').trim()
      if (!text) return false
      if (/^[A-Za-z]:[\\/]/.test(text)) return true
      if (/^\\\\[^\\/]/.test(text)) return true
      return false
    }

    function shortTime(value) {
      const text = String(value || '')
      if (!text) return ''
      const at = text.indexOf('T')
      if (at > 0) {
        const date = text.slice(0, at)
        const time = text.slice(at + 1, at + 6)
        const datePart = date.length >= 10 ? date.slice(5) : date
        return datePart + ' ' + time
      }
      return text
    }

    function normalizeLevels(raw) {
      const list = Array.isArray(raw) ? raw : []
      const kept = []
      for (const item of list) {
        if (!item) continue
        const id = String(item.id || item.level || '')
        if (id !== 'read' && id !== 'write' && id !== 'full') continue
        if (kept.some((row) => row.id === id)) continue
        kept.push({
          id,
          label: item.label || LEVEL_FALLBACK[id],
          hint: item.hint || '',
          allowedOps: Array.isArray(item.allowedOps) ? item.allowedOps : DEFAULT_OPS[id],
        })
      }
      return kept.length ? kept : DEFAULT_LEVELS.slice()
    }

    function levelLabelOf(model, level) {
      const list = normalizeLevels(model && model.levels)
      const hit = list.find((row) => row.id === level)
      return hit ? hit.label : LEVEL_FALLBACK[level] || level
    }

    /** entries 兼容两种形状：[{key,raw,level,...}] 或 { key: { level, ... } }。 */
    function entriesOf(container) {
      const raw = container && container.entries
      if (Array.isArray(raw)) return raw.filter(Boolean)
      if (raw && typeof raw === 'object') {
        return Object.keys(raw).map((key) => {
          const row = raw[key] || {}
          return {
            key,
            raw: row.raw || key,
            level: row.level,
            levelLabel: row.levelLabel,
            allowedOps: row.allowedOps,
            allowedLabels: row.allowedLabels,
            updatedAt: row.updatedAt,
          }
        })
      }
      return []
    }

    function countsOf(container, entries) {
      const counts = container && container.counts
      if (counts && typeof counts === 'object') {
        const read = Number(counts.read) || 0
        const write = Number(counts.write) || 0
        const full = Number(counts.full) || 0
        return {
          read,
          write,
          full,
          total: Number(counts.total) || read + write + full,
        }
      }
      const out = { read: 0, write: 0, full: 0, total: 0 }
      for (const row of entries) {
        if (!row) continue
        if (row.level === 'read' || row.level === 'write' || row.level === 'full') {
          out[row.level] += 1
          out.total += 1
        }
      }
      return out
    }

    /**
     * 合并两个来源：`workspaces`（已配置，含 entries/counts）+ `workspacesRegistered`
     * （DSH 已注册、可能未配置）。按规范化后的 root 去重；已配置优先。
     */
    function buildWorkspaceList(model) {
      const out = []
      const seen = {}
      const configured = model && Array.isArray(model.workspaces) ? model.workspaces : []
      const registered = model && Array.isArray(model.workspacesRegistered) ? model.workspacesRegistered : []
      for (const ws of configured) {
        if (!ws) continue
        const root = ws.root || ws.key || ''
        const id = scopeIdFor(root)
        if (!root || seen[id]) continue
        seen[id] = true
        const entries = entriesOf(ws)
        out.push({
          id,
          root,
          key: ws.key || root,
          label: ws.label || basenameOf(root),
          entries,
          counts: countsOf(ws, entries),
          configured: true,
          registeredId: null,
        })
      }
      for (const item of registered) {
        if (!item) continue
        const root = item.root || ''
        if (!root) continue
        const id = scopeIdFor(root)
        if (seen[id]) {
          const found = out.find((row) => row.id === id)
          if (found && !found.label && item.label) found.label = item.label
          if (found && !found.registeredId) found.registeredId = item.id || null
          continue
        }
        seen[id] = true
        out.push({
          id,
          root,
          key: root,
          label: item.label || basenameOf(root),
          entries: [],
          counts: { read: 0, write: 0, full: 0, total: 0 },
          configured: item.configured === true,
          registeredId: item.id || null,
        })
      }
      return out
    }

    function resolveScope(model, selectionId) {
      const id = String(selectionId || 'global')
      if (id !== 'global') {
        const hit = buildWorkspaceList(model).find((row) => row.id === id)
        if (hit) return { kind: 'workspace', ws: hit }
      }
      return { kind: 'global' }
    }

    function totalEntryCount(model) {
      const globalEntries = entriesOf(model && model.global)
      let total = countsOf(model && model.global, globalEntries).total
      for (const row of buildWorkspaceList(model)) total += row.counts.total
      return total
    }

    function auditEntriesOf(model) {
      const audit = model && model.audit
      const entries = audit && Array.isArray(audit.entries) ? audit.entries.filter(Boolean) : []
      return entries.slice(0, AUDIT_LIMIT)
    }

    function auditTotalOf(model) {
      const audit = model && model.audit
      return audit && typeof audit.total === 'number' ? audit.total : auditEntriesOf(model).length
    }

    function readStoredScope() {
      try {
        return window.localStorage.getItem(SCOPE_STORE_KEY) || 'global'
      } catch (err) {
        return 'global'
      }
    }

    function writeStoredScope(value) {
      try {
        window.localStorage.setItem(SCOPE_STORE_KEY, value)
      } catch (err) {
        /* localStorage 不可用时只是记不住选中项，不影响功能 */
      }
    }

    // ------------------------------------------------------------------
    // 组件内局部样式（只影响本面板；随组件卸载一起消失）
    // ------------------------------------------------------------------

    const CSS_TEXT = [
      '.wsgate-input::placeholder{color:var(--dsw-alias-label-secondary,#9aa0a6);opacity:.72}',
      '.wsgate-input:hover{border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.24))!important}',
      '.wsgate-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#4d6bfe)!important;box-shadow:0 0 0 3px rgba(77,107,254,.16)}',
      '.wsgate-scope:hover{background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.04))!important}',
      '.wsgate-entry:hover{background:var(--dsw-alias-bg-layer-2,rgba(255,255,255,.03))}',
      '.wsgate-del:hover:not(:disabled){color:var(--dsw-alias-state-error-primary,#f87171)!important;border-color:var(--dsw-alias-state-error-primary,#f87171)!important}',
      '.wsgate-summary{list-style:none}',
      '.wsgate-summary::-webkit-details-marker{display:none}',
      '.wsgate-summary::before{content:"\\25B8";display:inline-block;width:14px;color:var(--dsw-alias-label-secondary,#9aa0a6)}',
      'details[open]>.wsgate-summary::before{content:"\\25BE"}',
      '@media (max-width:860px){.wsgate-body{flex-direction:column!important}.wsgate-aside{width:auto!important;flex:0 0 auto!important;border-right:none!important;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.12))!important}}',
    ].join('\n')

    // ------------------------------------------------------------------
    // 基础控件（纯函数，无 hook；样式仿宿主设置页）
    // ------------------------------------------------------------------

    function GateIcon(props) {
      const size = props && typeof props.size === 'number' ? props.size : 16
      return h(
        'svg',
        {
          'data-dsh-panel-entry': PANEL_ID,
          viewBox: '0 0 64 64',
          width: size,
          height: size,
          fill: 'none',
          'aria-hidden': 'true',
          style: { display: 'block', pointerEvents: 'none' },
        },
        h('path', {
          d: 'M32 6 54 15v17c0 13-9.4 22.9-22 26C19.4 54.9 10 45 10 32V15L32 6Z',
          fill: '#2f6fb3',
          stroke: '#1d4d82',
          strokeWidth: 2,
        }),
        h('rect', { x: 24, y: 29, width: 16, height: 14, rx: 2.5, fill: '#eaf2fb' }),
        h('path', {
          d: 'M27.5 29v-3.2a4.5 4.5 0 1 1 9 0V29',
          stroke: '#eaf2fb',
          strokeWidth: 2.6,
          strokeLinecap: 'round',
        }),
        h('circle', { cx: 32, cy: 35.5, r: 2.2, fill: '#2f6fb3' }),
      )
    }

    class Boundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { err: null }
      }

      static getDerivedStateFromError(err) {
        return { err }
      }

      componentDidCatch(err) {
        console.error('[dsh-workspace-handler] 渲染出错：', err)
      }

      render() {
        if (this.state.err) {
          return h(
            'div',
            {
              'data-gate-error': 'boundary',
              style: {
                padding: '12px',
                borderRadius: '8px',
                border: '1px solid ' + C.bad,
                color: C.bad,
                fontSize: '12px',
                lineHeight: 1.6,
                margin: '4px',
                wordBreak: 'break-all',
              },
            },
            '这一块渲染出错：' + errText(this.state.err) + '（可刷新页面重试）',
          )
        }
        return this.props.children
      }
    }

    function Button(props) {
      const disabled = props.disabled === true
      return h(
        'button',
        {
          type: 'button',
          onClick: disabled ? undefined : props.onClick,
          disabled,
          title: props.title,
          'data-gate-action': props.action || undefined,
          style: {
            cursor: disabled ? 'default' : 'pointer',
            fontSize: props.small ? '11px' : '12px',
            fontWeight: props.primary ? 600 : 500,
            lineHeight: '20px',
            padding: props.small ? '3px 8px' : '5px 11px',
            borderRadius: '8px',
            background: props.primary ? C.accentSolid : 'transparent',
            color: props.primary ? C.onAccent : props.color || C.text,
            border: props.primary ? '1px solid transparent' : '1px solid ' + (props.borderColor || C.border),
            opacity: disabled ? 0.45 : 1,
            whiteSpace: 'nowrap',
            flex: '0 0 auto',
          },
        },
        props.label,
      )
    }

    function Badge(props) {
      return h(
        'span',
        {
          style: {
            fontSize: '11px',
            lineHeight: '18px',
            padding: '0 7px',
            borderRadius: '999px',
            border: '1px solid ' + (props.color || C.border),
            color: props.color || C.dim,
            whiteSpace: 'nowrap',
            flex: '0 0 auto',
          },
        },
        props.text,
      )
    }

    function Line(props) {
      return h(
        'div',
        {
          style: Object.assign(
            { fontSize: '11px', color: C.dim, marginTop: '3px', lineHeight: '16px', wordBreak: 'break-all' },
            props.style || {},
          ),
        },
        props.children,
      )
    }

    /** 通用分段控件：一格里若干档，当前档高亮。 */
    function Segmented(props) {
      const options = props.options || []
      const busy = props.busy === true
      return h(
        'div',
        {
          'data-gate-segmented': props.scope || 'row',
          role: 'group',
          'aria-label': props.ariaLabel || '选项',
          style: {
            display: 'inline-flex',
            padding: '2px',
            gap: '2px',
            borderRadius: '9px',
            border: '1px solid ' + C.border,
            background: C.card2,
            flex: '0 0 auto',
          },
        },
        options.map((item) => {
          const active = item.id === props.value
          return h(
            'button',
            {
              key: item.id,
              type: 'button',
              disabled: busy,
              'aria-pressed': active ? 'true' : 'false',
              title: item.title || item.label,
              onClick: () => {
                if (!busy) props.onPick(item.id)
              },
              style: {
                cursor: busy ? 'default' : 'pointer',
                fontSize: '11px',
                lineHeight: '20px',
                padding: '0 9px',
                borderRadius: '7px',
                border: 'none',
                background: active ? item.color || C.accentSolid : 'transparent',
                color: active ? item.textColor || C.onAccent : C.dim,
                fontWeight: active ? 700 : 500,
                opacity: busy ? 0.55 : 1,
              },
            },
            item.label,
          )
        }),
      )
    }

    function SectionTitle(props) {
      return h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        h('div', { style: { fontSize: '13px', fontWeight: 700, color: C.text } }, props.title),
        props.hint ? h('span', { style: { fontSize: '11px', color: C.dim } }, props.hint) : null,
        h('span', { style: { flex: '1 1 auto' } }),
        props.right || null,
      )
    }

    function ErrorBar(props) {
      return h(
        'div',
        {
          role: 'alert',
          'data-gate-error': 'true',
          style: {
            display: 'flex',
            alignItems: 'flex-start',
            gap: '8px',
            marginBottom: '10px',
            padding: '7px 10px',
            borderRadius: '8px',
            border: '1px solid ' + C.bad,
            background: 'rgba(248,113,113,0.10)',
            color: C.bad,
            fontSize: '12px',
            lineHeight: '18px',
          },
        },
        h('span', { style: { flex: '1 1 auto', wordBreak: 'break-all' } }, '✗ ' + props.text),
        props.onDismiss
          ? h(
              'button',
              {
                type: 'button',
                onClick: props.onDismiss,
                title: '关闭',
                'aria-label': '关闭错误提示',
                style: {
                  cursor: 'pointer',
                  border: 'none',
                  background: 'transparent',
                  color: C.bad,
                  fontSize: '12px',
                  lineHeight: '18px',
                  padding: '0 2px',
                  flex: '0 0 auto',
                },
              },
              '✕',
            )
          : null,
      )
    }

    function NoticeBar(props) {
      return h(
        'div',
        {
          role: 'status',
          'data-gate-notice': 'true',
          style: {
            display: 'flex',
            alignItems: 'flex-start',
            gap: '8px',
            marginBottom: '10px',
            padding: '7px 10px',
            borderRadius: '8px',
            border: '1px solid ' + C.ok,
            background: 'rgba(74,222,128,0.10)',
            color: C.ok,
            fontSize: '12px',
            lineHeight: '18px',
          },
        },
        h('span', { style: { flex: '1 1 auto', wordBreak: 'break-all' } }, '✓ ' + props.text),
        props.onDismiss
          ? h(
              'button',
              {
                type: 'button',
                onClick: props.onDismiss,
                title: '关闭',
                'aria-label': '关闭成功提示',
                style: {
                  cursor: 'pointer',
                  border: 'none',
                  background: 'transparent',
                  color: C.ok,
                  fontSize: '12px',
                  lineHeight: '18px',
                  padding: '0 2px',
                  flex: '0 0 auto',
                },
              },
              '✕',
            )
          : null,
      )
    }

    // ------------------------------------------------------------------
    // 侧栏作用域行 / 条目行（纯展示）
    // ------------------------------------------------------------------

    function ScopeRow(props) {
      return h(
        'button',
        {
          type: 'button',
          'data-gate-scope': props.id,
          title: props.title || props.label,
          'aria-pressed': props.active ? 'true' : 'false',
          onClick: props.onSelect,
          className: 'wsgate-scope',
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            width: '100%',
            textAlign: 'left',
            cursor: 'pointer',
            padding: '7px 9px',
            borderRadius: '8px',
            marginTop: '4px',
            boxSizing: 'border-box',
            border: '1px solid ' + (props.active ? C.border2 : 'transparent'),
            background: props.active ? C.card : 'transparent',
            color: C.text,
            fontFamily: 'inherit',
          },
        },
        h(
          'span',
          { style: { flex: '1 1 auto', minWidth: 0, display: 'block' } },
          h(
            'span',
            {
              style: {
                display: 'block',
                fontSize: '13px',
                fontWeight: props.active ? 600 : 500,
                color: C.text,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                lineHeight: '20px',
              },
            },
            props.label,
          ),
          h(
            'span',
            {
              style: {
                display: 'block',
                fontSize: '11px',
                color: C.dim,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                lineHeight: '15px',
              },
            },
            props.subtitle,
          ),
        ),
        h(
          'span',
          {
            style: {
              flex: '0 0 auto',
              fontSize: '11px',
              color: props.count > 0 ? C.dim : C.idle,
              minWidth: '18px',
              textAlign: 'right',
            },
          },
          String(props.count),
        ),
      )
    }

    function EntryRow(props) {
      const entry = props.entry
      const shown = String(entry.raw || entry.key || '')
      const level = entry.level
      const ops = Array.isArray(entry.allowedOps) && entry.allowedOps.length ? entry.allowedOps : DEFAULT_OPS[level] || []
      const opLabels = Array.isArray(entry.allowedLabels) && entry.allowedLabels.length
        ? entry.allowedLabels
        : ops.map((op) => OP_LABEL_FALLBACK[op] || op)
      const meta = []
      if (opLabels.length) meta.push('允许：' + opLabels.join(' / '))
      if (entry.updatedAt) meta.push('更新于 ' + shortTime(entry.updatedAt))
      return h(
        'div',
        {
          'data-gate-entry': entry.key || shown,
          className: 'wsgate-entry',
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '6px 10px',
            borderBottom: '1px solid ' + C.border,
            minHeight: '36px',
            boxSizing: 'border-box',
          },
        },
        h(
          'div',
          { style: { flex: '1 1 auto', minWidth: 0, display: 'flex', alignItems: 'flex-start', gap: '7px' } },
          h('span', {
            style: {
              width: '6px',
              height: '6px',
              borderRadius: '50%',
              marginTop: '6px',
              flex: '0 0 auto',
              background: LEVEL_COLOR[level] || C.idle,
            },
          }),
          h(
            'div',
            { style: { minWidth: 0 } },
            h(
              'div',
              {
                title: shown,
                style: { fontSize: '12px', color: C.text, wordBreak: 'break-all', lineHeight: '18px' },
              },
              shown,
            ),
            meta.length
              ? h(
                  'div',
                  { style: { fontSize: '11px', color: C.dim, lineHeight: '16px', wordBreak: 'break-all' } },
                  meta.join(' · '),
                )
              : null,
          ),
        ),
        h(
          'div',
          { style: { width: '150px', flex: '0 0 auto', display: 'flex', justifyContent: 'center' } },
          h(Segmented, {
            scope: 'entry:' + shown,
            options: props.levels,
            value: level,
            busy: props.busy,
            ariaLabel: '访问级别',
            onPick: (next) => props.onPickLevel(entry, next),
          }),
        ),
        h(
          'button',
          {
            type: 'button',
            title: '删除这条目录授权（删除后回落到上级 / 全局 / 默认拒绝）',
            'aria-label': '删除 ' + shown,
            disabled: props.busy,
            onClick: () => props.onRemoveEntry(entry),
            className: 'wsgate-del',
            style: {
              flex: '0 0 auto',
              width: '28px',
              height: '26px',
              borderRadius: '7px',
              border: '1px solid ' + C.border,
              background: 'transparent',
              color: C.dim,
              fontSize: '12px',
              lineHeight: '20px',
              cursor: props.busy ? 'default' : 'pointer',
              opacity: props.busy ? 0.5 : 1,
            },
          },
          '✕',
        ),
      )
    }

    function AuditRow(props) {
      const entry = props.entry
      const allowed = entry.allowed === true
      const parts = []
      parts.push(entry.atLocal || shortTime(entry.at) || '-')
      if (entry.tool) parts.push('工具 ' + entry.tool)
      else if (entry.channel) parts.push(entry.channel)
      if (entry.op) parts.push(OP_LABEL_FALLBACK[entry.op] || entry.op)
      if (entry.target) parts.push(entry.target)
      parts.push(allowed ? '放行' : entry.allowed === false ? '拒绝' : '记录')
      if (entry.level) parts.push('级别 ' + (LEVEL_FALLBACK[entry.level] || entry.level))
      if (entry.matchedKey) parts.push('命中 ' + entry.matchedKey)
      if (entry.reason) parts.push(entry.reason)
      return h(
        'div',
        {
          style: {
            fontSize: '11px',
            lineHeight: '17px',
            color: entry.allowed === false ? C.bad : C.dim,
            wordBreak: 'break-all',
            padding: '1px 0',
          },
        },
        parts.join(' · '),
      )
    }

    /** 删除日志一行（序号 / 时间 / 作用域 / 会话名称 / 目标）。 */
    function DeleteLogRow(props) {
      const entry = props.entry || {}
      const columns = '46px 132px 150px minmax(120px,1fr) minmax(160px,1.4fr)'
      const cells = [
        String(entry.seq ?? '-'),
        entry.atLocal || shortTime(entry.at) || '-',
        entry.scopeLabel || entry.scope || '-',
        entry.sessionTitle || (entry.sessionId ? '会话 ' + String(entry.sessionId).slice(0, 8) : '-'),
        entry.target || '-',
      ]
      return h(
        'div',
        {
          className: 'wsgate-dlrow',
          style: {
            display: 'grid',
            gridTemplateColumns: columns,
            gap: '8px',
            padding: '3px 4px',
            fontSize: '11px',
            lineHeight: '16px',
            color: C.dim,
            borderTop: '1px solid ' + C.border,
          },
        },
        cells.map((text, index) =>
          h(
            'div',
            {
              key: index,
              title: text,
              style: {
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                color: index === 0 ? C.text : C.dim,
              },
            },
            text,
          ),
        ),
      )
    }

    /** 删除日志：只记门禁放行的删除操作；每页 20 条，不限制总条数。 */
    function DeleteLogSection(props) {
      const data = props.data || {}
      const entries = Array.isArray(data.entries) ? data.entries : []
      const total = Number.isFinite(data.total) ? data.total : 0
      const page = Number.isFinite(data.page) && data.page > 0 ? data.page : 1
      const pages = Number.isFinite(data.pages) ? data.pages : 0
      const busy = props.busy === true
      const error = data.error || null
      const columns = '46px 132px 150px minmax(120px,1fr) minmax(160px,1.4fr)'
      return h(
        'details',
        {
          'data-gate-deletelog': 'true',
          style: { marginTop: '16px', borderTop: '1px solid ' + C.border, paddingTop: '10px' },
        },
        h(
          'summary',
          {
            className: 'wsgate-summary',
            style: { cursor: 'pointer', fontSize: '12px', fontWeight: 600, color: C.text, userSelect: 'none' },
          },
          '删除日志',
          total ? '（共 ' + total + ' 条）' : '（暂无记录）',
        ),
        h(Line, { style: { marginTop: '4px' } }, '只记录门禁放行的删除操作（删除授权条目本身不在此列）；每页 20 条，不限制总记录上限。'),
        error ? h('div', { style: { fontSize: '12px', color: C.bad, marginTop: '4px' } }, '⚠ ' + String(error)) : null,
        entries.length
          ? h(
              'div',
              { style: { marginTop: '6px', overflowX: 'auto' } },
              h(
                'div',
                { style: { minWidth: '640px' } },
                h(
                  'div',
                  {
                    style: {
                      display: 'grid',
                      gridTemplateColumns: columns,
                      gap: '8px',
                      padding: '3px 4px',
                      fontSize: '11px',
                      fontWeight: 600,
                      color: C.text,
                    },
                  },
                  ['序号', '时间', '作用域', '会话名称', '目标'].map((label, index) => h('div', { key: index }, label)),
                ),
                entries.map((entry, index) => h(DeleteLogRow, { key: entry && entry.seq !== undefined ? entry.seq : index, entry })),
              ),
            )
          : h(
              Line,
              { style: { marginTop: '6px' } },
              '还没有删除操作记录。门禁启用后，通过工具删除文件/目录且被放行时会记在这里。',
            ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px', flexWrap: 'wrap' } },
          h(Button, { label: '刷新', small: true, onClick: () => props.onPage(page), disabled: busy }),
          h(Button, { label: '上一页', small: true, onClick: () => props.onPage(page - 1), disabled: busy || page <= 1 }),
          h('span', { style: { fontSize: '11px', color: C.dim } }, '第 ' + page + ' / ' + Math.max(pages, 1) + ' 页 · 每页 20 条 · 共 ' + total + ' 条'),
          h(Button, { label: '下一页', small: true, onClick: () => props.onPage(page + 1), disabled: busy || page >= pages }),
        ),
      )
    }

    // ------------------------------------------------------------------
    // 纯视图：只吃 props（便于离线自测；容器只管取数）
    // ------------------------------------------------------------------

    function GateView(props) {
      const model = props.model

      // 还没读到状态：只给一个可刷新的占位，不渲染半截页面。
      if (!model) {
        return h(
          'div',
          {
            'data-dsh-plugin': PANEL_ID,
            style: {
              height: '100%',
              display: 'flex',
              flexDirection: 'column',
              background: C.card2,
              color: C.text,
              fontFamily: 'inherit',
              boxSizing: 'border-box',
            },
          },
          h(
            'div',
            { style: { padding: '12px 20px 10px', borderBottom: '1px solid ' + C.border2 } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap' } },
              h('div', { style: { fontSize: '18px', fontWeight: 750, letterSpacing: '0.2px' } }, '门禁 · 工作区权限'),
              h('div', { style: { fontSize: '12px', color: C.dim } }, '默认：未配置的路径一律拒绝'),
              h('span', { style: { flex: '1 1 auto' } }),
              h(Button, {
                label: props.busy ? '刷新中…' : '刷新',
                onClick: props.onRefresh,
                disabled: props.busy,
              }),
            ),
          ),
          h(
            'div',
            { style: { padding: '20px' } },
            props.error ? h(ErrorBar, { text: props.error, onDismiss: props.onDismissError }) : null,
            h(
              'div',
              {
                style: {
                  padding: '26px 20px',
                  textAlign: 'center',
                  borderRadius: '12px',
                  border: '1px dashed ' + C.border2,
                  background: C.card,
                  color: C.dim,
                  fontSize: '13px',
                  lineHeight: 1.7,
                },
              },
              props.busy ? '读取中…' : '还没有读到门禁状态。点「刷新」重试。',
            ),
          ),
        )
      }

      const workspaces = buildWorkspaceList(model)
      const active = resolveScope(model, props.selectionId)
      const levels = normalizeLevels(model.levels)
      const enabled = model.enabled === true
      const globalEntries = entriesOf(model.global)
      const globalCounts = countsOf(model.global, globalEntries)
      const activeWorkspace = active.kind === 'workspace' ? active.ws : null
      const activeEntries = activeWorkspace ? activeWorkspace.entries : globalEntries
      const activeCounts = activeWorkspace ? activeWorkspace.counts : globalCounts
      const activeLabel = activeWorkspace ? activeWorkspace.label : '全局'
      const pickerAvailable = !(model.features && model.features.picker === false)
      const auditEntries = auditEntriesOf(model)
      const auditTotal = auditTotalOf(model)

      const levelOptions = levels.map((item) => ({
        id: item.id,
        label: item.label,
        title: item.label + (item.hint ? '：' + item.hint : ''),
        color: LEVEL_COLOR[item.id] || C.accentSolid,
        textColor: item.id === 'read' ? '#1a1a1a' : C.onAccent,
      }))
      const enabledOptions = [
        { id: 'on', label: '已启用', title: '门禁拦截工具调用', color: C.ok, textColor: '#0b0e14' },
        { id: 'off', label: '已停用', title: '门禁不拦截任何工具调用', color: C.idle, textColor: C.onAccent },
      ]
      const pickedLevel = levels.find((row) => row.id === props.levelDraft) || levels[0]
      const addLevelOptions = levelOptions

      return h(
        'div',
        {
          'data-dsh-plugin': PANEL_ID,
          style: {
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            background: C.card2,
            color: C.text,
            fontFamily: 'inherit',
            boxSizing: 'border-box',
            overflow: 'hidden',
          },
        },

        // —— 局部样式（主题 token；只作用于本面板） ——
        h('style', { key: 'wsgate-style' }, CSS_TEXT),

        // —— 顶栏 ——
        h(
          'div',
          {
            style: {
              padding: '12px 20px 10px',
              borderBottom: '1px solid ' + C.border2,
              background: C.card2,
              flex: '0 0 auto',
            },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap' } },
            h('div', { style: { fontSize: '18px', fontWeight: 750, letterSpacing: '0.2px' } }, '门禁 · 工作区权限'),
            h('div', { style: { fontSize: '12px', color: C.dim } }, '默认：未配置的路径一律拒绝'),
            h('span', { style: { flex: '1 1 auto' } }),
            h(Button, {
              label: props.busy ? '刷新中…' : '刷新',
              onClick: props.onRefresh,
              disabled: props.busy,
              action: 'refresh',
            }),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '8px' } },
            h('span', {
              'aria-hidden': true,
              style: {
                width: '7px',
                height: '7px',
                borderRadius: '50%',
                flex: '0 0 auto',
                background: enabled ? C.ok : C.warn,
              },
            }),
            h(
              'span',
              { 'data-gate-enabled': enabled ? 'true' : 'false', style: { fontSize: '12px', color: enabled ? C.ok : C.warn } },
              enabled ? '门禁已启用：未配置的路径一律拒绝' : '门禁已停用，工具不被拦截',
            ),
            enabled
              ? null
              : h('span', { style: { fontSize: '11px', color: C.dim } }, '（仍可在这里配置，确认规则后再启用）'),
            h('span', { style: { flex: '1 1 auto' } }),
            h('span', { style: { fontSize: '11px', color: C.dim } }, '门禁总开关'),
            h(Segmented, {
              scope: 'enabled',
              options: enabledOptions,
              value: enabled ? 'on' : 'off',
              busy: props.busy,
              ariaLabel: '门禁总开关',
              onPick: (id) => props.onToggleEnabled(id === 'on'),
            }),
            model.version ? h('span', { style: { fontSize: '11px', color: C.dim } }, 'v' + model.version) : null,
          ),
          model.files && model.files.stateError
            ? h(
                'div',
                { style: { marginTop: '6px', fontSize: '11px', color: C.warn, wordBreak: 'break-all' } },
                '状态文件读取异常：' + model.files.stateError,
              )
            : null,
        ),

        // —— 主体：左作用域 / 右详情 ——
        h(
          'div',
          { className: 'wsgate-body', style: { display: 'flex', flex: '1 1 auto', minHeight: 0 } },

          // 左栏
          h(
            'div',
            {
              className: 'wsgate-aside',
              style: {
                width: '252px',
                flex: '0 0 252px',
                borderRight: '1px solid ' + C.border,
                padding: '12px 10px 14px',
                overflow: 'auto',
                boxSizing: 'border-box',
                display: 'flex',
                flexDirection: 'column',
              },
            },
            h(
              'div',
              { style: { fontSize: '12px', fontWeight: 700, color: C.dim, letterSpacing: '0.4px', padding: '0 4px 4px' } },
              '作用域',
            ),
            h(ScopeRow, {
              id: 'global',
              label: '全局',
              subtitle: '所有工作区继承 · ' + globalCounts.total + ' 条',
              title: '全局：所有工作区继承；工作区自己的条目覆盖重叠目录',
              count: globalCounts.total,
              active: active.kind === 'global',
              onSelect: () => props.onSelectScope('global'),
            }),
            workspaces.length
              ? workspaces.map((ws) =>
                  h(ScopeRow, {
                    key: ws.id,
                    id: ws.id,
                    label: ws.label,
                    subtitle: (ws.configured ? '' : '未配置 · ') + ws.root,
                    title: ws.root,
                    count: ws.counts.total,
                    active: active.kind === 'workspace' && active.ws.id === ws.id,
                    onSelect: () => props.onSelectScope(ws.id),
                  }),
                )
              : h(Line, { style: { padding: '6px 4px' } }, '宿主还没有登记工作区。'),
            h('div', { style: { flex: '1 1 auto', minHeight: '12px' } }),
            h(
              'div',
              { style: { borderTop: '1px solid ' + C.border, paddingTop: '10px', marginTop: '10px' } },
              h(
                'div',
                { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                h(Button, {
                  label: props.picking ? '选择中…' : '添加工作区…',
                  onClick: props.onAddWorkspace,
                  disabled: props.busy || props.picking || !pickerAvailable,
                  title: pickerAvailable ? '调用系统目录选择器登记工作区' : '宿主未提供目录选择器，请用「手动输入」',
                  primary: true,
                }),
                h(Button, {
                  label: props.wsDraftOpen ? '收起' : '手动输入',
                  onClick: props.onToggleWsDraft,
                  disabled: props.busy,
                  small: true,
                }),
              ),
              !pickerAvailable ? h(Line, null, '宿主未提供目录选择器，请用「手动输入」粘贴工作区根目录。') : null,
              props.wsDraftOpen
                ? h(
                    'div',
                    { style: { marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '6px' } },
                    h('input', {
                      className: 'wsgate-input',
                      value: props.wsDraft,
                      spellCheck: false,
                      placeholder: '工作区根目录，如 E:\\Proj\\alpha',
                      onChange: (event) => props.onWsDraftInput(event.target.value),
                      onKeyDown: (event) => {
                        if (event.key === 'Enter') props.onAddWorkspaceManual()
                      },
                      style: {
                        width: '100%',
                        boxSizing: 'border-box',
                        fontSize: '12px',
                        padding: '6px 9px',
                        borderRadius: '8px',
                        border: '1px solid ' + C.border2,
                        background: C.card2,
                        color: C.text,
                      },
                    }),
                    h(Button, {
                      label: '登记工作区',
                      onClick: props.onAddWorkspaceManual,
                      disabled: props.busy || !String(props.wsDraft || '').trim(),
                      primary: true,
                    }),
                    props.wsError
                      ? h('div', { style: { fontSize: '11px', color: C.bad, lineHeight: '16px' } }, props.wsError)
                      : null,
                  )
                : h(Line, null, '把某个目录登记成工作区后，就能给它单独配权限。'),
            ),
          ),

          // 右栏
          h(
            'div',
            { style: { flex: '1 1 auto', minWidth: 0, overflow: 'auto', padding: '16px 20px 32px', boxSizing: 'border-box' } },
            props.error ? h(ErrorBar, { text: props.error, onDismiss: props.onDismissError }) : null,
            props.notice ? h(NoticeBar, { text: props.notice, onDismiss: props.onDismissNotice }) : null,

            // 作用域抬头
            h(
              'div',
              { style: { display: 'flex', alignItems: 'flex-start', gap: '10px', flexWrap: 'wrap' } },
              h(
                'div',
                { style: { flex: '1 1 260px', minWidth: 0 } },
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                  h('div', { style: { fontSize: '16px', fontWeight: 700 } }, activeLabel),
                  activeWorkspace
                    ? h(Badge, {
                        text: activeWorkspace.configured ? '已单独配置' : '未配置',
                        color: activeWorkspace.configured ? C.accent : C.idle,
                      })
                    : h(Badge, { text: '所有工作区共用', color: C.dim }),
                ),
                h(
                  'div',
                  {
                    title: activeWorkspace ? activeWorkspace.root : '',
                    style: { fontSize: '11px', color: C.dim, wordBreak: 'break-all', marginTop: '2px', lineHeight: '16px' },
                  },
                  activeWorkspace ? activeWorkspace.root : '全局设置被所有工作区继承；工作区自己的条目覆盖重叠目录。',
                ),
              ),
              h(
                'div',
                { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
                h(Badge, { text: '共 ' + activeCounts.total + ' 条', color: C.dim }),
                h(Badge, { text: '读 ' + activeCounts.read, color: LEVEL_COLOR.read }),
                h(Badge, { text: '读写 ' + activeCounts.write, color: LEVEL_COLOR.write }),
                h(Badge, { text: '读写删 ' + activeCounts.full, color: LEVEL_COLOR.full }),
                activeWorkspace && activeWorkspace.configured
                  ? h(Button, {
                      label: '移除工作区设置',
                      small: true,
                      onClick: props.onRemoveWorkspace,
                      disabled: props.busy,
                      title: '删除这个工作区的单独设置，之后完全继承全局',
                      borderColor: C.border2,
                    })
                  : null,
              ),
            ),

            // 条目表
            h(
              'div',
              {
                style: {
                  marginTop: '12px',
                  border: '1px solid ' + C.border,
                  borderRadius: '10px',
                  background: C.card,
                  overflow: 'hidden',
                },
              },
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '6px 10px',
                    borderBottom: '1px solid ' + C.border,
                    fontSize: '11px',
                    color: C.dim,
                  },
                },
                h('span', { style: { flex: '1 1 auto' } }, '路径'),
                h('span', { style: { width: '150px', flex: '0 0 auto', textAlign: 'center' } }, '级别'),
                h('span', { style: { width: '28px', flex: '0 0 auto', textAlign: 'right' } }, '操作'),
              ),
              activeEntries.length
                ? activeEntries.map((entry) =>
                    h(EntryRow, {
                      key: entry.key || entry.raw,
                      entry,
                      levels: levelOptions,
                      busy: props.busy,
                      onPickLevel: props.onPickLevel,
                      onRemoveEntry: props.onRemoveEntry,
                    }),
                  )
                : h(
                    'div',
                    {
                      'data-gate-empty': 'true',
                      style: { padding: '26px 20px', textAlign: 'center', color: C.dim },
                    },
                    h('div', { style: { fontSize: '26px', lineHeight: '32px' } }, '🛡'),
                    h(
                      'div',
                      { style: { fontSize: '14px', fontWeight: 700, color: C.text, marginTop: '6px' } },
                      activeWorkspace ? '这个工作区还没有单独的目录授权' : '全局还没有目录授权',
                    ),
                    h(
                      'div',
                      { style: { fontSize: '12px', lineHeight: '18px', marginTop: '4px' } },
                      activeWorkspace
                        ? '它目前完全继承全局设置。在这里添加条目，会覆盖同目录的全局设置。'
                        : '未命中任何设置的路径一律拒绝。先把要用的目录加进来，并给每条选好级别。',
                    ),
                  ),
            ),

            // 添加目录
            h(
              'div',
              {
                'data-gate-add': 'bar',
                style: {
                  marginTop: '14px',
                  padding: '12px',
                  borderRadius: '12px',
                  border: '1px solid ' + C.border,
                  background: C.card,
                },
              },
              h('div', { style: { fontSize: '13px', fontWeight: 700 } }, '添加目录'),
              h(
                Line,
                null,
                activeWorkspace
                  ? '只对「' + activeLabel + '」这个工作区生效；与全局重叠的目录以这里为准。'
                  : '这里的条目对所有工作区生效；工作区自己的条目会覆盖重叠目录。',
              ),
              h(Line, null, '直接粘贴绝对路径，或点「选择文件夹」调用系统目录选择器；选好级别后点「添加」。'),
              h(
                'div',
                { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '8px', alignItems: 'center' } },
                h('input', {
                  className: 'wsgate-input',
                  value: props.pathDraft,
                  spellCheck: false,
                  placeholder: '绝对路径，如 E:\\shared\\libs 或 \\\\server\\share\\dir',
                  onChange: (event) => props.onPathInput(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') props.onAddEntry()
                  },
                  style: {
                    flex: '1 1 300px',
                    minWidth: '200px',
                    boxSizing: 'border-box',
                    fontSize: '12px',
                    padding: '6px 10px',
                    borderRadius: '8px',
                    border: '1px solid ' + C.border2,
                    background: C.card2,
                    color: C.text,
                    lineHeight: '18px',
                  },
                }),
                h(Button, {
                  label: props.picking ? '选择中…' : '选择文件夹',
                  onClick: props.onPickFolder,
                  disabled: props.busy || props.picking || !pickerAvailable,
                  title: pickerAvailable ? '调用系统目录选择器' : '宿主未提供目录选择器',
                }),
                h(Segmented, {
                  scope: 'add-level',
                  options: addLevelOptions,
                  value: props.levelDraft,
                  busy: props.busy,
                  ariaLabel: '新条目的访问级别',
                  onPick: props.onLevelDraft,
                }),
                h(Button, {
                  label: '添加',
                  primary: true,
                  onClick: props.onAddEntry,
                  disabled: props.busy || !String(props.pathDraft || '').trim(),
                  action: 'add-entry',
                }),
              ),
              !pickerAvailable ? h(Line, null, '宿主未提供目录选择器，请直接粘贴绝对路径。') : null,
              pickedLevel
                ? h(Line, null, '当前级别：' + pickedLevel.label + (pickedLevel.hint ? ' —— ' + pickedLevel.hint : ''))
                : null,
              props.pathError
                ? h('div', { style: { fontSize: '12px', color: C.bad, marginTop: '6px', lineHeight: '18px', wordBreak: 'break-all' } }, '✗ ' + props.pathError)
                : null,
            ),

            // 最近审计（折叠）
            h(
              'details',
              { 'data-gate-audit': 'true', style: { marginTop: '16px', borderTop: '1px solid ' + C.border, paddingTop: '10px' } },
              h(
                'summary',
                {
                  className: 'wsgate-summary',
                  style: { cursor: 'pointer', fontSize: '12px', fontWeight: 600, color: C.text, userSelect: 'none' },
                },
                '最近审计',
                auditEntries.length
                  ? '（显示 ' + auditEntries.length + ' 条 / 共 ' + auditTotal + ' 条）'
                  : '（暂无记录）',
              ),
              auditEntries.length
                ? h(
                    'div',
                    { style: { marginTop: '6px', display: 'flex', flexDirection: 'column', gap: '2px' } },
                    auditEntries.map((entry, index) => h(AuditRow, { key: index, entry })),
                  )
                : h(
                    Line,
                    { style: { marginTop: '6px' } },
                    '还没有审计记录。被拒绝的调用、或命中作者设置的调用会记在这里；只记路径与判定，不记文件内容。',
                  ),
            ),

            // 删除日志（折叠）：门禁放行的删除操作，分页 20 条
            h(DeleteLogSection, {
              data: props.deleteLog,
              busy: props.deleteLogBusy,
              onPage: props.onDeleteLogPage,
            }),

            // 底部说明
            h(
              Line,
              { style: { marginTop: '16px', borderTop: '1px solid ' + C.border, paddingTop: '8px' } },
              (model.paths && model.paths.state ? '状态文件：' + model.paths.state + ' · ' : '') +
                (model.paths && model.paths.audit ? '审计：' + model.paths.audit + ' · ' : '') +
                (model.paths && model.paths.deleteLog ? '删除日志：' + model.paths.deleteLog + ' · ' : '') +
                '改动即时落盘；新增 / 删除条目只改授权表，不碰目录内容。',
            ),
          ),
        ),
      )
    }

    // ------------------------------------------------------------------
    // 有状态容器：取数 + 写操作，渲染全部交给 GateView
    // ------------------------------------------------------------------

    function GatePage() {
      const [model, setModel] = useState(null)
      const [busy, setBusy] = useState(false)
      const [picking, setPicking] = useState(false)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [selectionId, setSelectionId] = useState(readStoredScope)
      const [pathDraft, setPathDraft] = useState('')
      const [pathError, setPathError] = useState(null)
      const [levelDraft, setLevelDraft] = useState('read')
      const [wsDraftOpen, setWsDraftOpen] = useState(false)
      const [wsDraft, setWsDraft] = useState('')
      const [wsError, setWsError] = useState(null)
      const [deleteLog, setDeleteLog] = useState(null)
      const [deleteLogBusy, setDeleteLogBusy] = useState(false)

      const load = useCallback(async (silent) => {
        if (!silent) setBusy(true)
        try {
          const next = await call(BASE + '/state?auditLimit=' + AUDIT_LIMIT)
          setModel(next)
          setError(null)
        } catch (err) {
          setError(errText(err))
        } finally {
          if (!silent) setBusy(false)
        }
      }, [])

      useEffect(() => {
        load(false)
      }, [load])

      /** 删除日志分页读取（每页 20 条，最新在前）。 */
      const loadDeleteLog = useCallback(async (page) => {
        const wanted = Number.isFinite(page) && page > 0 ? page : 1
        setDeleteLogBusy(true)
        try {
          const body = await call(BASE + '/deletelog?page=' + wanted + '&pageSize=20')
          setDeleteLog(body)
        } catch (err) {
          setDeleteLog({ ok: false, error: errText(err), total: 0, page: 1, pages: 0, entries: [] })
        } finally {
          setDeleteLogBusy(false)
        }
      }, [])

      useEffect(() => {
        loadDeleteLog(1)
      }, [loadDeleteLog])

      // 窗口重新获得焦点时静默刷新一次（别处改了状态 / 多窗口协作场景）。
      useEffect(() => {
        const onFocus = () => {
          load(true)
        }
        window.addEventListener('focus', onFocus)
        return () => {
          window.removeEventListener('focus', onFocus)
        }
      }, [load])

      useEffect(() => {
        writeStoredScope(selectionId)
      }, [selectionId])

      const selectScope = useCallback((id) => {
        setSelectionId(id)
        setPathError(null)
      }, [])

      /** 写操作统一入口：成功时优先用服务端回带的 report 更新界面。 */
      const run = useCallback(
        async (action, successText) => {
          setBusy(true)
          setError(null)
          setNotice(null)
          try {
            const result = await action()
            if (result && result.report) setModel(result.report)
            else await load(true)
            if (successText) setNotice(typeof successText === 'function' ? successText(result) : successText)
            return result
          } catch (err) {
            setError(errText(err))
            return null
          } finally {
            setBusy(false)
          }
        },
        [load],
      )

      const toggleEnabled = useCallback(
        async (next) => {
          const enabled = model && model.enabled === true
          if (next === enabled) return
          if (next && totalEntryCount(model) === 0) {
            const confirmed = window.confirm(
              '当前没有任何目录授权。启用门禁后，未命中任何设置的路径一律拒绝，所有文件类工具调用都会被拦下，可能当场卡住当前会话。\n\n仍然启用？',
            )
            if (!confirmed) return
          }
          await run(
            () => post(BASE + '/enabled', { enabled: next }),
            next ? '门禁已启用：未配置的路径一律拒绝' : '门禁已停用：工具调用不再被拦截',
          )
        },
        [model, run],
      )

      const pickFolder = useCallback(async () => {
        if (picking) return
        setPicking(true)
        setError(null)
        setNotice(null)
        try {
          const result = await post(BASE + '/pick', {})
          const path = result && result.path ? String(result.path) : ''
          if (!path) throw new Error('目录选择器没有返回路径')
          setPathDraft(path)
          setPathError(null)
          setNotice('已选择：' + path + ' —— 确认级别后点「添加」')
        } catch (err) {
          const message = errText(err)
          if (message.indexOf('取消') >= 0) setNotice('已取消选择')
          else setError('选择文件夹失败：' + message + '（可直接粘贴绝对路径）')
        } finally {
          setPicking(false)
        }
      }, [picking])

      const addEntry = useCallback(async () => {
        if (!model) return
        const value = String(pathDraft || '').trim()
        if (!isAbsolutePath(value)) {
          setPathError(PATH_ERROR)
          return
        }
        setPathError(null)
        const scope = resolveScope(model, selectionId)
        const payload = { scope: scope.kind, path: value, level: levelDraft }
        if (scope.kind === 'workspace') payload.workspace = scope.ws.root
        const label = levelLabelOf(model, levelDraft)
        const result = await run(
          () => post(BASE + '/entry', payload),
          '已添加：' + value + '（' + label + '）',
        )
        if (result) setPathDraft('')
      }, [model, selectionId, pathDraft, levelDraft, run])

      const pickEntryLevel = useCallback(
        async (entry, level) => {
          if (!model || !entry) return
          if (entry.level === level) return
          const scope = resolveScope(model, selectionId)
          const target = String(entry.raw || entry.key || '')
          const payload = { scope: scope.kind, path: target, level }
          if (scope.kind === 'workspace') payload.workspace = scope.ws.root
          await run(
            () => post(BASE + '/entry', payload),
            '已更新：' + target + ' → ' + levelLabelOf(model, level),
          )
        },
        [model, selectionId, run],
      )

      const removeEntry = useCallback(
        async (entry) => {
          if (!model || !entry) return
          const scope = resolveScope(model, selectionId)
          const target = String(entry.raw || entry.key || '')
          const payload = { scope: scope.kind, path: target }
          if (scope.kind === 'workspace') payload.workspace = scope.ws.root
          await run(
            () => post(BASE + '/entry/remove', payload),
            '已删除：' + target + '（回落到上级 / 全局 / 默认拒绝）',
          )
        },
        [model, selectionId, run],
      )

      const registerWorkspace = useCallback(
        async (root) => {
          const result = await post(BASE + '/workspace', {
            action: 'add',
            root,
            label: basenameOf(root),
          })
          if (result && result.report) setModel(result.report)
          else await load(true)
          selectScope(scopeIdFor(root))
          setNotice('已登记工作区：' + root + '（现在可以给它添加目录授权）')
          return result
        },
        [load, selectScope],
      )

      const addWorkspace = useCallback(async () => {
        if (picking) return
        if (model && model.features && model.features.picker === false) {
          setError('宿主未提供目录选择器：请用「手动输入」登记工作区根目录。')
          return
        }
        setPicking(true)
        setError(null)
        setNotice(null)
        try {
          const result = await post(BASE + '/pick', {})
          const path = result && result.path ? String(result.path) : ''
          if (!path) throw new Error('目录选择器没有返回路径')
          await registerWorkspace(path)
        } catch (err) {
          const message = errText(err)
          if (message.indexOf('取消') >= 0) setNotice('已取消添加工作区')
          else setError('添加工作区失败：' + message)
        } finally {
          setPicking(false)
        }
      }, [model, picking, registerWorkspace])

      const addWorkspaceManual = useCallback(async () => {
        const value = String(wsDraft || '').trim()
        if (!isAbsolutePath(value)) {
          setWsError(PATH_ERROR)
          return
        }
        setWsError(null)
        setBusy(true)
        setError(null)
        setNotice(null)
        try {
          await registerWorkspace(value)
          setWsDraftOpen(false)
          setWsDraft('')
        } catch (err) {
          setError('登记工作区失败：' + errText(err))
        } finally {
          setBusy(false)
        }
      }, [wsDraft, registerWorkspace])

      const removeWorkspace = useCallback(async () => {
        if (!model) return
        const scope = resolveScope(model, selectionId)
        if (scope.kind !== 'workspace' || !scope.ws.configured) return
        const label = scope.ws.label || basenameOf(scope.ws.root)
        const confirmed = window.confirm(
          '移除工作区「' + label + '」的单独设置？该工作区下的所有条目会删除，之后完全继承全局设置。',
        )
        if (!confirmed) return
        await run(
          () => post(BASE + '/workspace', { action: 'remove', root: scope.ws.root }),
          '已移除工作区设置：' + label,
        )
      }, [model, selectionId, run])

      return h(Boundary, null, h(GateView, {
        model,
        busy,
        picking,
        error,
        notice,
        selectionId,
        pathDraft,
        pathError,
        levelDraft,
        wsDraftOpen,
        wsDraft,
        wsError,
        onRefresh: () => load(false),
        onDismissError: () => setError(null),
        onDismissNotice: () => setNotice(null),
        onToggleEnabled: toggleEnabled,
        onSelectScope: selectScope,
        onPickFolder: pickFolder,
        onPathInput: (value) => {
          setPathDraft(value)
          if (pathError) setPathError(null)
        },
        onLevelDraft: (id) => setLevelDraft(id),
        onAddEntry: addEntry,
        onPickLevel: pickEntryLevel,
        onRemoveEntry: removeEntry,
        onAddWorkspace: addWorkspace,
        onToggleWsDraft: () => {
          setWsDraftOpen((open) => !open)
          setWsError(null)
        },
        onWsDraftInput: (value) => {
          setWsDraft(value)
          if (wsError) setWsError(null)
        },
        onAddWorkspaceManual: addWorkspaceManual,
        onRemoveWorkspace: removeWorkspace,
        deleteLog,
        deleteLogBusy,
        onDeleteLogPage: loadDeleteLog,
      }))
    }

    /** 侧栏图标行：Boundary 兜底，图标本身是纯 SVG。 */
    function GatePanelIcon() {
      return h(Boundary, null, h(GateIcon))
    }

    /** 主区整页：Boundary 兜底，避免页面抛错把 slot 变空白。 */
    function GateShell() {
      return h(Boundary, null, h(GatePage))
    }

    // ------------------------------------------------------------------
    // 槽位注册
    // ------------------------------------------------------------------

    function apply(ctx) {
      try {
        const disposeRow = ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER, label: '门禁' },
            GatePanelIcon,
          ),
        )
        const disposePage = ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, GateShell),
        )
        ctx.effect(() => () => {
          try {
            disposePage()
          } catch (err) {
            console.error('[dsh-workspace-handler] client: 主区槽位卸载失败', err)
          }
          try {
            disposeRow()
          } catch (err) {
            console.error('[dsh-workspace-handler] client: 侧栏槽位卸载失败', err)
          }
        })
        console.log(
          '[dsh-workspace-handler] client: 「门禁」侧栏行 + 主区整页已挂到 slots（id ' +
            PANEL_ID +
            '，order ' +
            PANEL_ORDER +
            '）',
        )
      } catch (err) {
        console.error('[dsh-workspace-handler] client: 槽位注册失败', err)
      }
    }

    return {
      inject: ['slots'],
      apply,
      __selftest: {
        GatePage,
        GateView,
        GatePanelIcon,
        GateShell,
        GateIcon,
        Boundary,
        Segmented,
        EntryRow,
        ScopeRow,
        isAbsolutePath,
        buildWorkspaceList,
        resolveScope,
        normalizeLevels,
        PANEL_ID,
        PANEL_ORDER,
        BASE,
      },
    }
  },
})
