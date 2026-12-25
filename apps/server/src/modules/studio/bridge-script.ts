import {
  STUDIO_BRIDGE_CHANNEL,
  STUDIO_BRIDGE_PROTOCOL_VERSION,
} from '@daex/studio-core';

export const STUDIO_BRIDGE_SCRIPT_PATH = '/__daxe_studio__/bridge.js' as const;
export const STUDIO_BRIDGE_REPORT_PATH = '/__daxe_studio__/report' as const;
export const STUDIO_STATIC_RELOAD_PATH = '/__daxe_studio__/static-events' as const;
export const STUDIO_BRIDGE_SCRIPT_MARKER = 'data-daxe-studio-bridge="1"' as const;

export interface RenderStudioBridgeScriptOptions {
  nonce: string;
  reportPath?: string;
  staticReloadPath?: string | null;
}

/**
 * 生成无侵入注入到预览页的基础 Bridge 脚本（不修改用户项目源码 `index.html`）。
 *
 * 能力覆盖：
 * - `bridge:ready`、`bridge:pong`、`nav:changed`、`hmr:update`；
 * - 运行时错误自动采集：`window.onerror`、`unhandledrejection`、`console.error`、失败网络请求（4xx/5xx/network error）；
 * - 同时通过 `window.parent.postMessage`（壳内 iframe）与同源代理 `POST /__daxe_studio__/report` 上报，
 *   全链路携带会话 `nonce`，严禁接触主应用 `localStorage` 或 `window.daexDesktop`。
 */
export function renderStudioBridgeScript(options: RenderStudioBridgeScriptOptions): string {
  if (typeof options.nonce !== 'string' || options.nonce.length < 8) {
    throw new Error('Bridge 脚本 nonce 长度不足');
  }
  const channelLit = JSON.stringify(STUDIO_BRIDGE_CHANNEL);
  const versionLit = JSON.stringify(STUDIO_BRIDGE_PROTOCOL_VERSION);
  const nonceLit = JSON.stringify(options.nonce);
  const reportPathLit = JSON.stringify(options.reportPath ?? STUDIO_BRIDGE_REPORT_PATH);
  const staticReloadLit = JSON.stringify(options.staticReloadPath ?? null);

  return `(function () {
  'use strict';
  if (window.__DAXE_STUDIO_BRIDGE_INIT__) return;
  window.__DAXE_STUDIO_BRIDGE_INIT__ = true;

  var CHANNEL = ${channelLit};
  var VERSION = ${versionLit};
  var NONCE = ${nonceLit};
  var REPORT_PATH = ${reportPathLit};
  var STATIC_RELOAD_PATH = ${staticReloadLit};

  var origFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
  var origConsoleError = typeof console !== 'undefined' && typeof console.error === 'function'
    ? console.error.bind(console)
    : null;
  var origWebSocket = typeof window.WebSocket === 'function' ? window.WebSocket : null;
  var origPushState = window.history && typeof window.history.pushState === 'function'
    ? window.history.pushState.bind(window.history)
    : null;
  var origReplaceState = window.history && typeof window.history.replaceState === 'function'
    ? window.history.replaceState.bind(window.history)
    : null;

  function truncate(str, max) {
    var text = typeof str === 'string' ? str : String(str == null ? '' : str);
    return text.length > max ? text.slice(0, max) : text;
  }

  function safeStringify(val) {
    if (typeof val === 'string') return val;
    if (val instanceof Error) return val.stack || (val.name + ': ' + val.message);
    try {
      return JSON.stringify(val);
    } catch (_) {
      return String(val);
    }
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function currentRoute() {
    try {
      return truncate((location.pathname || '/') + (location.search || '') + (location.hash || ''), 512);
    } catch (_) {
      return '/';
    }
  }

  function isBridgeInternalUrl(url) {
    if (typeof url !== 'string') return false;
    return url.indexOf('/__daxe_studio__/') !== -1;
  }

  function emit(type, payload) {
    var message = {
      channel: CHANNEL,
      version: VERSION,
      nonce: NONCE,
      type: type,
      payload: payload
    };
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(message, '*');
      }
    } catch (_) {
      // 忽略宿主 postMessage 异常，继续向同源代理上报
    }
    try {
      if (origFetch) {
        origFetch(REPORT_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(message),
          keepalive: true
        }).catch(function () {});
      }
    } catch (_) {
      // 忽略上报异常，避免影响页面运行
    }
  }

  function discoverDomRoutes() {
    var out = [];
    var seen = {};
    try {
      var links = document.querySelectorAll('a[href]');
      for (var i = 0; i < links.length && out.length < 80; i++) {
        var href = String(links[i].getAttribute('href') || '').trim();
        if (!href || href.indexOf('http://') === 0 || href.indexOf('https://') === 0 || href.indexOf('mailto:') === 0 || href.indexOf('javascript:') === 0) continue;
        var norm = '';
        var hIdx = href.indexOf('#');
        if (hIdx >= 0 && href.charAt(hIdx + 1) === '/') {
          norm = '/#' + href.slice(hIdx + 1).split('?')[0];
        } else if (href.charAt(0) === '/' && href.charAt(1) !== '/') {
          norm = href.split('?')[0].split('#')[0];
        }
        if (norm && norm.length <= 80 && !seen[norm]) {
          seen[norm] = true;
          out.push(norm);
        }
      }
    } catch (_) {}
    return out;
  }

  // 1. bridge:ready
  function sendReady() {
    var w = Math.max(1, Number(window.innerWidth) || 1);
    var h = Math.max(1, Number(window.innerHeight) || 1);
    var dpr = Number(window.devicePixelRatio);
    if (!isFinite(dpr) || dpr <= 0 || dpr > 8) dpr = 1;
    var hasAstLoc = false;
    try {
      hasAstLoc = Boolean(document.querySelector('[data-daxe-loc]'));
    } catch (_) {}
    var discovered = discoverDomRoutes();
    emit('bridge:ready', {
      url: truncate(location.href, 2048),
      route: currentRoute(),
      title: document.title ? truncate(document.title, 256) : undefined,
      viewport: { width: w, height: h, devicePixelRatio: dpr },
      supportsAstLoc: hasAstLoc,
      discoveredRoutes: discovered.length ? discovered : undefined
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', sendReady, { once: true });
  } else {
    setTimeout(sendReady, 0);
  }

  // 2. nav:changed（pushState / replaceState / popstate / hashchange）
  var lastHref = location.href;
  function notifyNav() {
    syncBlankPageOverlay();
    var nextHref = location.href;
    if (nextHref === lastHref) return;
    lastHref = nextHref;
    emit('nav:changed', {
      url: truncate(nextHref, 2048),
      route: currentRoute(),
      title: document.title ? truncate(document.title, 256) : undefined
    });
  }

  if (origPushState) {
    window.history.pushState = function () {
      var res = origPushState.apply(window.history, arguments);
      notifyNav();
      return res;
    };
  }
  if (origReplaceState) {
    window.history.replaceState = function () {
      var res = origReplaceState.apply(window.history, arguments);
      notifyNav();
      return res;
    };
  }
  window.addEventListener('popstate', notifyNav);
  window.addEventListener('hashchange', notifyNav);

  // 3. hmr:update（拦截 Vite HMR WebSocket 帧，不修改用户源码）
  if (origWebSocket) {
    var WrappedWebSocket = function (url, protocols) {
      var ws = arguments.length > 1
        ? new origWebSocket(url, protocols)
        : new origWebSocket(url);
      var isViteHmr = false;
      if (typeof protocols === 'string' && protocols.indexOf('vite-hmr') !== -1) {
        isViteHmr = true;
      } else if (Array.isArray(protocols) && protocols.indexOf('vite-hmr') !== -1) {
        isViteHmr = true;
      } else if (typeof url === 'string' && url.indexOf('vite') !== -1) {
        isViteHmr = true;
      }
      if (isViteHmr) {
        var lastUpdateAt = Date.now();
        ws.addEventListener('message', function (ev) {
          if (typeof ev.data !== 'string') return;
          var parsed;
          try {
            parsed = JSON.parse(ev.data);
          } catch (_) {
            return;
          }
          if (!parsed || typeof parsed !== 'object') return;
          if (parsed.type === 'update') {
            var now = Date.now();
            var mods = Array.isArray(parsed.updates)
              ? parsed.updates.map(function (u) { return truncate(u && u.path ? u.path : '', 512); }).filter(Boolean).slice(0, 200)
              : [];
            emit('hmr:update', {
              status: 'updated',
              durationMs: Math.max(0, now - lastUpdateAt),
              modules: mods
            });
            lastUpdateAt = now;
          } else if (parsed.type === 'full-reload') {
            emit('hmr:update', { status: 'full-reload' });
          } else if (parsed.type === 'error' && parsed.err) {
            var errMsg = truncate(parsed.err.message || 'Vite HMR Error', 4000);
            emit('hmr:update', { status: 'error', errorMessage: errMsg });
            var loc = parsed.err.loc || {};
            emit('runtime:error', {
              diagnostic: {
                source: 'compiler',
                severity: 'error',
                message: truncate(parsed.err.message || 'Vite compile error', 8000),
                file: loc.file ? truncate(loc.file, 512) : undefined,
                line: typeof loc.line === 'number' && loc.line >= 1 ? Math.floor(loc.line) : undefined,
                column: typeof loc.column === 'number' && loc.column >= 1 ? Math.floor(loc.column) : undefined,
                stack: parsed.err.stack ? truncate(parsed.err.stack, 32000) : undefined,
                timestamp: nowIso(),
                count: 1
              }
            });
          }
        });
      }
      return ws;
    };
    WrappedWebSocket.prototype = origWebSocket.prototype;
    WrappedWebSocket.CONNECTING = origWebSocket.CONNECTING;
    WrappedWebSocket.OPEN = origWebSocket.OPEN;
    WrappedWebSocket.CLOSING = origWebSocket.CLOSING;
    WrappedWebSocket.CLOSED = origWebSocket.CLOSED;
    try {
      window.WebSocket = WrappedWebSocket;
    } catch (_) {}
  }

  // 3b. 静态 HTML 目录变更自动刷新通道
  if (STATIC_RELOAD_PATH && typeof window.EventSource === 'function') {
    try {
      var es = new window.EventSource(STATIC_RELOAD_PATH + '?nonce=' + encodeURIComponent(NONCE));
      es.addEventListener('reload', function () {
        emit('hmr:update', { status: 'full-reload' });
        location.reload();
      });
    } catch (_) {}
  }

  // 4. window.onerror（通过 error 事件捕获，避免覆盖用户自定义 window.onerror）
  window.addEventListener('error', function (event) {
    try {
      if (event && event.message) {
        var errObj = event.error;
        emit('runtime:error', {
          diagnostic: {
            source: 'runtime',
            severity: 'error',
            message: truncate(event.message, 8000),
            file: event.filename ? truncate(event.filename, 512) : undefined,
            line: typeof event.lineno === 'number' && event.lineno >= 1 ? Math.floor(event.lineno) : undefined,
            column: typeof event.colno === 'number' && event.colno >= 1 ? Math.floor(event.colno) : undefined,
            stack: errObj && errObj.stack ? truncate(errObj.stack, 32000) : undefined,
            url: truncate(location.href, 2048),
            timestamp: nowIso(),
            count: 1
          }
        });
      }
    } catch (_) {}
  });

  // 5. unhandledrejection
  window.addEventListener('unhandledrejection', function (event) {
    try {
      var reason = event ? event.reason : undefined;
      var msg = reason instanceof Error
        ? (reason.message || reason.name || 'Unhandled Promise Rejection')
        : safeStringify(reason || 'Unhandled Promise Rejection');
      var stack = reason instanceof Error && reason.stack ? truncate(reason.stack, 32000) : undefined;
      emit('runtime:error', {
        diagnostic: {
          source: 'runtime',
          severity: 'error',
          message: truncate('Unhandled Promise Rejection: ' + msg, 8000),
          stack: stack,
          url: truncate(location.href, 2048),
          timestamp: nowIso(),
          count: 1
        }
      });
    } catch (_) {}
  });

  // 6. console.error
  if (origConsoleError) {
    console.error = function () {
      var rawArgs = Array.prototype.slice.call(arguments);
      try {
        var formatted = rawArgs.slice(0, 20).map(function (item) {
          return truncate(safeStringify(item), 2000);
        });
        var firstErr = rawArgs.find(function (item) { return item instanceof Error; });
        var message = truncate(formatted.join(' ') || 'console.error', 8000);
        emit('console:error', {
          level: 'error',
          message: message,
          args: formatted,
          stack: firstErr && firstErr.stack ? truncate(firstErr.stack, 32000) : undefined,
          timestamp: nowIso()
        });
      } catch (_) {}
      return origConsoleError.apply(console, rawArgs);
    };
  }

  // 7. 失败网络请求（fetch + XMLHttpRequest：4xx/5xx/network error）
  if (origFetch) {
    window.fetch = function (input, init) {
      var url = typeof input === 'string'
        ? input
        : (input && typeof input.url === 'string' ? input.url : String(input));
      var method = (init && init.method) || (input && input.method) || 'GET';
      if (isBridgeInternalUrl(url)) {
        return origFetch(input, init);
      }
      var startedAt = Date.now();
      return origFetch(input, init).then(
        function (response) {
          if (response && response.status >= 400) {
            emit('network:error', {
              method: truncate(String(method).toUpperCase(), 16),
              url: truncate(url, 2048),
              status: response.status,
              statusText: response.statusText ? truncate(response.statusText, 256) : undefined,
              message: truncate('HTTP ' + response.status + (response.statusText ? ' ' + response.statusText : ''), 2000),
              durationMs: Math.max(0, Date.now() - startedAt),
              timestamp: nowIso()
            });
          }
          return response;
        },
        function (error) {
          emit('network:error', {
            method: truncate(String(method).toUpperCase(), 16),
            url: truncate(url, 2048),
            status: 0,
            message: truncate((error && error.message) || 'Network request failed', 2000),
            durationMs: Math.max(0, Date.now() - startedAt),
            timestamp: nowIso()
          });
          throw error;
        }
      );
    };
  }

  if (typeof window.XMLHttpRequest === 'function' && window.XMLHttpRequest.prototype) {
    var xhrProto = window.XMLHttpRequest.prototype;
    var origXhrOpen = xhrProto.open;
    var origXhrSend = xhrProto.send;
    xhrProto.open = function (method, url) {
      this.__daxeMethod = typeof method === 'string' ? method.toUpperCase() : 'GET';
      this.__daxeUrl = typeof url === 'string' ? url : String(url || '');
      return origXhrOpen.apply(this, arguments);
    };
    xhrProto.send = function () {
      var xhr = this;
      var url = xhr.__daxeUrl || '';
      if (!isBridgeInternalUrl(url)) {
        var startedAt = Date.now();
        var reported = false;
        xhr.addEventListener('loadend', function () {
          if (reported) return;
          if (xhr.status >= 400) {
            reported = true;
            emit('network:error', {
              method: truncate(xhr.__daxeMethod || 'GET', 16),
              url: truncate(url, 2048),
              status: xhr.status,
              statusText: xhr.statusText ? truncate(xhr.statusText, 256) : undefined,
              message: truncate('HTTP ' + xhr.status + (xhr.statusText ? ' ' + xhr.statusText : ''), 2000),
              durationMs: Math.max(0, Date.now() - startedAt),
              timestamp: nowIso()
            });
          }
        });
        xhr.addEventListener('error', function () {
          if (reported) return;
          reported = true;
          emit('network:error', {
            method: truncate(xhr.__daxeMethod || 'GET', 16),
            url: truncate(url, 2048),
            status: 0,
            message: 'XHR network error',
            durationMs: Math.max(0, Date.now() - startedAt),
            timestamp: nowIso()
          });
        });
        xhr.addEventListener('timeout', function () {
          if (reported) return;
          reported = true;
          emit('network:error', {
            method: truncate(xhr.__daxeMethod || 'GET', 16),
            url: truncate(url, 2048),
            status: 0,
            message: 'XHR request timeout',
            durationMs: Math.max(0, Date.now() - startedAt),
            timestamp: nowIso()
          });
        });
      }
      return origXhrSend.apply(this, arguments);
    };
  }

  // 8. Inspector 点选与批注模式（off | pick | annotate）
  var inspectorMode = 'off';
  var hoveredEl = null;
  var lockedEl = null;
  var hoverRafId = 0;
  var overlayBox = null;
  var overlayLabel = null;
  var overlayToolbar = null;
  var overlayTextRow = null;
  var overlayTextInput = null;
  var overlayRouteRow = null;
  var overlayRouteSelect = null;
  var overlayRouteInput = null;
  var overlayScaleReadout = null;
  var overlayResetBtn = null;
  var overlayApplyBtn = null;
  var overlayContextMenu = null;
  var lastContextMenuOpenedAt = 0;
  var overlayHandles = [];
  var blankPageCanvas = null;
  var pinsContainer = null;
  var syncedAnnotations = [];
  var syncedRoutes = [];
  var highlightTimer = null;
  var activeDrag = null;
  var textEditOpen = false;
  var routeEditOpen = false;
  var textEditBeforeOpen = '';
  var editStates = typeof WeakMap === 'function' ? new WeakMap() : null;
  var editFallbackEntries = [];

  function normalizeRouteKey(raw) {
    var s = String(raw || '').trim();
    if (!s) return '/';
    var hIdx = s.indexOf('#');
    if (hIdx >= 0 && s.charAt(hIdx + 1) === '/') {
      var hashPath = s.slice(hIdx + 1).split('?')[0].replace(/\\/{2,}/g, '/');
      if (hashPath.length > 1) hashPath = hashPath.replace(/\\/+$/, '');
      return hashPath === '/' ? '/' : '/#' + hashPath;
    }
    var plain = s.split('?')[0].split('#')[0].replace(/\\/{2,}/g, '/');
    if (plain.charAt(0) !== '/') plain = '/' + plain;
    if (plain.length > 1) plain = plain.replace(/\\/+$/, '');
    return plain;
  }

  function navigatePreviewToRoute(rawRoute, replace) {
    var route = String(rawRoute || '').trim();
    if (!route) return;
    var hashIdx = route.indexOf('#/');
    if (hashIdx >= 0) {
      var targetHash = route.slice(hashIdx);
      if (replace && origReplaceState) {
        window.history.replaceState(null, '', '/' + targetHash);
        window.dispatchEvent(new Event('hashchange'));
      } else {
        window.location.hash = targetHash;
      }
      notifyNav();
      return;
    }
    if (route.charAt(0) === '/' && route.charAt(1) !== '/') {
      if (replace && origReplaceState) {
        window.history.replaceState(null, '', route);
      } else if (origPushState) {
        window.history.pushState(null, '', route);
      } else {
        location.assign(route);
        return;
      }
      window.dispatchEvent(new PopStateEvent('popstate'));
      notifyNav();
    }
  }

  function syncBlankPageOverlay() {
    if (!document.body) return;
    var curKey = normalizeRouteKey(currentRoute());
    var matched = null;
    for (var i = 0; i < syncedRoutes.length; i++) {
      var r = syncedRoutes[i];
      if (r && r.isBlank && normalizeRouteKey(r.path) === curKey) {
        matched = r;
        break;
      }
    }
    if (!matched) {
      if (blankPageCanvas && blankPageCanvas.parentNode) {
        blankPageCanvas.parentNode.removeChild(blankPageCanvas);
      }
      return;
    }
    if (!blankPageCanvas) {
      blankPageCanvas = document.createElement('main');
      blankPageCanvas.setAttribute('data-daxe-blank-page', '1');
      blankPageCanvas.style.cssText = [
        'position:fixed',
        'inset:0',
        'z-index:2147483640',
        'background:#ffffff',
        'color:#0f172a',
        'overflow:auto',
        'min-height:100vh',
        'box-sizing:border-box'
      ].join(';');
    }
    blankPageCanvas.setAttribute('data-route', matched.path);
    blankPageCanvas.setAttribute('aria-label', matched.label || matched.path);
    if (!blankPageCanvas.parentNode) {
      document.body.appendChild(blankPageCanvas);
    }
  }

  var HIGH_VALUE_STYLE_PROPS = [
    'display',
    'position',
    'width',
    'height',
    'padding',
    'margin',
    'color',
    'backgroundColor',
    'fontSize',
    'fontWeight',
    'fontFamily',
    'lineHeight',
    'borderRadius',
    'border',
    'gap',
    'flexDirection',
    'justifyContent',
    'alignItems',
    'gridTemplateColumns',
    'zIndex',
    'opacity'
  ];

  var SAFE_ATTR_NAMES = [
    'role',
    'type',
    'name',
    'href',
    'src',
    'aria-label',
    'placeholder',
    'data-testid',
    'data-daxe-loc',
    'data-daxe-comp'
  ];

  function isOverlayElement(node) {
    if (!node || node.nodeType !== 1) return false;
    var cur = node;
    while (cur && cur.nodeType === 1) {
      if (cur.getAttribute && cur.getAttribute('data-daxe-studio-overlay') === '1') {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function getEditState(el) {
    if (!el) return null;
    if (editStates) return editStates.get(el) || null;
    for (var i = 0; i < editFallbackEntries.length; i++) {
      if (editFallbackEntries[i].el === el) return editFallbackEntries[i].state;
    }
    return null;
  }

  function findPrimaryTextNode(el) {
    if (!el || el.nodeType !== 1) return null;
    var nodes = el.childNodes || [];
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].nodeType === 3 && String(nodes[i].nodeValue || '').trim().length > 0) {
        return nodes[i];
      }
    }
    if (el.children && el.children.length === 0) {
      return null;
    }
    var descendants = el.querySelectorAll ? el.querySelectorAll('*') : [];
    for (var j = 0; j < descendants.length; j++) {
      var child = descendants[j];
      if (!child || (child.children && child.children.length > 0)) continue;
      var t = String(child.textContent || '').trim();
      if (t.length > 0) {
        for (var k = 0; k < child.childNodes.length; k++) {
          if (child.childNodes[k].nodeType === 3 && String(child.childNodes[k].nodeValue || '').trim().length > 0) {
            return child.childNodes[k];
          }
        }
      }
    }
    return null;
  }

  function readEditableText(el, st) {
    if (!el) return '';
    if (st && st.textTargetNode && st.textTargetNode.parentNode) {
      return String(st.textTargetNode.nodeValue || '').trim();
    }
    var targetNode = findPrimaryTextNode(el);
    if (targetNode) return String(targetNode.nodeValue || '').trim();
    return String(el.textContent || '').trim();
  }

  function writeEditableText(el, st, nextText) {
    if (!el) return;
    var val = String(nextText == null ? '' : nextText);
    if (st && st.textTargetNode && st.textTargetNode.parentNode) {
      st.textTargetNode.nodeValue = val;
      return;
    }
    var targetNode = findPrimaryTextNode(el);
    if (targetNode) {
      if (st) st.textTargetNode = targetNode;
      targetNode.nodeValue = val;
      return;
    }
    el.textContent = val;
  }

  function ensureEditState(el) {
    var existing = getEditState(el);
    if (existing) return existing;
    var primaryNode = findPrimaryTextNode(el);
    var origText = primaryNode ? String(primaryNode.nodeValue || '').trim() : String(el.textContent || '').trim();
    var state = {
      origTransform: el.style.transform || '',
      origTransformOrigin: el.style.transformOrigin || '',
      origDisplay: el.style.display || '',
      origCursor: el.style.cursor || '',
      origHref: el.getAttribute ? el.getAttribute('href') : null,
      origText: origText,
      origRawNodeValue: primaryNode ? String(primaryNode.nodeValue || '') : null,
      textTargetNode: primaryNode,
      dx: 0,
      dy: 0,
      scale: 1,
      editedText: null,
      targetRoute: el.getAttribute ? (el.getAttribute('data-daxe-target-route') || null) : null
    };
    if (editStates) {
      editStates.set(el, state);
    } else {
      editFallbackEntries.push({ el: el, state: state });
    }
    return state;
  }

  function hasVisualChanges(st) {
    if (!st) return false;
    var moved = Math.round(st.dx) !== 0 || Math.round(st.dy) !== 0;
    var scaled = Math.abs(st.scale - 1) >= 0.005;
    var textChanged = st.editedText !== null && st.editedText !== st.origText;
    var routeChanged = Boolean(st.targetRoute);
    return moved || scaled || textChanged || routeChanged;
  }

  function applyVisualTransform(el, st) {
    if (!el || !st) return;
    var dx = Math.round(st.dx);
    var dy = Math.round(st.dy);
    var scale = Math.round(st.scale * 100) / 100;
    st.dx = dx;
    st.dy = dy;
    st.scale = scale;

    var moved = dx !== 0 || dy !== 0;
    var scaled = Math.abs(scale - 1) >= 0.005;
    if (moved || scaled) {
      try {
        var computed = window.getComputedStyle(el);
        if (computed && computed.display === 'inline') {
          el.style.display = 'inline-block';
        }
      } catch (_) {}
      var parts = [];
      if (st.origTransform) parts.push(st.origTransform);
      if (moved) parts.push('translate(' + dx + 'px, ' + dy + 'px)');
      if (scaled) parts.push('scale(' + scale + ')');
      el.style.transform = parts.join(' ');
      el.style.transformOrigin = st.origTransformOrigin || 'center center';
    } else {
      el.style.transform = st.origTransform;
      el.style.transformOrigin = st.origTransformOrigin;
      el.style.display = st.origDisplay;
    }
  }

  function resetElementEdits(el) {
    var st = getEditState(el);
    if (!el || !st) return;
    st.dx = 0;
    st.dy = 0;
    st.scale = 1;
    st.editedText = null;
    st.targetRoute = null;
    el.style.transform = st.origTransform;
    el.style.transformOrigin = st.origTransformOrigin;
    el.style.display = st.origDisplay;
    el.style.cursor = st.origCursor || '';
    if (el.removeAttribute) el.removeAttribute('data-daxe-target-route');
    if (el.tagName && el.tagName.toLowerCase() === 'a') {
      if (st.origHref === null) el.removeAttribute('href');
      else el.setAttribute('href', st.origHref);
    }
    if (st.textTargetNode && st.textTargetNode.parentNode && st.origRawNodeValue !== null) {
      st.textTargetNode.nodeValue = st.origRawNodeValue;
    } else {
      el.textContent = st.origText;
    }
    textEditOpen = false;
    routeEditOpen = false;
    showOverlayForElement(el);
  }

  function makeToolbarButton(label, action, title, primary) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-daxe-studio-overlay', '1');
    btn.setAttribute('data-daxe-edit-action', action);
    btn.textContent = label;
    if (title) btn.title = title;
    btn.style.cssText = [
      'appearance:none',
      'border:' + (primary ? '1px solid #3b82f6' : '1px solid rgba(255,255,255,0.16)'),
      'background:' + (primary ? '#2563eb' : 'rgba(255,255,255,0.08)'),
      'color:#ffffff',
      'font:600 11px/1 system-ui,-apple-system,sans-serif',
      'padding:4px 7px',
      'border-radius:5px',
      'cursor:pointer',
      'white-space:nowrap',
      'flex-shrink:0'
    ].join(';');
    return btn;
  }

  function updateToolbarState(el) {
    if (!overlayToolbar || !el) return;
    var st = ensureEditState(el);
    if (overlayScaleReadout) {
      var pct = Math.round(st.scale * 100) + '%';
      var pos = (st.dx !== 0 || st.dy !== 0)
        ? (' · ' + (st.dx >= 0 ? '+' : '') + st.dx + ',' + (st.dy >= 0 ? '+' : '') + st.dy)
        : '';
      overlayScaleReadout.textContent = pct + pos;
    }
    var dirty = hasVisualChanges(st);
    if (overlayResetBtn) {
      overlayResetBtn.style.opacity = dirty ? '1' : '0.45';
      overlayResetBtn.disabled = !dirty;
    }
    if (overlayApplyBtn) {
      overlayApplyBtn.style.opacity = dirty ? '1' : '0.5';
      overlayApplyBtn.disabled = !dirty;
    }
    if (overlayTextRow) {
      overlayTextRow.style.display = textEditOpen ? 'flex' : 'none';
    }
    if (overlayRouteRow) {
      overlayRouteRow.style.display = routeEditOpen ? 'flex' : 'none';
    }
  }

  function hasEditableText(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = (el.tagName || '').toLowerCase();
    if (tag === 'img' || tag === 'svg' || tag === 'video' || tag === 'canvas' || tag === 'iframe' || tag === 'hr' || tag === 'br') {
      return false;
    }
    var st = getEditState(el);
    return readEditableText(el, st).length > 0;
  }

  function refreshRouteSelectOptions() {
    if (!overlayRouteSelect) return;
    overlayRouteSelect.innerHTML = '';
    var emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = '选择已有路由…';
    overlayRouteSelect.appendChild(emptyOpt);
    for (var i = 0; i < syncedRoutes.length; i++) {
      var r = syncedRoutes[i];
      if (!r || !r.path) continue;
      var opt = document.createElement('option');
      opt.value = r.path;
      opt.textContent = (r.label ? r.label + ' (' + r.path + ')' : r.path) + (r.isBlank ? ' [空白页]' : '');
      overlayRouteSelect.appendChild(opt);
    }
  }

  function openInlineRouteEditor() {
    if (!lockedEl || inspectorMode !== 'pick') return;
    var st = ensureEditState(lockedEl);
    routeEditOpen = true;
    textEditOpen = false;
    ensureOverlayElements();
    refreshRouteSelectOptions();
    var currentTarget = st.targetRoute || (lockedEl.getAttribute && lockedEl.getAttribute('href')) || '';
    if (overlayRouteInput) overlayRouteInput.value = currentTarget;
    if (overlayRouteSelect) overlayRouteSelect.value = currentTarget;
    showOverlayForElement(lockedEl);
    if (overlayRouteInput) {
      try {
        overlayRouteInput.focus();
      } catch (_) {}
    }
  }

  function applyRouteBinding(rawRoute) {
    if (!lockedEl) return;
    var clean = String(rawRoute || '').trim();
    if (!clean) return;
    var norm = normalizeRouteKey(clean);
    var st = ensureEditState(lockedEl);
    st.targetRoute = norm;
    lockedEl.setAttribute('data-daxe-target-route', norm);
    lockedEl.style.cursor = 'pointer';
    if (lockedEl.tagName && lockedEl.tagName.toLowerCase() === 'a') {
      lockedEl.setAttribute('href', norm.indexOf('/#/') === 0 ? norm.slice(1) : norm);
    }
    routeEditOpen = false;
    showOverlayForElement(lockedEl);
    emitVisualEditToHost();
  }

  function hideContextMenu() {
    if (overlayContextMenu) {
      overlayContextMenu.style.display = 'none';
    }
  }

  function openContextMenu(clientX, clientY, targetEl) {
    ensureOverlayElements();
    if (!overlayContextMenu || !targetEl) return;
    var canEditText = hasEditableText(targetEl);
    var st = ensureEditState(targetEl);
    overlayContextMenu.innerHTML = '';

    var items = [
      { id: 'annotate', label: '📌  添加批注', disabled: false },
      { id: 'resize', label: '⤢  调整大小 / 移动位置', disabled: false },
      { id: 'edit-text', label: canEditText ? '✎  修改文本' : '✎  修改文本（当前模块无文本）', disabled: !canEditText },
      { id: 'set-route', label: st.targetRoute ? ('↗  设置路由（当前：' + st.targetRoute + '）') : '↗  设置路由（点击跳转）', disabled: false },
      { id: 'sep' },
      { id: 'unlock', label: '✕  解除锁定', disabled: false }
    ];

    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (item.id === 'sep') {
        var sep = document.createElement('div');
        sep.setAttribute('data-daxe-studio-overlay', '1');
        sep.style.cssText = 'height:1px;background:rgba(148,163,184,0.22);margin:4px 0;';
        overlayContextMenu.appendChild(sep);
        continue;
      }
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-daxe-studio-overlay', '1');
      btn.setAttribute('data-daxe-menu-action', item.id);
      btn.disabled = Boolean(item.disabled);
      btn.textContent = item.label;
      btn.style.cssText = [
        'display:flex',
        'align-items:center',
        'width:100%',
        'text-align:left',
        'border:0',
        'background:transparent',
        'color:' + (item.disabled ? 'rgba(148,163,184,0.55)' : '#f8fafc'),
        'font:500 12px/1.4 system-ui,-apple-system,sans-serif',
        'padding:6px 10px',
        'border-radius:6px',
        'cursor:' + (item.disabled ? 'not-allowed' : 'pointer'),
        'white-space:nowrap'
      ].join(';');
      if (!item.disabled) {
        btn.addEventListener('mouseenter', function () {
          this.style.background = 'rgba(59,130,246,0.28)';
        });
        btn.addEventListener('mouseleave', function () {
          this.style.background = 'transparent';
        });
      }
      overlayContextMenu.appendChild(btn);
    }

    overlayContextMenu.style.display = 'flex';
    var menuW = overlayContextMenu.offsetWidth || 190;
    var menuH = overlayContextMenu.offsetHeight || 150;
    var left = Math.max(8, Math.min(window.innerWidth - menuW - 8, clientX));
    var top = Math.max(8, Math.min(window.innerHeight - menuH - 8, clientY));
    overlayContextMenu.style.left = left + 'px';
    overlayContextMenu.style.top = top + 'px';
    lastContextMenuOpenedAt = Date.now();
  }

  function openInlineTextEditor() {
    if (!lockedEl || inspectorMode !== 'pick') return;
    var st = ensureEditState(lockedEl);
    var curText = readEditableText(lockedEl, st);
    textEditBeforeOpen = curText;
    textEditOpen = true;
    ensureOverlayElements();
    if (overlayTextInput) {
      overlayTextInput.value = curText;
    }
    showOverlayForElement(lockedEl);
    if (overlayTextInput) {
      try {
        overlayTextInput.focus();
        overlayTextInput.select();
      } catch (_) {}
    }
  }

  function closeInlineTextEditor(revert) {
    if (!textEditOpen) return;
    if (revert && lockedEl) {
      var st = ensureEditState(lockedEl);
      writeEditableText(lockedEl, st, textEditBeforeOpen);
      st.editedText = textEditBeforeOpen === st.origText ? null : textEditBeforeOpen;
    }
    textEditOpen = false;
    if (lockedEl) {
      showOverlayForElement(lockedEl);
    }
  }

  function emitVisualEditToHost() {
    if (!lockedEl) return;
    var st = getEditState(lockedEl);
    if (!st || !hasVisualChanges(st)) return;
    var changes = {};
    if (st.dx !== 0 || st.dy !== 0) {
      changes.dx = st.dx;
      changes.dy = st.dy;
    }
    if (Math.abs(st.scale - 1) >= 0.005) {
      changes.scale = st.scale;
    }
    if (st.editedText !== null && st.editedText !== st.origText) {
      changes.originalText = truncate(st.origText, 4000);
      changes.newText = truncate(st.editedText, 4000);
    }
    if (st.targetRoute) {
      changes.targetRoute = truncate(st.targetRoute, 512);
    }
    emit('inspector:edit', {
      element: collectElementPayload(lockedEl),
      changes: changes
    });
  }

  function ensureOverlayElements() {
    if (!document.body) return null;
    if (!overlayBox) {
      overlayBox = document.createElement('div');
      overlayBox.setAttribute('data-daxe-studio-overlay', '1');
      overlayBox.setAttribute('data-daxe-inspector-box', '1');
      overlayBox.style.cssText = [
        'position:fixed',
        'pointer-events:none',
        'z-index:2147483646',
        'border:2px solid #2563eb',
        'background:rgba(37,99,235,0.12)',
        'border-radius:3px',
        'box-sizing:border-box',
        'transition:all 60ms ease-out',
        'display:none'
      ].join(';');

      // 4 个角缩放手柄（仅在 pick 锁定态显示）
      var corners = [
        { id: 'nw', css: 'left:-5px;top:-5px;cursor:nwse-resize;' },
        { id: 'ne', css: 'right:-5px;top:-5px;cursor:nesw-resize;' },
        { id: 'sw', css: 'left:-5px;bottom:-5px;cursor:nesw-resize;' },
        { id: 'se', css: 'right:-5px;bottom:-5px;cursor:nwse-resize;' }
      ];
      overlayHandles = [];
      for (var c = 0; c < corners.length; c++) {
        var handle = document.createElement('div');
        handle.setAttribute('data-daxe-studio-overlay', '1');
        handle.setAttribute('data-daxe-resize-handle', corners[c].id);
        handle.title = '拖动缩放元素大小';
        handle.style.cssText = [
          'position:absolute',
          'width:10px',
          'height:10px',
          'background:#ffffff',
          'border:2px solid #2563eb',
          'border-radius:2px',
          'box-sizing:border-box',
          'box-shadow:0 1px 3px rgba(15,23,42,0.35)',
          'display:none',
          corners[c].css
        ].join(';');
        overlayBox.appendChild(handle);
        overlayHandles.push(handle);
      }

      overlayBox.addEventListener('mousedown', function (e) {
        if (!lockedEl || inspectorMode !== 'pick' || e.button !== 0) return;
        hideContextMenu();
        e.preventDefault();
        e.stopPropagation();
        var handleCorner = e.target && e.target.getAttribute ? e.target.getAttribute('data-daxe-resize-handle') : null;
        var st = ensureEditState(lockedEl);
        var rect = lockedEl.getBoundingClientRect();
        overlayBox.style.transition = 'none';
        if (handleCorner) {
          var cx = rect.left + rect.width / 2;
          var cy = rect.top + rect.height / 2;
          var startDist = Math.max(12, Math.sqrt(Math.pow(e.clientX - cx, 2) + Math.pow(e.clientY - cy, 2)));
          activeDrag = {
            kind: 'resize',
            corner: handleCorner,
            cx: cx,
            cy: cy,
            startDist: startDist,
            startScale: st.scale
          };
        } else {
          activeDrag = {
            kind: 'move',
            startX: e.clientX,
            startY: e.clientY,
            startDx: st.dx,
            startDy: st.dy
          };
        }
      });

      overlayBox.addEventListener('dblclick', function (e) {
        if (!lockedEl || inspectorMode !== 'pick') return;
        e.preventDefault();
        e.stopPropagation();
        openInlineTextEditor();
      });

      document.body.appendChild(overlayBox);
    }
    if (!overlayLabel) {
      overlayLabel = document.createElement('div');
      overlayLabel.setAttribute('data-daxe-studio-overlay', '1');
      overlayLabel.setAttribute('data-daxe-inspector-label', '1');
      overlayLabel.style.cssText = [
        'position:fixed',
        'pointer-events:none',
        'z-index:2147483647',
        'background:#1d4ed8',
        'color:#ffffff',
        'font:600 11px/1.35 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace',
        'padding:2px 6px',
        'border-radius:4px',
        'box-shadow:0 2px 8px rgba(15,23,42,0.28)',
        'white-space:nowrap',
        'max-width:calc(100vw - 16px)',
        'box-sizing:border-box',
        'overflow:hidden',
        'text-overflow:ellipsis',
        'display:none'
      ].join(';');
      document.body.appendChild(overlayLabel);
    }
    if (!overlayToolbar) {
      overlayToolbar = document.createElement('div');
      overlayToolbar.setAttribute('data-daxe-studio-overlay', '1');
      overlayToolbar.setAttribute('data-daxe-inspector-toolbar', '1');
      overlayToolbar.style.cssText = [
        'position:fixed',
        'pointer-events:auto',
        'z-index:2147483647',
        'background:rgba(15,23,42,0.94)',
        'color:#f8fafc',
        'border:1px solid rgba(255,255,255,0.14)',
        'border-radius:8px',
        'padding:5px 6px',
        'box-shadow:0 8px 24px rgba(15,23,42,0.34)',
        'display:none',
        'flex-direction:column',
        'gap:5px',
        'max-width:calc(100vw - 12px)',
        'box-sizing:border-box',
        'font:500 11px/1.2 system-ui,-apple-system,sans-serif'
      ].join(';');

      var actionRow = document.createElement('div');
      actionRow.setAttribute('data-daxe-studio-overlay', '1');
      actionRow.style.cssText = 'display:flex;align-items:center;gap:4px;flex-wrap:wrap;';

      var btnMinus = makeToolbarButton('−', 'scale-down', '缩小 10%', false);
      overlayScaleReadout = document.createElement('span');
      overlayScaleReadout.setAttribute('data-daxe-studio-overlay', '1');
      overlayScaleReadout.setAttribute('data-daxe-edit-scale', '1');
      overlayScaleReadout.textContent = '100%';
      overlayScaleReadout.style.cssText = 'min-width:36px;text-align:center;font:600 11px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#e2e8f0;padding:0 2px;white-space:nowrap;';
      var btnPlus = makeToolbarButton('+', 'scale-up', '放大 10%', false);
      var btnText = makeToolbarButton('改文本', 'edit-text', '修改当前元素文本内容（也可双击框选区）', false);
      var btnRoute = makeToolbarButton('设路由', 'set-route', '设置点击此模块后跳转的目标页面路由', false);
      overlayResetBtn = makeToolbarButton('还原', 'reset', '还原该元素的移动、缩放、文本与路由修改', false);
      overlayApplyBtn = makeToolbarButton('发给AI', 'apply-ai', '将当前可视化修改同步给左侧 AI 写入源码', true);
      var btnUnlock = makeToolbarButton('解锁', 'unlock', '解除锁定', false);

      actionRow.appendChild(btnMinus);
      actionRow.appendChild(overlayScaleReadout);
      actionRow.appendChild(btnPlus);
      actionRow.appendChild(btnText);
      actionRow.appendChild(btnRoute);
      actionRow.appendChild(overlayResetBtn);
      actionRow.appendChild(overlayApplyBtn);
      actionRow.appendChild(btnUnlock);

      overlayTextRow = document.createElement('div');
      overlayTextRow.setAttribute('data-daxe-studio-overlay', '1');
      overlayTextRow.style.cssText = 'display:none;align-items:center;gap:4px;padding-top:4px;border-top:1px solid rgba(255,255,255,0.12);';

      overlayTextInput = document.createElement('input');
      overlayTextInput.type = 'text';
      overlayTextInput.setAttribute('data-daxe-studio-overlay', '1');
      overlayTextInput.setAttribute('data-daxe-edit-text-input', '1');
      overlayTextInput.placeholder = '输入新的文本内容...';
      overlayTextInput.style.cssText = [
        'flex:1',
        'min-width:140px',
        'height:24px',
        'padding:0 7px',
        'border-radius:5px',
        'border:1px solid rgba(148,163,184,0.45)',
        'background:rgba(30,41,59,0.95)',
        'color:#ffffff',
        'font:500 12px/1 system-ui,-apple-system,sans-serif',
        'outline:none',
        'box-sizing:border-box'
      ].join(';');

      var btnTextOk = makeToolbarButton('确定', 'text-confirm', '确认文本修改', true);
      var btnTextCancel = makeToolbarButton('取消', 'text-cancel', '取消文本修改', false);

      overlayTextRow.appendChild(overlayTextInput);
      overlayTextRow.appendChild(btnTextOk);
      overlayTextRow.appendChild(btnTextCancel);

      overlayRouteRow = document.createElement('div');
      overlayRouteRow.setAttribute('data-daxe-studio-overlay', '1');
      overlayRouteRow.style.cssText = 'display:none;align-items:center;gap:4px;flex-wrap:wrap;padding-top:4px;border-top:1px solid rgba(255,255,255,0.12);';

      overlayRouteSelect = document.createElement('select');
      overlayRouteSelect.setAttribute('data-daxe-studio-overlay', '1');
      overlayRouteSelect.setAttribute('data-daxe-edit-route-select', '1');
      overlayRouteSelect.style.cssText = [
        'height:24px',
        'padding:0 6px',
        'border-radius:5px',
        'border:1px solid rgba(148,163,184,0.45)',
        'background:rgba(30,41,59,0.95)',
        'color:#ffffff',
        'font:500 11px/1 system-ui,-apple-system,sans-serif',
        'max-width:170px'
      ].join(';');
      overlayRouteSelect.addEventListener('change', function () {
        if (overlayRouteSelect.value && overlayRouteInput) {
          overlayRouteInput.value = overlayRouteSelect.value;
        }
      });

      overlayRouteInput = document.createElement('input');
      overlayRouteInput.type = 'text';
      overlayRouteInput.setAttribute('data-daxe-studio-overlay', '1');
      overlayRouteInput.setAttribute('data-daxe-edit-route-input', '1');
      overlayRouteInput.placeholder = '目标路由，如 /#/login 或 /about';
      overlayRouteInput.style.cssText = [
        'flex:1',
        'min-width:130px',
        'height:24px',
        'padding:0 7px',
        'border-radius:5px',
        'border:1px solid rgba(148,163,184,0.45)',
        'background:rgba(30,41,59,0.95)',
        'color:#ffffff',
        'font:500 11.5px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace',
        'outline:none',
        'box-sizing:border-box'
      ].join(';');
      overlayRouteInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          applyRouteBinding(overlayRouteInput.value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          routeEditOpen = false;
          if (lockedEl) showOverlayForElement(lockedEl);
        }
      });

      var btnRouteOk = makeToolbarButton('绑定跳转', 'route-confirm', '绑定点击跳转路由并同步源码', true);
      var btnRouteCancel = makeToolbarButton('取消', 'route-cancel', '取消设置路由', false);

      overlayRouteRow.appendChild(overlayRouteSelect);
      overlayRouteRow.appendChild(overlayRouteInput);
      overlayRouteRow.appendChild(btnRouteOk);
      overlayRouteRow.appendChild(btnRouteCancel);

      overlayToolbar.appendChild(actionRow);
      overlayToolbar.appendChild(overlayTextRow);
      overlayToolbar.appendChild(overlayRouteRow);

      overlayTextInput.addEventListener('input', function () {
        if (!lockedEl) return;
        var st = ensureEditState(lockedEl);
        var val = overlayTextInput.value;
        writeEditableText(lockedEl, st, val);
        st.editedText = val === st.origText ? null : val;
        updateToolbarState(lockedEl);
        showOverlayForElement(lockedEl);
      });

      overlayTextInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          closeInlineTextEditor(false);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeInlineTextEditor(true);
        }
      });

      overlayToolbar.addEventListener('click', function (e) {
        e.stopPropagation();
        var btn = e.target && e.target.closest ? e.target.closest('[data-daxe-edit-action]') : null;
        if (!btn) return;
        var action = btn.getAttribute('data-daxe-edit-action');
        if (!lockedEl && action !== 'unlock') return;
        if (action === 'scale-up' || action === 'scale-down') {
          var st = ensureEditState(lockedEl);
          var delta = action === 'scale-up' ? 0.1 : -0.1;
          st.scale = Math.max(0.25, Math.min(3.0, Math.round((st.scale + delta) * 100) / 100));
          applyVisualTransform(lockedEl, st);
          showOverlayForElement(lockedEl);
        } else if (action === 'edit-text') {
          routeEditOpen = false;
          if (textEditOpen) {
            closeInlineTextEditor(false);
          } else {
            openInlineTextEditor();
          }
        } else if (action === 'set-route') {
          textEditOpen = false;
          if (routeEditOpen) {
            routeEditOpen = false;
            if (lockedEl) showOverlayForElement(lockedEl);
          } else {
            openInlineRouteEditor();
          }
        } else if (action === 'route-confirm') {
          applyRouteBinding(overlayRouteInput ? overlayRouteInput.value : '');
        } else if (action === 'route-cancel') {
          routeEditOpen = false;
          if (lockedEl) showOverlayForElement(lockedEl);
        } else if (action === 'text-confirm') {
          closeInlineTextEditor(false);
        } else if (action === 'text-cancel') {
          closeInlineTextEditor(true);
        } else if (action === 'reset') {
          resetElementEdits(lockedEl);
        } else if (action === 'apply-ai') {
          emitVisualEditToHost();
        } else if (action === 'unlock') {
          unlockSelection();
        }
      });

      document.body.appendChild(overlayToolbar);
    }
    if (!overlayContextMenu) {
      overlayContextMenu = document.createElement('div');
      overlayContextMenu.setAttribute('data-daxe-studio-overlay', '1');
      overlayContextMenu.setAttribute('data-daxe-context-menu', '1');
      overlayContextMenu.style.cssText = [
        'position:fixed',
        'z-index:2147483647',
        'min-width:176px',
        'padding:5px',
        'border-radius:9px',
        'background:rgba(15,23,42,0.96)',
        'border:1px solid rgba(255,255,255,0.14)',
        'box-shadow:0 12px 32px rgba(15,23,42,0.42)',
        'display:none',
        'flex-direction:column',
        'gap:2px',
        'pointer-events:auto',
        'box-sizing:border-box'
      ].join(';');
      overlayContextMenu.addEventListener('click', function (e) {
        e.stopPropagation();
        var btn = e.target && e.target.closest ? e.target.closest('[data-daxe-menu-action]') : null;
        if (!btn || btn.disabled) return;
        var action = btn.getAttribute('data-daxe-menu-action');
        hideContextMenu();
        if (action === 'annotate') {
          if (lockedEl) {
            emit('inspector:select', {
              element: collectElementPayload(lockedEl),
              mode: 'annotate'
            });
          }
        } else if (action === 'resize') {
          textEditOpen = false;
          routeEditOpen = false;
          if (lockedEl) showOverlayForElement(lockedEl);
        } else if (action === 'edit-text') {
          openInlineTextEditor();
        } else if (action === 'set-route') {
          openInlineRouteEditor();
        } else if (action === 'unlock') {
          unlockSelection();
          emit('inspector:hover', { element: null });
        }
      });
      document.body.appendChild(overlayContextMenu);
    }
    return { box: overlayBox, label: overlayLabel, toolbar: overlayToolbar };
  }

  function hideOverlay() {
    hideContextMenu();
    if (overlayBox) {
      overlayBox.style.display = 'none';
      overlayBox.style.pointerEvents = 'none';
      overlayBox.style.cursor = '';
    }
    if (overlayLabel) overlayLabel.style.display = 'none';
    if (overlayToolbar) overlayToolbar.style.display = 'none';
    for (var i = 0; i < overlayHandles.length; i++) {
      overlayHandles[i].style.display = 'none';
    }
  }

  function unlockSelection() {
    lockedEl = null;
    hoveredEl = null;
    activeDrag = null;
    textEditOpen = false;
    routeEditOpen = false;
    hideOverlay();
    if (overlayBox) {
      overlayBox.style.transition = 'all 60ms ease-out';
    }
    if (inspectorMode !== 'off' && document.documentElement) {
      document.documentElement.style.cursor = 'crosshair';
    }
  }

  function cssEscapeIdent(str) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(str);
    }
    return String(str).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
  }

  function buildElementPath(el) {
    if (!el || el.nodeType !== 1) return 'body';
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && depth < 12) {
      var tag = (cur.tagName || 'div').toLowerCase();
      if (tag === 'html') {
        parts.unshift('html');
        break;
      }
      if (cur.id) {
        parts.unshift(tag + '#' + cssEscapeIdent(cur.id));
        break;
      }
      var seg = tag;
      var clsList = [];
      if (typeof cur.className === 'string' && cur.className.trim()) {
        clsList = cur.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2);
      }
      if (clsList.length > 0) {
        seg += '.' + clsList.map(cssEscapeIdent).join('.');
      }
      var parent = cur.parentElement;
      if (parent) {
        var sameTagSiblings = [];
        for (var i = 0; i < parent.children.length; i++) {
          if (parent.children[i].tagName === cur.tagName) {
            sameTagSiblings.push(parent.children[i]);
          }
        }
        if (sameTagSiblings.length > 1) {
          var idx = sameTagSiblings.indexOf(cur) + 1;
          seg += ':nth-of-type(' + idx + ')';
        }
      }
      parts.unshift(seg);
      if (tag === 'body') break;
      cur = parent;
      depth += 1;
    }
    return truncate(parts.join(' > ') || 'body', 2000);
  }

  function parseDaxeLoc(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    var trimmed = raw.trim();
    var m = /^(.+):(\\d+):(\\d+)$/.exec(trimmed);
    if (!m) {
      var m2 = /^(.+):(\\d+)$/.exec(trimmed);
      if (!m2) return null;
      return {
        file: truncate(m2[1], 512),
        line: Math.max(1, parseInt(m2[2], 10) || 1)
      };
    }
    return {
      file: truncate(m[1], 512),
      line: Math.max(1, parseInt(m[2], 10) || 1),
      column: Math.max(1, parseInt(m[3], 10) || 1)
    };
  }

  function extractReactFiberComponentStack(el) {
    var stack = [];
    try {
      var fiber = null;
      var curEl = el;
      var hops = 0;
      while (curEl && curEl.nodeType === 1 && hops < 10 && !fiber) {
        var keys = Object.keys(curEl);
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i];
          if (k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0) {
            fiber = curEl[k];
            break;
          }
        }
        curEl = curEl.parentElement;
        hops += 1;
      }
      var seen = {};
      var node = fiber;
      var guard = 0;
      while (node && guard < 80 && stack.length < 24) {
        var type = node.type;
        var name = null;
        if (typeof type === 'function') {
          name = type.displayName || type.name || null;
        } else if (type && typeof type === 'object') {
          name =
            type.displayName ||
            (type.render && (type.render.displayName || type.render.name)) ||
            (type.type && (type.type.displayName || type.type.name)) ||
            null;
        }
        if (name && /^[A-Z]/.test(name) && !seen[name]) {
          seen[name] = true;
          stack.push(truncate(name, 200));
        }
        node = node.return;
        guard += 1;
      }
    } catch (_) {}
    return stack;
  }

  function findAstSourceInfo(el) {
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && depth < 16) {
      var locRaw = cur.getAttribute ? cur.getAttribute('data-daxe-loc') : null;
      var compRaw = cur.getAttribute ? cur.getAttribute('data-daxe-comp') : null;
      if (locRaw) {
        var parsed = parseDaxeLoc(locRaw);
        if (parsed) {
          return {
            file: parsed.file,
            line: parsed.line,
            column: parsed.column,
            componentName: compRaw ? truncate(compRaw.trim(), 200) : undefined
          };
        }
      }
      cur = cur.parentElement;
      depth += 1;
    }
    return null;
  }

  function collectComputedStyle(el) {
    var result = {};
    try {
      var cs = window.getComputedStyle(el);
      if (!cs) return result;
      for (var i = 0; i < HIGH_VALUE_STYLE_PROPS.length; i++) {
        var prop = HIGH_VALUE_STYLE_PROPS[i];
        var val = cs[prop];
        if (typeof val === 'string' && val && val !== 'none' && val !== 'normal' && val !== 'auto' && val !== '0px') {
          result[prop] = truncate(val, 512);
        }
      }
    } catch (_) {}
    return result;
  }

  function collectElementPayload(el) {
    var rect = el.getBoundingClientRect();
    var dpr = Number(window.devicePixelRatio);
    if (!isFinite(dpr) || dpr <= 0 || dpr > 8) dpr = 1;
    var vw = Math.max(1, Number(window.innerWidth) || 1);
    var vh = Math.max(1, Number(window.innerHeight) || 1);
    var tagName = (el.tagName || 'div').toLowerCase();
    var classNames = [];
    if (typeof el.className === 'string' && el.className.trim()) {
      classNames = el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 50).map(function (c) {
        return truncate(c, 256);
      });
    }
    var rawText = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    var attrs = {};
    for (var i = 0; i < SAFE_ATTR_NAMES.length; i++) {
      var attrName = SAFE_ATTR_NAMES[i];
      var attrVal = el.getAttribute ? el.getAttribute(attrName) : null;
      if (typeof attrVal === 'string' && attrVal.length > 0) {
        attrs[attrName] = truncate(attrVal, 1000);
      }
    }

    var astInfo = findAstSourceInfo(el);
    var componentStack = extractReactFiberComponentStack(el);
    var componentName = (astInfo && astInfo.componentName) || (componentStack.length > 0 ? componentStack[0] : undefined);
    if (componentName && componentStack.indexOf(componentName) === -1) {
      componentStack.unshift(componentName);
    }

    var source = undefined;
    if (astInfo) {
      source = {
        file: astInfo.file,
        line: astInfo.line,
        column: astInfo.column,
        componentName: componentName,
        framework: componentStack.length > 0 || /\\.[jt]sx$/i.test(astInfo.file) ? 'react' : 'unknown',
        resolution: 'ast'
      };
    }

    var payload = {
      elementPath: buildElementPath(el),
      tagName: truncate(tagName, 64),
      classNames: classNames,
      componentStack: componentStack,
      computedStyle: collectComputedStyle(el),
      boundingBox: {
        x: Math.round(rect.left * 100) / 100,
        y: Math.round(rect.top * 100) / 100,
        width: Math.max(0, Math.round(rect.width * 100) / 100),
        height: Math.max(0, Math.round(rect.height * 100) / 100),
        devicePixelRatio: dpr,
        viewportWidth: vw,
        viewportHeight: vh
      },
      route: currentRoute(),
      url: truncate(location.href, 2048),
      capturedAt: nowIso()
    };
    if (el.id) payload.id = truncate(el.id, 256);
    if (rawText) payload.textPreview = truncate(rawText, 500);
    if (Object.keys(attrs).length > 0) payload.attributes = attrs;
    if (componentName) payload.componentName = componentName;
    if (source) payload.source = source;
    return payload;
  }

  function showOverlayForElement(el, toneColor) {
    if (!el || el.nodeType !== 1 || isOverlayElement(el)) {
      hideOverlay();
      return;
    }
    var ui = ensureOverlayElements();
    if (!ui) return;
    var rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) {
      hideOverlay();
      return;
    }
    var isLocked = lockedEl === el;
    var isPickLocked = isLocked && inspectorMode === 'pick';
    var color = toneColor || (inspectorMode === 'annotate' ? '#d97706' : '#2563eb');
    var fill = inspectorMode === 'annotate'
      ? (isLocked ? 'rgba(217,119,6,0.18)' : 'rgba(217,119,6,0.14)')
      : (isLocked ? 'rgba(37,99,235,0.15)' : 'rgba(37,99,235,0.12)');
    ui.box.style.borderColor = color;
    ui.box.style.background = fill;
    ui.box.style.left = rect.left + 'px';
    ui.box.style.top = rect.top + 'px';
    ui.box.style.width = rect.width + 'px';
    ui.box.style.height = rect.height + 'px';
    ui.box.style.pointerEvents = isPickLocked ? 'auto' : 'none';
    ui.box.style.cursor = isPickLocked ? 'move' : '';
    ui.box.style.boxShadow = isLocked ? '0 0 0 1px rgba(255,255,255,0.9), 0 4px 14px rgba(15,23,42,0.2)' : 'none';
    ui.box.style.display = 'block';
    for (var h = 0; h < overlayHandles.length; h++) {
      overlayHandles[h].style.display = isPickLocked ? 'block' : 'none';
    }

    var astInfo = findAstSourceInfo(el);
    var compStack = extractReactFiberComponentStack(el);
    var compLabel = (astInfo && astInfo.componentName) || compStack[0] || ('<' + (el.tagName || 'el').toLowerCase() + '>');
    var locLabel = astInfo ? (astInfo.file + ':' + astInfo.line) : buildElementPath(el);
    ui.label.textContent = (isLocked ? '已锁定 · ' : '') + compLabel + ' · ' + locLabel + (isLocked ? '（右键解锁）' : '');
    ui.label.style.background = color;
    ui.label.style.display = 'block';
    var measuredLabelW = ui.label.offsetWidth || 160;
    var labelTop = rect.top >= 26 ? rect.top - 24 : Math.min(window.innerHeight - 24, rect.bottom + 4);
    var labelLeft = Math.max(4, Math.min(window.innerWidth - measuredLabelW - 8, rect.left));
    ui.label.style.top = Math.max(4, labelTop) + 'px';
    ui.label.style.left = labelLeft + 'px';

    if (ui.toolbar) {
      if (isPickLocked) {
        updateToolbarState(el);
        ui.toolbar.style.display = 'flex';
        var tbW = ui.toolbar.offsetWidth || 280;
        var tbH = ui.toolbar.offsetHeight || 36;
        var nearBottom = rect.bottom > window.innerHeight - tbH - 28;
        var tbTop = nearBottom ? 10 : Math.max(10, window.innerHeight - tbH - 12);
        var tbLeft = Math.max(6, Math.round((window.innerWidth - tbW) / 2));
        ui.toolbar.style.top = tbTop + 'px';
        ui.toolbar.style.left = tbLeft + 'px';
      } else {
        ui.toolbar.style.display = 'none';
      }
    }
  }

  function renderAnnotationPins() {
    if (!document.body) return;
    if (!pinsContainer) {
      pinsContainer = document.createElement('div');
      pinsContainer.setAttribute('data-daxe-studio-overlay', '1');
      pinsContainer.setAttribute('data-daxe-annotation-pins', '1');
      pinsContainer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483645;';
      document.body.appendChild(pinsContainer);
    }
    pinsContainer.innerHTML = '';
    if (!Array.isArray(syncedAnnotations) || syncedAnnotations.length === 0) return;

    var statusColors = {
      pending: '#d97706',
      in_progress: '#2563eb',
      resolved: '#16a34a',
      dismissed: '#64748b'
    };

    for (var i = 0; i < syncedAnnotations.length; i++) {
      var ann = syncedAnnotations[i];
      if (!ann || typeof ann.selector !== 'string') continue;
      if (ann.status === 'dismissed') continue;
      var targetEl = null;
      try {
        targetEl = document.querySelector(ann.selector);
      } catch (_) {}
      if (!targetEl) continue;
      var rect = targetEl.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      var pin = document.createElement('div');
      pin.setAttribute('data-daxe-studio-overlay', '1');
      pin.setAttribute('data-daxe-annotation-pin', ann.id || String(i + 1));
      pin.textContent = String(ann.index || i + 1);
      var bg = statusColors[ann.status] || '#d97706';
      pin.style.cssText = [
        'position:fixed',
        'left:' + Math.max(2, Math.min(window.innerWidth - 22, rect.right - 10)) + 'px',
        'top:' + Math.max(2, Math.min(window.innerHeight - 22, rect.top - 10)) + 'px',
        'width:20px',
        'height:20px',
        'border-radius:999px',
        'background:' + bg,
        'color:#fff',
        'font:700 11px/20px system-ui,sans-serif',
        'text-align:center',
        'box-shadow:0 2px 6px rgba(15,23,42,0.32)',
        'border:2px solid #fff',
        'pointer-events:none'
      ].join(';');
      pinsContainer.appendChild(pin);
    }
  }

  function setInspectorMode(nextMode) {
    if (nextMode !== 'off' && nextMode !== 'pick' && nextMode !== 'annotate') return;
    if (inspectorMode === nextMode) return;
    inspectorMode = nextMode;
    unlockSelection();
    if (inspectorMode === 'off') {
      if (document.documentElement) {
        document.documentElement.style.cursor = '';
      }
      emit('inspector:hover', { element: null });
    } else if (document.documentElement) {
      document.documentElement.style.cursor = 'crosshair';
    }
  }

  window.addEventListener('mousemove', function (event) {
    if (activeDrag && lockedEl) {
      var st = ensureEditState(lockedEl);
      if (activeDrag.kind === 'move') {
        st.dx = Math.round(activeDrag.startDx + (event.clientX - activeDrag.startX));
        st.dy = Math.round(activeDrag.startDy + (event.clientY - activeDrag.startY));
      } else if (activeDrag.kind === 'resize') {
        var curDist = Math.max(6, Math.sqrt(Math.pow(event.clientX - activeDrag.cx, 2) + Math.pow(event.clientY - activeDrag.cy, 2)));
        var ratio = curDist / activeDrag.startDist;
        st.scale = Math.max(0.25, Math.min(3.0, Math.round(activeDrag.startScale * ratio * 100) / 100));
      }
      applyVisualTransform(lockedEl, st);
      showOverlayForElement(lockedEl);
      return;
    }
  }, true);

  window.addEventListener('mouseup', function () {
    if (activeDrag) {
      activeDrag = null;
      if (overlayBox) overlayBox.style.transition = 'all 60ms ease-out';
      if (lockedEl) showOverlayForElement(lockedEl);
    }
  }, true);

  document.addEventListener('mousemove', function (event) {
    if (inspectorMode === 'off' || lockedEl || activeDrag) return;
    var target = event.target;
    if (!target || target.nodeType !== 1 || isOverlayElement(target)) return;
    if (target === hoveredEl) return;
    hoveredEl = target;
    showOverlayForElement(target);
    if (!hoverRafId) {
      hoverRafId = window.requestAnimationFrame(function () {
        hoverRafId = 0;
        if (inspectorMode === 'off' || lockedEl || !hoveredEl) return;
        emit('inspector:hover', { element: collectElementPayload(hoveredEl) });
      });
    }
  }, true);

  document.addEventListener('click', function (event) {
    var target = event.target;
    if (overlayContextMenu && overlayContextMenu.style.display !== 'none') {
      if (event.button === 2 || Date.now() - lastContextMenuOpenedAt < 120) {
        return;
      }
      if (!target || !overlayContextMenu.contains(target)) {
        hideContextMenu();
        if (inspectorMode !== 'off') {
          event.preventDefault();
          event.stopPropagation();
          if (typeof event.stopImmediatePropagation === 'function') {
            event.stopImmediatePropagation();
          }
          return;
        }
      }
    }
    if (inspectorMode === 'off') {
      // 浏览模式下，点击已通过「设置路由」绑定的模块时直接跳转到目标页面
      var cur = target;
      while (cur && cur.nodeType === 1) {
        var boundRoute = cur.getAttribute && cur.getAttribute('data-daxe-target-route');
        if (boundRoute) {
          event.preventDefault();
          event.stopPropagation();
          navigatePreviewToRoute(boundRoute, false);
          return;
        }
        cur = cur.parentElement;
      }
      return;
    }
    if (!target || target.nodeType !== 1 || isOverlayElement(target)) return;
    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') {
      event.stopImmediatePropagation();
    }
    lockedEl = target;
    hoveredEl = target;
    textEditOpen = false;
    routeEditOpen = false;
    if (inspectorMode === 'pick') {
      ensureEditState(target);
    }
    var payload = collectElementPayload(target);
    showOverlayForElement(target);
    emit('inspector:select', {
      element: payload,
      mode: inspectorMode
    });
  }, true);

  document.addEventListener('contextmenu', function (event) {
    if (inspectorMode === 'off') return;
    var target = event.target;
    if (inspectorMode === 'pick') {
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === 'function') {
        event.stopImmediatePropagation();
      }
      // 右键点在右键菜单本身或浮动工具栏上 → 阻止默认菜单且不关闭菜单/解锁
      if (overlayContextMenu && target && overlayContextMenu.contains(target)) {
        return;
      }
      if (overlayToolbar && target && overlayToolbar.contains(target)) {
        return;
      }
      // 右键点在锁定框上 → 打开当前锁定元素的编辑菜单
      if (lockedEl && target && overlayBox && overlayBox.contains(target)) {
        openContextMenu(event.clientX, event.clientY, lockedEl);
        return;
      }
      // 右键点在页面具体模块上（非 html/body 空白背景）→ 锁定并弹出右键菜单（不向输入框注入元素）
      var tag = target && target.tagName ? target.tagName.toLowerCase() : '';
      if (target && target.nodeType === 1 && !isOverlayElement(target) && tag !== 'html' && tag !== 'body') {
        lockedEl = target;
        hoveredEl = target;
        textEditOpen = false;
        routeEditOpen = false;
        ensureEditState(target);
        showOverlayForElement(target);
        openContextMenu(event.clientX, event.clientY, target);
        return;
      }
      // 右键点在空白背景上 → 解除锁定
      if (lockedEl) {
        unlockSelection();
        emit('inspector:hover', { element: null });
      }
      return;
    }
    if (lockedEl) {
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === 'function') {
        event.stopImmediatePropagation();
      }
      unlockSelection();
      emit('inspector:hover', { element: null });
    }
  }, true);

  document.addEventListener('keydown', function (event) {
    if (inspectorMode !== 'off' && event.key === 'Escape') {
      if (overlayContextMenu && overlayContextMenu.style.display !== 'none') {
        event.preventDefault();
        hideContextMenu();
        return;
      }
      if (routeEditOpen) {
        event.preventDefault();
        routeEditOpen = false;
        if (lockedEl) showOverlayForElement(lockedEl);
        return;
      }
      if (textEditOpen) {
        event.preventDefault();
        closeInlineTextEditor(true);
        return;
      }
      if (lockedEl) {
        event.preventDefault();
        unlockSelection();
        emit('inspector:hover', { element: null });
        return;
      }
      setInspectorMode('off');
    }
  }, true);

  window.addEventListener('scroll', function () {
    var activeEl = lockedEl || hoveredEl;
    if (inspectorMode !== 'off' && activeEl) {
      showOverlayForElement(activeEl);
    }
    if (syncedAnnotations.length > 0) {
      renderAnnotationPins();
    }
  }, true);

  window.addEventListener('resize', function () {
    var activeEl = lockedEl || hoveredEl;
    if (inspectorMode !== 'off' && activeEl) {
      showOverlayForElement(activeEl);
    }
    if (syncedAnnotations.length > 0) {
      renderAnnotationPins();
    }
  });

  // 9. 接收 Host → Preview 指令（严格校验 channel 与 nonce）
  window.addEventListener('message', function (event) {
    var data = event ? event.data : null;
    if (!data || typeof data !== 'object') return;
    if (data.channel !== CHANNEL || data.nonce !== NONCE) return;
    if (data.type === 'host:ping') {
      emit('bridge:pong', { timestamp: Date.now() });
    } else if (data.type === 'inspector:set-mode' && data.payload && typeof data.payload.mode === 'string') {
      setInspectorMode(data.payload.mode);
    } else if (data.type === 'inspector:unlock') {
      unlockSelection();
      emit('inspector:hover', { element: null });
    } else if (data.type === 'inspector:highlight' && data.payload) {
      if (highlightTimer) {
        clearTimeout(highlightTimer);
        highlightTimer = null;
      }
      if (data.payload.clear) {
        hideOverlay();
      } else if (typeof data.payload.selector === 'string' && data.payload.selector.trim()) {
        try {
          var found = document.querySelector(data.payload.selector);
          if (found) {
            if (typeof found.scrollIntoView === 'function') {
              found.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
            }
            showOverlayForElement(found, '#2563eb');
            highlightTimer = setTimeout(function () {
              if (inspectorMode === 'off') hideOverlay();
            }, 2200);
          }
        } catch (_) {}
      }
    } else if (data.type === 'inspector:sync-annotations' && data.payload && Array.isArray(data.payload.annotations)) {
      syncedAnnotations = data.payload.annotations;
      renderAnnotationPins();
    } else if (data.type === 'inspector:sync-routes' && data.payload && Array.isArray(data.payload.routes)) {
      syncedRoutes = data.payload.routes;
      refreshRouteSelectOptions();
      syncBlankPageOverlay();
    } else if (data.type === 'preview:reload') {
      location.reload();
    } else if (data.type === 'preview:navigate' && data.payload && typeof data.payload.route === 'string') {
      navigatePreviewToRoute(data.payload.route, Boolean(data.payload.replace));
    } else if (data.type === 'preview:set-theme' && data.payload && typeof data.payload.theme === 'string') {
      try {
        document.documentElement.dataset.daxeTheme = data.payload.theme;
      } catch (_) {}
    }
  });
})();
`;
}
