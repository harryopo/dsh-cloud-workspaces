/**
 * dsh-remote-ide — client half: SSH 主机设置卡片（设置页 → 「SSH 连接」）。
 *
 * 官方 client 插件形态（window.__ModuleLoader__.load({id, factory(require)})，
 * factory 自包含，require 只解析 web 模块映射：react 等；**不使用 JSX**——
 * web 端 ModuleLoader 直接执行 bundle，JSX 需自行转 createElement）。
 * - 注册 settings.section slot（id 'ssh-hosts'）——DSH 设置页的自定义区块；
 * - 主机 CRUD / 测试连接 / 远端目录浏览 / 占位工作区创建全部经 Typert
 *   remote（ctx.remote.ssh-remote.<method>，host 半 SshRemoteService 实现）；
 * - 样式只用 --dsw-alias-* design token，不引入额外 UI 库。
 *
 * 与 src/typert.ts 的端点参数名（wire）必须一一对应：
 *   listHosts() / saveHost(id, patch) / deleteHost(id) /
 *   testConnection(hostId, cfg) / listRemoteDir(hostId, path) /
 *   mkdirRemote(hostId, path) / removeRemote(hostId, path) /
 *   createPlaceholder(hostId, remotePath) / listPlaceholders()
 */
window.__ModuleLoader__.load({
  id: 'dsh-cloud-workspaces', // must equal the package name (loader contract)
  factory(require) {
    const React = require('react')
    const { useState, useEffect, useCallback, useRef } = React
    const h = React.createElement

    // ------------------------------------------------------------ typert

    const REMOTE_PACKAGE = 'dsh-remote-ide' // typert descriptor prefix — protocol constant, keep in sync with src/typert.ts
    const REMOTE_NAMESPACE = 'ssh-remote'

    function passthroughSchema(typeSymbol) {
      return {
        mode: 'strict',
        typeSymbol,
        create: () => ({ parse: (value) => value }),
        schema: { parse: (value) => value },
      }
    }
    function desc(method, params, resultType) {
      return {
        id: REMOTE_PACKAGE + '#' + REMOTE_NAMESPACE + '/' + method,
        service: REMOTE_NAMESPACE,
        namespace: REMOTE_NAMESPACE,
        method,
        invocation: { kind: 'direct' },
        parameters: params.map((name) => ({
          name, wire: name, source: 'json',
          codec: passthroughSchema(REMOTE_PACKAGE + '#' + name),
        })),
        result: passthroughSchema(REMOTE_PACKAGE + '#' + resultType),
      }
    }
    const CLIENT_TYPERT_REMOTE = {
      package: REMOTE_PACKAGE,
      descriptors: [
        desc('listHosts', [], 'ListHostsResult'),
        desc('saveHost', ['id', 'patch'], 'SaveHostResult'),
        desc('deleteHost', ['id'], 'DeleteHostResult'),
        desc('testConnection', ['hostId', 'cfg'], 'TestConnectionResult'),
        desc('listRemoteDir', ['hostId', 'path'], 'ListRemoteDirResult'),
        desc('mkdirRemote', ['hostId', 'path'], 'MkdirRemoteResult'),
        desc('removeRemote', ['hostId', 'path'], 'RemoveRemoteResult'),
        desc('createPlaceholder', ['hostId', 'remotePath'], 'CreatePlaceholderResult'),
        desc('listPlaceholders', [], 'ListPlaceholdersResult'),
      ],
    }

    function unwrap(res, fallback) {
      if (res && typeof res === 'object' && res.ok === true) return res.value
      return fallback
    }
    function resError(res, fallback) {
      const e = res && typeof res === 'object' ? res.error : null
      return (e && typeof e === 'object' && typeof e.message === 'string' && e.message) || fallback
    }
    /**
     * 错误转字符串：只取 message（叠一层 stack 首行）。绝不把 error 对象丢进
     * console —— 它可能挂着主机配置/连接上下文，整对象 dump 等于泄进浏览器。
     */
    function errText(value) {
      if (value === null || value === undefined) return 'unknown error'
      if (typeof value === 'string') return value
      if (typeof value.message === 'string' && value.message) {
        const stack = typeof value.stack === 'string' ? value.stack : ''
        const first = stack.split('\n')[0]
        return first && first.indexOf(value.message) !== -1 ? first : value.message
      }
      try { return String(value) } catch { return 'unprintable error' }
    }
    /** typert 调用超时保护：宿主侧挂起时给出可见错误，而不是无限转圈（卡退观感）。 */
    function withTimeout(promise, ms, label) {
      const guarded = Promise.resolve(promise)
      guarded.catch(() => {}) // 落败方的 rejection 不作为 unhandled 抛出
      let timer
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' 超时（请检查服务器是否可达）')), ms)
      })
      return Promise.race([guarded, timeout]).finally(() => clearTimeout(timer))
    }

    /**
     * 由显示名/主机派生唯一 id：同名主机此前会撞上同一 id 互相覆盖
     * （用户数据静默丢失）。已存在时追加数字后缀。
     */
    function slugId(base) {
      const slug = String(base || 'host').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'host'
      const existing = store.getSnapshot().hosts
      if (!existing[slug]) return slug
      let n = 2
      while (existing[slug + '-' + n]) n += 1
      return slug + '-' + n
    }

    // --------------------------------------------------------------- store

    function createStore() {
      let snap = {
        status: 'loading', // loading | ready | error
        hosts: {}, // id → redacted host
        secrets: {}, // id → password set flag
        error: null,
        placeholders: [],
      }
      const subs = new Set()
      return {
        getSnapshot: () => snap,
        subscribe(fn) { subs.add(fn); return () => { subs.delete(fn) } },
        set(patch) { snap = { ...snap, ...patch }; for (const fn of subs) fn() },
      }
    }
    const store = createStore()

    // ---------------------------------------------------------------- css

    // 语义层：全部指向宿主 --dsw-* token。不写死 Apple 浅色 fallback——token
    // 缺失时宁可继承宿主，也让明色主题成对翻转（bg 变白时 fg 自动变深）。
    // 挂在两个根上：设置区块与 fixed 定位的工作区选择器（后者不是前者的后代）。
    const CSS = `
      .dri-section, .dri-pickerOverlay {
        --dri-surface:   var(--dsw-alias-bg-layer-1);
        --dri-surface-2: var(--dsw-alias-bg-layer-2);
        --dri-border:    var(--dsw-alias-border-l1);
        --dri-border-2:  var(--dsw-alias-border-l2);
        --dri-fg:        var(--dsw-alias-label-primary);
        --dri-fg-2:      var(--dsw-alias-label-secondary);
        --dri-fg-3:      var(--dsw-alias-label-tertiary);
        --dri-hover:     var(--dsw-alias-interactive-bg-hover);
        --dri-accent:    var(--dsw-alias-brand-primary);
        --dri-danger:    var(--dsw-alias-state-error-primary);
        --dri-ok:        var(--dsw-alias-state-success-primary);
        --dri-mono:      ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
        color: var(--dri-fg);
      }
      .dri-section h2 { font-size: 18px; margin: 0 0 6px; font-weight: 600; letter-spacing: -0.01em; }
      .dri-intro { margin: 0 0 16px; font-size: 12px; color: var(--dri-fg-2); line-height: 1.6; }
      .dri-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }
      .dri-error { color: var(--dri-danger); font-size: 12px; margin: 0 0 12px; }
      .dri-empty { border: 1px dashed var(--dri-border-2); border-radius: 12px; padding: 32px 20px;
        text-align: center; color: var(--dri-fg-3); font-size: 12px; line-height: 1.7; }

      .dri-cards { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
      .dri-card { border: 1px solid var(--dri-border); border-radius: 12px; padding: 12px 14px;
        background: var(--dri-surface); transition: border-color 0.15s ease; }
      .dri-card:hover { border-color: var(--dri-border-2); }
      .dri-cardHead { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
      .dri-cardTitle { font-size: 14px; font-weight: 600; }
      /* 主机地址用比例字体（与宿主一致）；等宽只留给真实路径/代码。 */
      .dri-cardSub { font-size: 12px; color: var(--dri-fg-3); margin-top: 2px; }

      .dri-pill { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; padding: 2px 9px;
        border-radius: 999px; border: 1px solid var(--dri-border); background: var(--dri-surface-2);
        color: var(--dri-fg-2); font-weight: 500; white-space: nowrap; }
      .dri-pill::before { content: ''; width: 5px; height: 5px; border-radius: 50%; background: currentColor; }
      .dri-pill-ok { border-color: transparent; color: var(--dri-ok); }

      .dri-actions { display: flex; gap: 6px; align-items: center; }

      /* 按钮走宿主 ghost 风：深底浅字 + 1px 边，主按钮靠字重与更亮的边分层。
         不用 button-primary-fill（浅色实心）——明色主题下会翻成白底白字。 */
      .dri-btn { font-size: 12px; font-weight: 500; padding: 5px 12px; border-radius: 8px;
        border: 1px solid var(--dri-border-2); background: var(--dri-surface-2);
        color: var(--dri-fg); cursor: pointer;
        transition: background 0.15s ease, border-color 0.15s ease; }
      .dri-btn:hover { background: var(--dri-hover); }
      .dri-btn:focus-visible { outline: 2px solid var(--dri-accent); outline-offset: 2px; }
      .dri-btn:disabled { opacity: 0.45; cursor: default; }
      .dri-btn-primary { font-weight: 600; border-color: var(--dsw-alias-border-l3, var(--dri-border-2)); }
      .dri-btn-danger { color: var(--dri-danger); border-color: transparent; background: transparent; }
      .dri-btn-danger:hover { background: color-mix(in srgb, var(--dri-danger) 12%, transparent); }

      /* tab 语义：选中用 ghost-active + inset ring（对齐宿主 nav），不占用主按钮。 */
      .dri-tab { font-size: 13px; font-weight: 500; padding: 6px 14px; border-radius: 8px; cursor: pointer;
        border: 1px solid transparent; background: transparent; color: var(--dri-fg-2);
        transition: background 0.15s ease, color 0.15s ease; }
      .dri-tab:hover { background: var(--dri-hover); color: var(--dri-fg); }
      .dri-tab-active { background: var(--dsw-alias-button-ghost-active-fill, var(--dri-surface-2));
        color: var(--dri-fg); box-shadow: inset 0 0 0 1px var(--dri-border-2); }
      .dri-tab-active:hover { background: var(--dsw-alias-button-ghost-active-hover, var(--dri-hover)); }

      .dri-testResult { margin-top: 10px; font-size: 12px; padding: 8px 10px; border-radius: 8px;
        display: flex; justify-content: space-between; align-items: center; gap: 8px; }
      .dri-testOk { background: color-mix(in srgb, var(--dri-ok) 12%, transparent); color: var(--dri-ok); }
      .dri-testFail { background: color-mix(in srgb, var(--dri-danger) 12%, transparent); color: var(--dri-danger); }
      .dri-close { border: none; background: transparent; cursor: pointer; color: inherit; font-size: 15px;
        padding: 2px 6px; border-radius: 6px; opacity: 0.7; line-height: 1; }
      .dri-close:hover { opacity: 1; background: var(--dri-hover); }

      .dri-form { display: flex; flex-direction: column; gap: 12px; margin-top: 14px;
        border: 1px solid var(--dri-border); border-radius: 12px; padding: 16px; background: var(--dri-surface); }
      .dri-field { display: flex; flex-direction: column; gap: 5px; }
      .dri-field label { font-size: 12px; color: var(--dri-fg-2); font-weight: 500; }
      .dri-field input, .dri-field select { font-size: 13px; padding: 7px 10px; border-radius: 8px;
        border: 1px solid var(--dri-border-2); background: var(--dsw-alias-bg-base);
        color: var(--dri-fg); transition: border-color 0.15s ease, box-shadow 0.15s ease; outline: none; }
      .dri-field input:focus, .dri-field select:focus { border-color: var(--dri-accent);
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--dri-accent) 18%, transparent); }
      .dri-pwWrap { position: relative; display: flex; align-items: center; }
      .dri-pwWrap input { width: 100%; padding-right: 34px; }
      .dri-eye { position: absolute; right: 6px; display: inline-flex; align-items: center; justify-content: center;
        width: 24px; height: 24px; border: none; background: transparent; cursor: pointer; border-radius: 6px;
        color: var(--dri-fg-3); padding: 0; transition: color 0.15s ease, background 0.15s ease; }
      .dri-eye:hover { color: var(--dri-fg); background: var(--dri-hover); }
      .dri-field .dri-hint { font-size: 11px; color: var(--dri-fg-3); }
      .dri-formActions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 2px; }
      .dri-grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }

      /* 测试连接：验证先于持久化。测通才允许保存（产品级不变式）。
         底色用 surface（与卡片同层）而非 surface-2：state-error-primary 在深色下
         对 surface-2 只有 4.24:1，达不到 AA；surface 上实测 5.32:1。 */
      .dri-verify { display: flex; flex-direction: column; gap: 8px; margin-top: 14px;
        padding: 12px 14px; border-radius: 10px; border: 1px solid var(--dri-border);
        background: var(--dri-surface); }
      .dri-verifyRow { display: flex; align-items: center; gap: 10px; }
      .dri-verifyText { font-size: 12px; color: var(--dri-fg-2); line-height: 1.6; flex: 1; min-width: 0; }
      .dri-verifyOk { color: var(--dri-ok); font-weight: 600; }
      .dri-verifyFail { color: var(--dri-danger); font-weight: 600; }
      /* 测通后的凭据摘要：等宽 + 可换行。用 fg-2 而非 fg-3——11px 文字在浅色
         主题下 tertiary 只有 3.33:1，达不到 AA 的 4.5。 */
      .dri-verifyDetail { font-family: var(--dri-mono); font-size: 11px; color: var(--dri-fg-2);
        word-break: break-all; line-height: 1.6; }

      .dri-dirBrowser { margin-top: 14px; border: 1px solid var(--dri-border); border-radius: 12px;
        padding: 16px; background: var(--dri-surface); }
      .dri-dirPath { font-family: var(--dri-mono); font-size: 12px; color: var(--dri-fg-2);
        margin: 8px 0; word-break: break-all; }
      .dri-dirList { max-height: 240px; overflow: auto; border: 1px solid var(--dri-border);
        border-radius: 8px; padding: 3px; }
      .dri-dirRow { display: flex; justify-content: space-between; align-items: center; gap: 8px;
        padding: 6px 9px; font-size: 13px; border-radius: 6px; cursor: pointer;
        transition: background 0.12s ease; }
      .dri-dirRow:hover { background: var(--dri-hover); }
      /* 远端目录名不可信：只作文本截断显示，绝不拼进任何属性。 */
      .dri-dirName { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
      .dri-dirRow .dri-dirSize { color: var(--dri-fg-3); font-size: 12px; flex-shrink: 0; }
      .dri-dirIcon { display: inline-flex; align-items: center; justify-content: center; width: 16px;
        margin-right: 5px; color: var(--dri-fg-3); font-size: 12px; flex-shrink: 0; }
      .dri-dirDel { border: none; background: transparent; color: var(--dri-fg-3); cursor: pointer;
        font-size: 14px; padding: 0 4px; border-radius: 6px; opacity: 0; flex-shrink: 0;
        transition: opacity 0.12s ease, color 0.12s ease, background 0.12s ease; }
      .dri-dirRow:hover .dri-dirDel { opacity: 1; }
      .dri-dirDel:hover { color: var(--dri-danger);
        background: color-mix(in srgb, var(--dri-danger) 10%, transparent); }
      .dri-newDir { font-size: 13px; padding: 6px 10px; border-radius: 8px; flex: 1; min-width: 0;
        border: 1px solid var(--dri-border-2); background: var(--dsw-alias-bg-base);
        color: var(--dri-fg); outline: none; transition: border-color 0.15s ease, box-shadow 0.15s ease; }
      .dri-newDir:focus { border-color: var(--dri-accent);
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--dri-accent) 18%, transparent); }
      .dri-dirActions { margin-top: 10px; display: flex; align-items: center; gap: 8px; }
      .dri-created { margin-top: 10px; font-size: 12px; padding: 9px 11px; border-radius: 8px;
        background: color-mix(in srgb, var(--dri-ok) 12%, transparent); color: var(--dri-ok);
        word-break: break-all; line-height: 1.7; }
      .dri-wsRow { font-size: 12px; padding: 6px 0; border-bottom: 1px solid var(--dri-border); }
      .dri-wsRow code { font-family: var(--dri-mono); }
      .dri-code { font-family: var(--dri-mono); }
      .dri-hint { font-size: 12px; color: var(--dri-fg-3); }
      /* 子分区标题：与主标题拉开权重差（主 18/600，子 13/600 + 次级色）。
         元素是 h2，需与上面的 .dri-section h2 同等特指度才不被覆盖。 */
      .dri-section h2.dri-subtitle, .dri-picker h2.dri-subtitle { font-size: 13px; font-weight: 600;
        color: var(--dri-fg-2); margin: 24px 0 4px; letter-spacing: 0.01em; }

      .dri-pickerOverlay { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center;
        justify-content: center; background: var(--dsw-alias-bg-mask-1, rgba(0,0,0,0.4)); }
      .dri-picker { width: min(920px, calc(100vw - 48px)); height: min(72vh, 600px); display: flex;
        flex-direction: column; border-radius: 16px; overflow: hidden; color: var(--dri-fg);
        background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dri-border-2);
        box-shadow: 0 24px 60px rgba(0,0,0,0.28); }
      .dri-pickerHead { display: flex; align-items: center; justify-content: space-between; gap: 12px;
        padding: 14px 18px; border-bottom: 1px solid var(--dri-border); }
      .dri-pickerTitle { font-size: 14px; font-weight: 600; }
      .dri-pickerMeta { margin-left: 10px; font-family: var(--dri-mono); font-size: 12px; color: var(--dri-fg-3); }
      .dri-pickerMain { display: flex; flex: 1; min-height: 0; }
      .dri-pickerFoot { padding: 10px 18px; border-top: 1px solid var(--dri-border); }
      .dri-rail { width: 248px; flex: none; overflow: auto; padding: 10px; border-right: 1px solid var(--dri-border); }
      .dri-railSection { margin-bottom: 14px; }
      .dri-railTitle { padding: 4px 8px; font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: var(--dri-fg-3); }
      .dri-railItem { display: flex; flex-direction: column; gap: 2px; width: 100%; padding: 7px 8px;
        border: none; border-radius: 8px; background: transparent; text-align: left; color: var(--dri-fg);
        cursor: pointer; font: inherit; transition: background .12s; }
      .dri-railItem:hover { background: var(--dri-hover); }
      .dri-railItemActive { background: var(--dsw-alias-interactive-bg-hover, var(--dri-hover)); }
      .dri-railName { font-size: 13px; }
      .dri-railMeta { font-family: var(--dri-mono); font-size: 11px; color: var(--dri-fg-3);
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .dri-railSearch { width: 100%; margin: 2px 0 6px; padding: 6px 8px; border-radius: 8px;
        border: 1px solid var(--dri-border); background: var(--dsw-alias-bg-base); color: var(--dri-fg);
        font-size: 12px; }
      .dri-pane { flex: 1; min-width: 0; display: flex; flex-direction: column; padding: 10px 14px 12px; }
      .dri-paneBody { flex: 1; min-height: 0; display: flex; flex-direction: column; }
      .dri-paneBar { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
      .dri-crumbs { flex: 1; min-width: 0; display: flex; align-items: center; gap: 2px;
        font-family: var(--dri-mono); font-size: 12px; color: var(--dri-fg-2); overflow: hidden; white-space: nowrap; }
      .dri-crumb { padding: 2px 5px; border: none; border-radius: 6px; background: none;
        color: inherit; font: inherit; cursor: pointer; }
      .dri-crumb:hover { background: var(--dri-hover); color: var(--dri-fg); }
      .dri-crumbSep { color: var(--dri-fg-3); padding: 0 1px; }
      .dri-pathInput { flex: 1; min-width: 0; padding: 6px 8px; border-radius: 8px;
        border: 1px solid var(--dri-border); background: var(--dsw-alias-bg-base); color: var(--dri-fg);
        font-family: var(--dri-mono); font-size: 12px; }
      .dri-paneList { flex: 1; min-height: 0; overflow: auto; border: 1px solid var(--dri-border); border-radius: 10px; }
      .dri-paneFoot { display: flex; align-items: center; gap: 8px; margin-top: 10px; }
      .dri-empty { padding: 26px 16px; text-align: center; color: var(--dri-fg-3); font-size: 13px; }
      .dri-emptySub { margin-top: 4px; font-size: 12px; }
      .dri-errorRow { margin-bottom: 8px; padding: 8px 10px; border: 1px solid var(--dsw-alias-state-error-primary, #c0392b);
        border-radius: 8px; color: var(--dsw-alias-state-error-primary, #c0392b); font-size: 12px; }
      @media (prefers-reduced-motion: reduce) { .dri-railItem { transition: none; } }

      /* 危险操作确认框（替换原生 window.confirm）。路径为远端不可信输入，
         仅作文本节点渲染 + break-all 防超长撑破布局。 */
      .dri-pickerFallback { width: min(420px, calc(100vw - 48px)); padding: 14px 18px;
        border-radius: 16px; color: var(--dri-fg); background: var(--dsw-alias-bg-layer-1);
        border: 1px solid var(--dri-border-2); box-shadow: 0 24px 60px rgba(0,0,0,0.28); }
      .dri-confirm { width: min(420px, calc(100vw - 48px)); }
      .dri-confirmTitle { font-size: 15px; font-weight: 600; margin: 0 0 8px; }
      .dri-confirmBody { font-size: 13px; color: var(--dri-fg-2); line-height: 1.7; margin: 0 0 4px; }
      .dri-confirmPath { font-family: var(--dri-mono); font-size: 12px; color: var(--dri-fg);
        background: var(--dri-surface-2); border: 1px solid var(--dri-border); border-radius: 8px;
        padding: 8px 10px; margin: 8px 0 12px; word-break: break-all; }
    `

    // ---------------------------------------------------------- component

    /**
     * 危险操作确认框（替换原生 window.confirm）。
     *
     * 安全：`detail` 来自远端（不可信输入），只能作为 children 文本节点交给
     * React 转义——本文件禁止 innerHTML / 模板拼 HTML（见文件头纪律）。
     * 删除不可逆，故打开时把焦点放到确认键，Escape 关闭时焦点不外泄。
     */
    function ConfirmDialog({ title, body, detail, confirmLabel, danger, onConfirm, onCancel }) {
      const confirmRef = useRef(null)
      const cancelRef = useRef(null)

      useEffect(() => {
        if (confirmRef.current) confirmRef.current.focus()
        else if (cancelRef.current) cancelRef.current.focus()
      }, [])

      useEffect(() => {
        const onKey = (e) => {
          if (e.key === 'Escape') { e.stopPropagation(); onCancel() }
          // 焦点困在框内：模态未确认前不应能 Tab 到背景
          if (e.key === 'Tab') {
            const nodes = [confirmRef.current, cancelRef.current].filter(Boolean)
            if (nodes.length === 0) return
            const idx = nodes.indexOf(document.activeElement)
            const next = nodes[(idx + (e.shiftKey ? -1 : 1) + nodes.length) % nodes.length]
            if (next) { e.preventDefault(); next.focus() }
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [onCancel])

      return h('div', { className: 'dri-pickerOverlay', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': title },
        h('div', { className: 'dri-picker dri-confirm' },
          h('h2', { className: 'dri-confirmTitle' }, title),
          h('p', { className: 'dri-confirmBody' }, body),
          detail ? h('div', { className: 'dri-confirmPath' }, detail) : null,
          h('div', { className: 'dri-formActions' },
            h('button', { type: 'button', ref: cancelRef, className: 'dri-btn', onClick: onCancel }, '取消'),
            h('button', {
              type: 'button', ref: confirmRef,
              className: 'dri-btn' + (danger ? ' dri-btn-danger' : ' dri-btn-primary'),
              onClick: onConfirm,
            }, confirmLabel))))
    }

    /** 主机行：名称/地址/认证 + 测试/编辑/删除。 */
    function HostRow({ host, hasSecret, onTest, onEdit, onDelete }) {
      const [testing, setTesting] = useState(false)
      const [result, setResult] = useState(null) // { ok, message } | null
      const run = useCallback(async () => {
        setTesting(true); setResult(null)
        try {
          const res = await onTest()
          const value = unwrap(res, null)
          setResult(value && value.ok
            ? { ok: true, message: '连接成功（' + value.latencyMs + 'ms）' }
            : { ok: false, message: (value && value.error) || resError(res, '连接失败') })
        } catch (error) {
          setResult({ ok: false, message: errText(error) })
        }
        setTesting(false)
      }, [onTest])
      const authLabel = host.authType === 'password' ? (hasSecret ? '密码已保存' : '密码') : '密钥'
      const children = [
        h('div', { className: 'dri-cardHead' },
          h('div', null,
            h('div', { className: 'dri-cardTitle' }, host.name || host.id),
            h('div', { className: 'dri-cardSub' }, host.user + '@' + host.host + ':' + host.port)),
          h('div', { className: 'dri-actions' },
            h('span', { className: 'dri-pill' }, authLabel),
            h('button', { className: 'dri-btn', disabled: testing, onClick: run }, testing ? '测试中…' : '测试'),
            h('button', { className: 'dri-btn', onClick: onEdit }, '编辑'),
            h('button', { className: 'dri-btn dri-btn-danger', onClick: onDelete }, '删除'))),
      ]
      if (result) {
        children.push(h('div', { className: 'dri-testResult ' + (result.ok ? 'dri-testOk' : 'dri-testFail') },
          h('span', null, result.message),
          h('button', { className: 'dri-close', onClick: () => setResult(null), 'aria-label': '关闭' }, '×')))
      }
      return h('li', { className: 'dri-card' }, ...children)
    }

    /** 主机表单（添加/编辑）。 */
    /**
     * 主机表单：填凭据 → 测试连接 → 保存。
     *
     * 产品级不变式：**未测通的凭据不允许保存**。SSH 配置最大的成本是「存了才发现
     * 连不上」，而排查要 SSH 知识——测试按钮把那份知识内建进 UI。
     *
     * 关键细节：
     *  - 测试针对「当前表单快照」（含口令），不是某个已存主机；任一字段改动即作废
     *    已有测试结果（凭据变了，旧结论不再成立）。
     *  - 编辑态口令留空 = 沿用已存口令（后端按 hostId 从 0600 store 取），无需重填。
     *  - 后端 testConnection 对未保存的凭据只做建连探测，不落盘。
     */
    function HostForm({ initial, hostId, onCancel, onSave, onTest }) {
      const [form, setForm] = useState(initial || {
        name: '', host: '', port: '22', user: '', authType: 'key', privateKeyPath: '', password: '',
      })
      const [error, setError] = useState(null)
      const [showPw, setShowPw] = useState(false)
      // { state: 'idle'|'testing'|'ok'|'fail', latencyMs?, error? }
      const [verify, setVerify] = useState({ state: 'idle' })
      const set = (key) => (e) => {
        const value = e.target.value
        setForm({ ...form, [key]: value })
        // 凭据变了，之前的测试结论不再成立——回到未测试。
        setVerify({ state: 'idle' })
      }
      const authType = (e) => { setForm({ ...form, authType: e.target.value }); setVerify({ state: 'idle' }) }

      // 与 submit 共用的校验：测试和保存都必须过同一道门。
      const validate = () => {
        if (!form.host.trim()) return '主机名/IP 必填'
        if (!form.user.trim()) return '登录用户必填'
        const port = Number.parseInt(form.port, 10)
        if (!Number.isInteger(port) || port < 1 || port > 65535) return '端口须为 1–65535'
        if (form.authType === 'key' && !form.privateKeyPath.trim()) {
          return '请填写私钥路径，或改用密码认证'
        }
        return null
      }
      const payload = () => ({
        name: form.name.trim() || undefined,
        host: form.host.trim(),
        port: Number.parseInt(form.port, 10),
        user: form.user.trim(),
        authType: form.authType,
        privateKeyPath: form.authType === 'key' ? form.privateKeyPath.trim() : undefined,
        password: form.authType === 'password' ? form.password : undefined,
      })

      const runTest = async () => {
        const invalid = validate()
        if (invalid) { setError(invalid); setVerify({ state: 'idle' }); return }
        setError(null)
        setVerify({ state: 'testing' })
        try {
          const res = await onTest(hostId || '', payload())
          const value = unwrap(res, null)
          setVerify(value && value.ok
            ? { state: 'ok', latencyMs: value.latencyMs }
            : { state: 'fail', error: (value && value.error) || resError(res, '连接失败') })
        } catch (err) {
          setVerify({ state: 'fail', error: errText(err) })
        }
      }

      const submit = () => {
        const invalid = validate()
        if (invalid) { setError(invalid); return }
        if (verify.state !== 'ok') { setError('请先测试连接，通过后再保存'); return }
        setError(null)
        onSave(payload())
      }

      // 小眼睛：显示/隐藏密码（纯 SVG，无 emoji）。
      const eyeIcon = h('svg', {
        width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      }, showPw
        ? h('g', null,
            h('path', { d: 'M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94' }),
            h('path', { d: 'M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19' }),
            h('line', { x1: 1, y1: 1, x2: 23, y2: 23 }))
        : h('g', null,
            h('path', { d: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8Z' }),
            h('circle', { cx: 12, cy: 12, r: 3 })))
      const passwordInput = h('div', { className: 'dri-pwWrap' },
        h('input', {
          type: showPw ? 'text' : 'password',
          value: form.password, onChange: set('password'), placeholder: '••••••••',
          autoComplete: 'new-password',
        }),
        h('button', {
          type: 'button', className: 'dri-eye', onClick: () => setShowPw(!showPw),
          'aria-label': showPw ? '隐藏密码' : '显示密码', title: showPw ? '隐藏密码' : '显示密码',
        }, eyeIcon))
      const field = (label, child) => h('div', { className: 'dri-field' }, h('label', null, label), child)

      // 验证区：状态即文案，不做装饰。
      const verifying = verify.state === 'testing'
      const verified = verify.state === 'ok'
      // 底层报错是给排查者看的英文；这里补一句用户能照做的话。
      const hintFor = (raw) => {
        const text = String(raw || '')
        if (/timed out|timeout|ETIMEDOUT|handshake/i.test(text)) {
          return text + '（请确认主机已开机、IP/端口正确、防火墙放行）'
        }
        if (/all configured authentication methods failed/i.test(text)) {
          return text + '（请检查用户名与凭据）'
        }
        if (/ENOTFOUND|getaddrinfo/i.test(text)) {
          return text + '（请检查主机名拼写或 DNS）'
        }
        if (/ECONNREFUSED/i.test(text)) {
          return text + '（端口上没有 sshd，请确认端口与服务）'
        }
        return text
      }
      const verifyText = () => {
        if (verify.state === 'testing') return '正在连接…'
        if (verify.state === 'ok') return '连接成功' + (verify.latencyMs !== undefined ? '（' + verify.latencyMs + 'ms）' : '')
        if (verify.state === 'fail') return hintFor(verify.error) || '连接失败'
        return '测试连接通过后才能保存'
      }
      const verifyBlock = h('div', { className: 'dri-verify' },
        h('div', { className: 'dri-verifyRow' },
          h('div', { className: 'dri-verifyText' },
            h('span', {
              className: verified ? 'dri-verifyOk' : (verify.state === 'fail' ? 'dri-verifyFail' : null),
              role: verifying ? 'status' : 'status',
              'aria-live': 'polite',
            }, verifyText()),
            verified ? h('div', { className: 'dri-verifyDetail' },
              form.user.trim() + '@' + form.host.trim() + ':' + (form.port.trim() || '22')
              + ' · ' + (form.authType === 'password' ? '密码认证' : '密钥认证')) : null),
          h('button', {
            type: 'button', className: 'dri-btn', onClick: () => { void runTest() },
            disabled: verifying,
          }, verifying ? '测试中…' : (verified ? '重新测试' : '测试连接'))))

      return h('div', { className: 'dri-form', role: 'form' },
        error ? h('p', { className: 'dri-error', role: 'alert' }, error) : null,
        h('div', { className: 'dri-grid2' },
          field('显示名', h('input', { value: form.name, onChange: set('name'), placeholder: '例如 web-1 生产机' })),
          field('主机名 / IP *', h('input', { value: form.host, onChange: set('host'), placeholder: '1.2.3.4 或 host.example.com' })),
          field('端口', h('input', { value: form.port, onChange: set('port'), placeholder: '22' })),
          field('登录用户 *', h('input', { value: form.user, onChange: set('user'), placeholder: 'root' }))),
        field('认证方式', h('select', { value: form.authType, onChange: authType },
          h('option', { value: 'key' }, '密钥认证（私钥路径；留空走 ssh-agent）'),
          h('option', { value: 'password' }, '密码认证（账号密码登录）'))),
        form.authType === 'key'
          ? field('私钥路径', h('input', { value: form.privateKeyPath, onChange: set('privateKeyPath'), placeholder: 'C:\\Users\\you\\.ssh\\id_ed25519 或 ~/.ssh/id_ed25519' }))
          : field('密码' + (initial ? '（留空保持已保存）' : ''), passwordInput),
        verifyBlock,
        h('div', { className: 'dri-formActions' },
          h('button', { type: 'button', className: 'dri-btn', onClick: onCancel }, '取消'),
          h('button', {
            type: 'button', className: 'dri-btn dri-btn-primary', onClick: submit,
            disabled: verifying || verified !== true,
            title: verified ? undefined : '先测试连接，通过后可保存',
          }, '保存并添加')))
    }

    /** 设置页区块：主机列表 + 添加/编辑 + 远端目录 → 工作区。 */
    function SshHostsSection(props) {
      const { useSshHosts, load, saveHost, deleteHost, testConnection, listRemoteDir, mkdirRemote, removeRemote, createPlaceholder, reloadPlaceholders } = props
      const state = useSshHosts((snap) => snap)
      const [editing, setEditing] = useState(null)
      const [pendingDelete, setPendingDelete] = useState(null)

      useEffect(() => { void load() }, [load])

      if (state.status === 'error') {
        return h('div', { className: 'dri-section' },
          h('p', { className: 'dri-error', role: 'alert' }, state.error),
          h('button', { className: 'dri-btn', onClick: load }, '重试'))
      }
      const hosts = Object.values(state.hosts)

      return h('div', { className: 'dri-section' },
        h('h2', null, 'SSH 连接'),
        h('p', { className: 'dri-intro' },
          '配置远程开发主机，之后在「添加工作区」里选「云端（SSH）」即可使用。'),
        h('div', { className: 'dri-head' },
          state.error ? h('p', { className: 'dri-error', role: 'alert' }, state.error) : null,
          h('span', null),
          h('button', { className: 'dri-btn dri-btn-primary', onClick: () => setEditing({ mode: 'create' }) }, '+ 添加主机')),

        // 表单开着时不再显示空状态——「还没有配置主机」与正在填表自相矛盾。
        hosts.length > 0
          ? h('ul', { className: 'dri-cards' }, hosts.map((host) => h(HostRow, {
              key: host.id, host, hasSecret: !!state.secrets[host.id],
              onTest: () => testConnection(host),
              onEdit: () => setEditing({ mode: 'edit', host }),
              onDelete: () => setPendingDelete(host.id),
            })))
          : editing
            ? null
            : h('div', { className: 'dri-empty' }, '还没有配置主机。', h('br', null), '点击「+ 添加主机」开始。'),

        editing ? h(HostForm, {
          initial: editing.mode === 'edit' ? {
            name: editing.host.name || '', host: editing.host.host, port: String(editing.host.port),
            user: editing.host.user, authType: editing.host.authType || 'key',
            privateKeyPath: editing.host.privateKeyPath || '', password: '',
          } : null,
          // 编辑态传真实 hostId：测试时口令留空可沿用 0600 store 里的已存口令。
          hostId: editing.mode === 'edit' ? editing.host.id : '',
          onTest: (id, cfg) => withTimeout(testConnection(id, cfg), 30_000, '测试连接'),
          onCancel: () => setEditing(null),
          onSave: async (patch) => {
            const id = editing.mode === 'edit' ? editing.host.id : slugId(patch.name || patch.host)
            let res
            try {
              res = await saveHost(id, patch)
            } catch (error) {
              res = { ok: false, error: { message: errText(error) } }
            }
            if (!res || res.ok !== true) store.set({ error: resError(res, '保存失败') })
            else { setEditing(null); await load() }
          },
        }) : null,

        pendingDelete ? h('div', { className: 'dri-testResult dri-testFail', role: 'alert' },
          h('span', null, '删除主机「' + (state.hosts[pendingDelete] ? (state.hosts[pendingDelete].name || pendingDelete) : pendingDelete) + '」？仅移除本机配置，远端不受影响。'),
          h('span', null,
            h('button', { className: 'dri-btn', onClick: () => setPendingDelete(null) }, '取消'),
            ' ',
            h('button', { className: 'dri-btn dri-btn-danger', onClick: async () => {
              try {
                await deleteHost(pendingDelete); setPendingDelete(null); await load()
              } catch (error) {
                store.set({ error: errText(error) })
              }
            } }, '确认删除'))) : null,

        h('h2', { className: 'dri-subtitle' }, '远端工作区'),
        h('p', { className: 'dri-intro' }, '浏览服务器目录，一键绑定为工作区。'),

        h(DirBrowserSection, {
          hosts,
          placeholders: state.placeholders,
          listRemoteDir, mkdirRemote, removeRemote, createPlaceholder, reloadPlaceholders,
        }),
      )
    }

    /** 远端目录浏览器：浏览 / 新建 / 删除 / 绑定工作区。 */
    function DirBrowserSection({ hosts, placeholders, listRemoteDir, mkdirRemote, removeRemote, createPlaceholder, reloadPlaceholders }) {
      const [browser, setBrowser] = useState(null) // { hostId, path, entries, loading }
      const [created, setCreated] = useState(null)
      const [newDir, setNewDir] = useState('')
      const [pendingRemove, setPendingRemove] = useState(null) // { hostId, fullPath } 待确认删除
      const [removing, setRemoving] = useState(false)
      const seq = useRef(0) // 浏览请求序号：乱序返回不覆盖最新目录

      const fail = (res, fallback) => { store.set({ error: resError(res, fallback) }) }

      const browseTo = async (hostId, nextPath) => {
        const my = ++seq.current
        setBrowser({ hostId, path: nextPath, entries: [], loading: true })
        let res
        try {
          res = await withTimeout(listRemoteDir(hostId, nextPath), 20_000, '读取远端目录')
        } catch (error) {
          res = { ok: false, error: { message: errText(error) } }
        }
        if (my !== seq.current) return
        setBrowser({ hostId, path: nextPath, entries: unwrap(res, []) || [], loading: false })
        if (!res || res.ok !== true) fail(res, '读取远端目录失败')
      }

      const createDir = async () => {
        const name = newDir.trim()
        if (!name || !browser) return
        const next = (browser.path === '/' ? '' : browser.path) + '/' + name
        try {
          const res = await withTimeout(mkdirRemote(browser.hostId, next), 20_000, '新建文件夹')
          if (!res || res.ok !== true) fail(res, '新建文件夹失败')
          else { setNewDir(''); await browseTo(browser.hostId, browser.path) }
        } catch (error) {
          store.set({ error: errText(error) })
        }
      }

      const doRemove = async (hostId, fullPath) => {
        setPendingRemove({ hostId, fullPath })
      }

      const confirmRemove = async () => {
        const target = pendingRemove
        if (!target || removing) return
        setRemoving(true)
        try {
          const res = await withTimeout(removeRemote(target.hostId, target.fullPath), 20_000, '删除')
          if (!res || res.ok !== true) fail(res, '删除失败')
          else if (browser) await browseTo(target.hostId, browser.path)
        } catch (error) {
          store.set({ error: errText(error) })
        }
        setRemoving(false)
        setPendingRemove(null)
      }

      const bindWorkspace = async () => {
        try {
          const res = await withTimeout(createPlaceholder(browser.hostId, browser.path), 30_000, '创建工作区')
          const value = unwrap(res, null)
          if (value) { setCreated({ localPath: value.localPath }); await reloadPlaceholders() }
          else fail(res, '创建工作区失败')
        } catch (error) {
          store.set({ error: errText(error) })
        }
      }

      if (hosts.length === 0) return null

      const dirRows = []
      if (browser) {
        if (browser.path !== '/') {
          dirRows.push(h('div', { key: '..', className: 'dri-dirRow', onClick: () => {
            const parent = browser.path.split('/').slice(0, -1).join('/') || '/'
            void browseTo(browser.hostId, parent)
          } }, h('span', null, '..')))
        }
        for (const e of browser.entries || []) {
          if (e.type === 'dir') {
            dirRows.push(h('div', { key: e.name, className: 'dri-dirRow', onClick: () => {
              const next = (browser.path === '/' ? '' : browser.path) + '/' + e.name
              void browseTo(browser.hostId, next)
            } },
              h('span', { className: 'dri-dirName' },
                h('span', { className: 'dri-dirIcon' }, '›'), e.name),
              h('button', { className: 'dri-dirDel', 'aria-label': '删除 ' + e.name, onClick: (ev) => {
                ev.stopPropagation()
                doRemove(browser.hostId, (browser.path === '/' ? '' : browser.path) + '/' + e.name)
              } }, '×')))
          } else {
            dirRows.push(h('div', { key: e.name, className: 'dri-dirRow', style: { cursor: 'default' } },
              h('span', { className: 'dri-dirName' },
                h('span', { className: 'dri-dirIcon', style: { opacity: 0.35 } }, '·'), e.name),
              h('span', { className: 'dri-dirSize' }, String(e.size))))
          }
        }
        if (browser.loading) dirRows.push(h('div', { key: 'loading', className: 'dri-dirRow', style: { cursor: 'default' } }, '加载中…'))
      }

      return h('div', { className: 'dri-dirBrowser' },
        h('div', { className: 'dri-field', style: { marginBottom: 8 } },
          h('label', null, '主机'),
          h('select', { value: browser ? browser.hostId : '', onChange: (e) => {
            const hostId = e.target.value
            if (hostId) void browseTo(hostId, '/')
            else setBrowser(null)
          } },
            h('option', { value: '' }, '选择主机…'),
            hosts.map((host) => h('option', { key: host.id, value: host.id }, host.name || host.id)))),
        browser ? h('div', null,
          h('div', { className: 'dri-dirPath' }, '当前目录：' + browser.path),
          h('div', { className: 'dri-dirList' }, ...dirRows),
          h('div', { className: 'dri-dirActions' },
            h('button', { className: 'dri-btn dri-btn-primary', onClick: bindWorkspace }, '将当前目录绑定为工作区'),
            h('span', { className: 'dri-hint' }, browser.loading ? '连接中…' : ((browser.entries || []).length + ' 项'))),
          h('div', { className: 'dri-dirActions', style: { borderTop: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.05))', paddingTop: 12 } },
            h('input', {
              className: 'dri-newDir', value: newDir, placeholder: '新建文件夹名称…',
              onChange: (e) => setNewDir(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); void createDir() } },
            }),
            h('button', { className: 'dri-btn', disabled: !newDir.trim(), onClick: createDir }, '新建文件夹'),
            h('span', { className: 'dri-hint' }, '删除按钮在目录行右侧')),
          created ? h('div', { className: 'dri-created' },
            '工作区已创建，本地占位路径：', h('br', null),
            h('code', { className: 'dri-code' }, created.localPath),
            h('br', null), '它已出现在 DSH「选择工作区」列表中（会话即在该主机该目录运行）。') : null,
          placeholders.length > 0 ? h('div', { style: { marginTop: 12 } },
            h('div', { className: 'dri-hint', style: { marginBottom: 4 } }, '已绑定：'),
            placeholders.map((w) => h('div', { key: w.localPath, className: 'dri-wsRow' },
              h('code', { className: 'dri-code' }, w.hostId),
              ' → ',
              h('code', { className: 'dri-code' }, w.remotePath)))) : null,
        ) : null,
        pendingRemove ? h(ConfirmDialog, {
          title: '删除远端目录？',
          body: '仅删除空目录或文件；非空目录请先清空内容。此操作不可撤销。',
          // 远端路径（不可信输入）只作 children 文本节点，React 负责转义
          detail: pendingRemove.fullPath,
          confirmLabel: removing ? '删除中…' : '确认删除',
          danger: true,
          onConfirm: () => { void confirmRemove() },
          onCancel: () => { if (!removing) setPendingRemove(null) },
        }) : null,
      )
    }

    // -------------------------------------------------------------- apply

    /** 订阅模块 store 的极简 hook（避免依赖 useSyncExternalStore 的版本差异）。 */
    function useStore() {
      const [, force] = useState(0)
      useEffect(() => store.subscribe(() => force((n) => n + 1)), [])
      return store.getSnapshot()
    }

    /**
     * 工作区选择器：填充官方 ui-workspace 的 directory-flow 洞（本机 / 云端
     * 双 tab）。官方拥有「添加工作区」触发与收养（onPicked(path) 交给
     * createWorkspace），本组件只负责「选目录」这一段交互：
     *   本机 tab → 宿主原生系统目录对话框（ctx.workspaces.pickDirectory）
     *   云端 tab → SSH 主机 + 远端目录浏览 → 创建占位工作区 → onPicked(占位路径)
     * pickerDeps 由 apply() 注入（closure 捕获 typert 动作与 workspaces 面）。
     */
    // 选择器会话内记忆（不落盘）：上次主机与目录，减少来回点击。
    const pickerMemory = { hostId: '', path: '' }

    const parentOfPath = (p) => (p === '/' ? '/' : (p.split('/').slice(0, -1).join('/') || '/'))
    const joinPath = (base, name) => (base === '/' ? '' : base) + '/' + name
    const pathSegments = (p) => p.split('/').filter((s) => s !== '')

    /**
     * 工作区选择器：双栏工作台。
     * 左栏 = 来源（本机 / 最近工作区 / SSH 主机），右栏 = 目录浏览（面包屑 +
     * 可编辑路径 + 空/错/载入态 + 底栏动作）。
     * 官方 directory-flow 洞的 owner props（open/busy/onPicked/onCancel/onError）
     * 保持不变；路径文件名是不可信输入，只进 children 文本。
     */
    function WorkspacePicker(props) {
      const { open, busy, onPicked, onCancel, onError } = props
      const state = useStore()
      const [hostId, setHostId] = useState('')
      const [path, setPath] = useState('')
      const [entries, setEntries] = useState([])
      const [loading, setLoading] = useState(false)
      const [error, setError] = useState('')
      const [editingPath, setEditingPath] = useState(false)
      const [editValue, setEditValue] = useState('')
      const [newDir, setNewDir] = useState('')
      const [creating, setCreating] = useState(false)
      const [addingHost, setAddingHost] = useState(false)
      const [query, setQuery] = useState('')
      const seq = useRef(0)

      useEffect(() => {
        if (open && pickerDeps) void pickerDeps.load()
      }, [open])

      useEffect(() => {
        if (!open) return
        const onKey = (e) => { if (e.key === 'Escape' && !busy && !creating) onCancel && onCancel() }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open, busy, creating])

      if (!open) return null
      const hostList = Object.values(state.hosts || {})
      const deps = pickerDeps || {}
      const recent = []
      const seen = {}
      for (const w of state.placeholders || []) {
        if (w && typeof w.localPath === 'string' && seen[w.localPath] !== true) {
          seen[w.localPath] = true
          recent.push(w)
        }
      }

      const browseTo = async (nextHostId, nextPath) => {
        const my = ++seq.current
        setHostId(nextHostId)
        setPath(nextPath)
        setError('')
        setEditingPath(false)
        setLoading(true)
        setEntries([])
        try {
          const res = await withTimeout(deps.listRemoteDir(nextHostId, nextPath), 20_000, '读取远端目录')
          if (my !== seq.current) return
          setEntries(unwrap(res, []) || [])
          pickerMemory.hostId = nextHostId
          pickerMemory.path = nextPath
        } catch (err) {
          if (my !== seq.current) return
          setError(errText(err))
        }
        if (my === seq.current) setLoading(false)
      }

      const pickLocal = async () => {
        if (!deps.pickDirectory) { onError && onError('本机目录选择服务不可用'); return }
        try {
          const picked = await deps.pickDirectory()
          if (picked) onPicked(picked)
        } catch (err) {
          onError && onError(errText(err))
        }
      }

      const openHost = (id) => {
        const nextPath = pickerMemory.hostId === id ? pickerMemory.path : '/'
        void browseTo(id, nextPath)
      }

      const jumpToPath = () => {
        const value = editValue.trim()
        if (value === '' || hostId === '') return
        void browseTo(hostId, value.startsWith('/') ? value : '/' + value)
      }

      const createDir = async () => {
        const name = newDir.trim()
        if (name === '' || hostId === '') return
        try {
          const next = joinPath(path, name)
          const res = await withTimeout(deps.mkdirRemote(hostId, next), 20_000, '新建文件夹')
          if (!res || res.ok !== true) { setError(resError(res, '新建文件夹失败')); return }
          setNewDir('')
          await browseTo(hostId, path)
        } catch (err) {
          setError(errText(err))
        }
      }

      const useRemoteDir = async () => {
        if (hostId === '' || creating || busy) return
        setCreating(true)
        try {
          const res = await withTimeout(deps.createPlaceholder(hostId, path), 30_000, '创建工作区')
          const value = unwrap(res, null)
          if (value) onPicked(value.localPath)
          else onError && onError(resError(res, '创建云端工作区失败'))
        } catch (err) {
          onError && onError(errText(err))
        }
        setCreating(false)
      }

      const activeHost = hostList.find((hst) => hst.id === hostId)
      const filteredHosts = query.trim() === ''
        ? hostList
        : hostList.filter((hst) => ((hst.name || '') + ' ' + hst.host + ' ' + hst.user).toLowerCase().includes(query.trim().toLowerCase()))

      const railItem = (key, title, meta, active, onClick) => h('button', {
        key,
        type: 'button',
        className: 'dri-railItem' + (active ? ' dri-railItemActive' : ''),
        onClick,
      }, h('span', { className: 'dri-railName' }, title), meta ? h('span', { className: 'dri-railMeta' }, meta) : null)

      const crumbs = []
      const segs = pathSegments(path)
      const showSegs = segs.slice(-4) // 长路径只显示末 4 段
      const hiddenCount = segs.length - showSegs.length
      if (hiddenCount > 0) crumbs.push(h('span', { key: 'ellipsis', className: 'dri-crumbSep' }, '…'))
      crumbs.push(h('button', { key: 'root', type: 'button', className: 'dri-crumb', onClick: () => { void browseTo(hostId, '/') } }, '/'))
      showSegs.forEach((seg, i) => {
        const target = '/' + segs.slice(0, hiddenCount + i + 1).join('/')
        crumbs.push(h('span', { key: 'sep' + i, className: 'dri-crumbSep' }, '›'))
        crumbs.push(h('button', {
          key: 'seg' + i,
          type: 'button',
          className: 'dri-crumb',
          title: target,
          onClick: () => { void browseTo(hostId, target) },
        }, seg))
      })

      const dirRows = []
      if (hostId !== '' && !loading && error === '') {
        if (path !== '/') {
          dirRows.push(h('div', { key: '..', className: 'dri-dirRow', onClick: () => { void browseTo(hostId, parentOfPath(path)) } },
            h('span', { className: 'dri-dirName' }, h('span', { className: 'dri-dirIcon' }, '›'), '..')))
        }
        for (const e of entries) {
          if (e.type === 'dir') {
            dirRows.push(h('div', { key: e.name, className: 'dri-dirRow', onClick: () => { void browseTo(hostId, joinPath(path, e.name)) } },
              h('span', { className: 'dri-dirName' }, h('span', { className: 'dri-dirIcon' }, '›'), e.name)))
          }
        }
      }

      const paneBody = addingHost
        ? h(HostForm, {
            initial: null,
            hostId: '',
            onTest: (id, cfg) => withTimeout(deps.testConnection(id, cfg), 30_000, '测试连接'),
            onCancel: () => setAddingHost(false),
            onSave: async (patch) => {
              const id = slugId(patch.name || patch.host)
              const res = await deps.saveHost(id, patch)
              if (!res || res.ok !== true) { onError && onError(resError(res, '保存失败')); return }
              setAddingHost(false)
              await deps.load()
              void browseTo(id, '/')
            },
          })
        : hostId === ''
          ? h('div', { className: 'dri-empty' }, '从左侧选择一台主机开始浏览',
              h('div', { className: 'dri-emptySub' }, '还没有主机？点左下角「添加主机」。'))
          : h('div', { className: 'dri-paneBody' },
              h('div', { className: 'dri-paneBar' },
                editingPath
                  ? h('input', {
                      className: 'dri-pathInput',
                      autoFocus: true,
                      value: editValue,
                      onChange: (e) => setEditValue(e.target.value),
                      onKeyDown: (e) => {
                        if (e.key === 'Enter') { e.preventDefault(); jumpToPath() }
                        if (e.key === 'Escape') { e.stopPropagation(); setEditingPath(false) }
                      },
                    })
                  : h('div', { className: 'dri-crumbs' }, ...crumbs),
                h('button', {
                  type: 'button',
                  className: 'dri-btn',
                  title: editingPath ? '回到面包屑' : '编辑路径',
                  onClick: () => {
                    if (editingPath) { setEditingPath(false); return }
                    setEditValue(path)
                    setEditingPath(true)
                  },
                }, editingPath ? '完成' : '✎'),
                h('button', { type: 'button', className: 'dri-btn', title: '刷新', onClick: () => { void browseTo(hostId, path) } }, '⟳')),
              error !== ''
                ? h('div', { className: 'dri-errorRow' }, error)
                : null,
              h('div', { className: 'dri-paneList' },
                loading
                  ? h('div', { className: 'dri-empty' }, '读取中…')
                  : dirRows.length === 0 && error === ''
                    ? h('div', { className: 'dri-empty' }, '这个文件夹是空的',
                        h('div', { className: 'dri-emptySub' }, '直接使用，或先新建一个文件夹。'))
                    : null,
                ...dirRows),
              h('div', { className: 'dri-paneFoot' },
                h('input', {
                  className: 'dri-newDir',
                  value: newDir,
                  placeholder: '新建文件夹名称…',
                  onChange: (e) => setNewDir(e.target.value),
                  onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); void createDir() } },
                }),
                h('button', { type: 'button', className: 'dri-btn', disabled: newDir.trim() === '', onClick: createDir }, '新建文件夹'),
                h('span', { style: { flex: 1 } }),
                h('button', {
                  type: 'button',
                  className: 'dri-btn dri-btn-primary',
                  disabled: busy || creating || loading,
                  onClick: useRemoteDir,
                }, busy || creating ? '正在创建工作区…' : '使用此目录')))

      return h('div', { className: 'dri-pickerOverlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '选择工作区' },
        h('div', { className: 'dri-picker' },
          h('div', { className: 'dri-pickerHead' },
            h('div', null,
              h('span', { className: 'dri-pickerTitle' }, addingHost ? '添加 SSH 主机' : '选择工作区'),
              h('span', { className: 'dri-pickerMeta' },
                activeHost ? (activeHost.user + '@' + activeHost.host) : '本机或远程目录')),
            h('button', { className: 'dri-close', onClick: onCancel, 'aria-label': '取消' }, '×')),
          h('div', { className: 'dri-pickerMain' },
            h('div', { className: 'dri-rail' },
              h('div', { className: 'dri-railSection' },
                h('div', { className: 'dri-railTitle' }, '本机'),
                railItem('local', '选择文件夹…', '', false, () => { void pickLocal() })),
              recent.length > 0
                ? h('div', { className: 'dri-railSection' },
                    h('div', { className: 'dri-railTitle' }, '最近'),
                    recent.map((w) => railItem(
                      'recent-' + w.localPath,
                      w.hostId + ' · ' + (w.remotePath.split('/').filter(Boolean).pop() || '/'),
                      w.remotePath,
                      false,
                      () => { if (!busy) onPicked(w.localPath) },
                    )))
                : null,
              h('div', { className: 'dri-railSection' },
                h('div', { className: 'dri-railTitle' }, '主机'),
                hostList.length > 6
                  ? h('input', {
                      className: 'dri-railSearch',
                      value: query,
                      placeholder: '搜索主机…',
                      onChange: (e) => setQuery(e.target.value),
                    })
                  : null,
                filteredHosts.map((hst) => railItem(hst.id, hst.name || hst.id, hst.user + '@' + hst.host, hst.id === hostId, () => openHost(hst.id))),
                addingHost
                  ? null
                  : railItem('add-host', '+ 添加主机', '', false, () => setAddingHost(true)))),
            h('div', { className: 'dri-pane' }, paneBody)),
          h('div', { className: 'dri-pickerFoot' },
            h('span', { className: 'dri-hint' }, addingHost ? '保存前先测试连接，成功后即可使用。' : '选择后会创建工作区并开始使用。'))))
    }

    /**
     * 选择器渲染边界：云端选择器一旦抛错，本机创建仍必须可用（issue #1：
     * 装了插件后本机无法创建工作区）。兜底只做一件事——调官方 pickDirectory。
     */
    class PickerBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      static getDerivedStateFromError() {
        return { failed: true }
      }

      componentDidCatch(error) {
        console.error('[dsh-cloud-workspaces] picker crashed: ' + errText(error))
      }

      render() {
        if (!this.state.failed) return this.props.children
        const { busy, onPicked, onCancel, onError } = this.props
        const pickLocal = async () => {
          try {
            const picked = pickerDeps && pickerDeps.pickDirectory ? await pickerDeps.pickDirectory() : null
            if (picked) onPicked(picked)
          } catch (error) {
            onError && onError(errText(error))
          }
        }
        return h('div', { className: 'dri-pickerOverlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': '选择工作区' },
          h('div', { className: 'dri-pickerFallback' },
            h('div', { className: 'dri-pickerHead' },
              h('div', { className: 'dri-pickerTitle' }, '云端选择器加载失败'),
              h('button', { className: 'dri-close', onClick: onCancel, 'aria-label': '取消' }, '×')),
            h('p', { className: 'dri-confirmBody' }, '仍可选择本机文件夹创建工作区；远端工作区请刷新页面后重试。'),
            h('div', { className: 'dri-formActions' },
              h('button', { className: 'dri-btn dri-btn-primary', disabled: busy, onClick: pickLocal }, '选择本机文件夹…'))))
      }
    }

    /** 槽位占用者：边界包住真正的选择器。 */
    function WorkspacePickerBoundary(props) {
      return h(PickerBoundary, props, h(WorkspacePicker, props))
    }


    /** apply() 注入给 WorkspacePicker 的动作集合（模块级，供闭包读取）。 */
    let pickerDeps = null

    function apply(ctx) {
      try {
        applyInner(ctx)
      } catch (error) {
        // apply 抛错会让整个 client 模块加载失败（选择器/设置卡全挂）——
        // 必须在 console 留下可辨识的现场。只打 message：error 对象可能挂着
        // 主机配置等上下文，整对象 dump 会把它们泄进浏览器控制台。
        console.error('[dsh-cloud-workspaces] client apply failed: ' + errText(error))
      }
    }

    function applyInner(ctx) {
      const styleEl = document.createElement('style')
      styleEl.dataset.pluginCss = 'dsh-remote-ide/client'
      styleEl.textContent = CSS
      document.head.appendChild(styleEl)
      ctx.effect(() => () => { styleEl.remove() }, 'dsh-remote-ide: settings css')

      let mounted = false
      // namespace 服务 remote.ssh-remote：用 ctx.get 读取（无 inject 要求——
      // 直接 ctx.remote['ssh-remote'] 属性访问会被 cordis 的 inject 检查拒绝）。
      // 缺失（host 半未加载/未就绪）时给出可见错误，绝不 undefined.method 崩溃。
      const svc = () => {
        const s = ctx.get('remote.ssh-remote')
        if (!s) throw new Error('SSH 远程服务未就绪（插件 host 半未加载），请刷新页面重试')
        return s
      }

      const refresh = async () => {
        if (!mounted) return
        try {
          const s = svc()
          const [hostsRes, phRes] = await Promise.all([
            s.listHosts(),
            s.listPlaceholders(),
          ])
          const value = unwrap(hostsRes, null)
          if (value) store.set({ status: 'ready', hosts: value.hosts || {}, secrets: value.secrets || {}, error: null })
          else {
            store.set({ status: 'error', error: resError(hostsRes, '无法读取主机配置') })
            console.warn('[dsh-cloud-workspaces] listHosts rejected: ' + resError(hostsRes, 'unknown'))
          }
          store.set({ placeholders: unwrap(phRes, []) || [] })
        } catch (error) {
          console.warn('[dsh-cloud-workspaces] refresh failed: ' + errText(error))
          store.set({ status: 'error', error: errText(error) })
        }
      }

      ctx.effect(async () => {
        try {
          const disposer = await ctx.remote.$mount(CLIENT_TYPERT_REMOTE)
          mounted = true
          await refresh()
          return disposer
        } catch (error) {
          console.error('[dsh-cloud-workspaces] typert mount failed: ' + errText(error))
          throw error
        }
      }, 'dsh-remote-ide: typert mount')

      const load = () => refresh()
      const reloadPlaceholders = async () => {
        if (!mounted) return
        try {
          store.set({ placeholders: unwrap(await svc().listPlaceholders(), []) || [] })
        } catch { /* 主机列表刷新时的附带数据，失败不阻断主流程 */ }
      }
      const saveHost = (id, patch) => svc().saveHost(id, patch)
      const deleteHost = (id) => svc().deleteHost(id)
      /**
       * 测连。cfg 来自调用方（表单快照）——支持测**未保存**的凭据；后端对
       * 未保存配置只做建连探测不落盘。编辑态口令留空时后端按 hostId 取已存口令。
       */
      const testConnection = (hostOrId, cfg) => {
        const hostId = typeof hostOrId === 'string' ? hostOrId : hostOrId.id
        const base = typeof hostOrId === 'string' ? {} : hostOrId
        return svc().testConnection(hostId, {
          host: (cfg && cfg.host) || base.host,
          port: (cfg && cfg.port) || base.port,
          user: (cfg && cfg.user) || base.user,
          authType: (cfg && cfg.authType) || base.authType || 'key',
          privateKeyPath: (cfg && cfg.privateKeyPath) || base.privateKeyPath,
          password: cfg ? cfg.password : undefined,
        })
      }
      const listRemoteDir = (hostId, path) => svc().listRemoteDir(hostId, path)
      const mkdirRemote = (hostId, path) => svc().mkdirRemote(hostId, path)
      const removeRemote = (hostId, path) => svc().removeRemote(hostId, path)
      const createPlaceholder = (hostId, remotePath) => svc().createPlaceholder(hostId, remotePath)

      ctx.effect(() => {
        const disposers = [ctx.remote.$on('settings/document-updated', () => { void refresh() })]
        return () => { for (const dispose of disposers) dispose() }
      }, 'dsh-remote-ide: settings refresh')

      const injected = () => ({
        hooks: { sshHosts: { getSnapshot: store.getSnapshot, subscribe: store.subscribe } },
        load, reloadPlaceholders, saveHost, deleteHost, testConnection,
        listRemoteDir, mkdirRemote, removeRemote, createPlaceholder,
      })

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'ssh-hosts',
        order: 40,
        label: () => 'SSH 连接',
        locale: 'settings.ssh',
        inject: injected,
      }, SshHostsSection))

      // 工作区选择器：填充官方 ui-workspace 的两个 directory-flow 洞
      // （conversation hero + sidebar 的「添加工作区」入口只在洞被占用时
      // 出现；onPicked(路径) 交给官方 createWorkspace 收养）。
      // 0.2 起官方服务名由 workspaces 改为 uiWorkspace。
      const workspaces = () => {
        try { return ctx.get('uiWorkspace') } catch { return undefined }
      }
      pickerDeps = {
        load,
        saveHost,
        testConnection,
        listRemoteDir,
        mkdirRemote,
        createPlaceholder,
        pickDirectory: async () => {
          const surface = workspaces()
          if (!surface || typeof surface.pickDirectory !== 'function') return null
          return surface.pickDirectory()
        },
      }
      ctx.slots.inject('conversation.hero.workspace.directoryFlow', () =>
        ctx.slots.inject('sidebar.workspaces.directoryFlow', function* () {
          yield ctx.slots.register({ name: 'conversation.hero.workspace.directoryFlow', id: 'dsh-remote-ide', priority: -100 }, WorkspacePickerBoundary)
          yield ctx.slots.register({ name: 'sidebar.workspaces.directoryFlow', id: 'dsh-remote-ide', priority: -100 }, WorkspacePickerBoundary)
        }),
      )

      // 本插件渲染错误的可观测性：带上前缀，浏览器 console 一眼可辨。
      ctx.effect(() => {
        const onError = (event) => {
          console.error('[dsh-cloud-workspaces] window error: ' + errText(event && (event.error || event.message)))
        }
        window.addEventListener('error', onError)
        return () => window.removeEventListener('error', onError)
      }, 'dsh-remote-ide: window error log')
    }

    // 'workspaces' 面不经 exports.inject 声明（loader 解析不了会连累整个
    // client 加载）；运行时面走 package.json dsh.client.inject 声明的
    // dsh-client-runtime，apply 内 ctx.get('workspaces') 防御式获取。
    return { apply, inject: ['slots', 'connection', 'remote'] }
  },
})
