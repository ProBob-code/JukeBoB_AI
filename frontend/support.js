/*
 * support.js · JukeBoBs design-component runtime
 *
 * Renders the prototype's .dc.html files (exported from Claude Design) unchanged in a normal
 * browser, so the live UI is pixel-for-pixel the prototype.
 *
 * A .dc.html file is:
 *   <x-dc> <helmet>…head tags…</helmet> …template… </x-dc>
 *   <script type="text/x-dc" data-dc-script data-props='{…}'> class Component extends DCLogic {…} </script>
 *
 * Template language:
 *   {{path}}                         value from renderVals() (or a loop variable), in text or attributes
 *   onClick="{{fn}}", onChange=…     event handlers (React-style names)
 *   ref="{{fn}}"                     callback ref, called with the element
 *   <sc-if value="{{x}}">            render children when x is truthy
 *   <sc-for list="{{xs}}" as="x">    repeat children for each item
 *   <dc-import name="App" k="v">     render another component (App.dc.html) with props
 *   hint-* attributes                editor-only, ignored
 *
 * DCLogic mirrors a React class component: props, state, setState, renderVals(),
 * componentDidMount(), componentWillUnmount(). `_root` is the component's first element.
 */
(function () {
  'use strict';

  // ------------------------------------------------------------------ scrollbars
  // One branded scrollbar for every page: ink track, pink-to-purple thumb that turns yellow on hover.
  (function () {
    var st = document.createElement('style');
    st.textContent =
      '::-webkit-scrollbar{width:12px;height:12px}' +
      '::-webkit-scrollbar-track{background:#111010}' +
      '::-webkit-scrollbar-thumb{background:linear-gradient(180deg,#FF2E88,#7A3CFF);border:3px solid #111010;border-radius:999px;min-height:48px}' +
      '::-webkit-scrollbar-thumb:hover{background:linear-gradient(180deg,#FFDE59,#FF2E88)}' +
      '::-webkit-scrollbar-thumb:active{background:#FFDE59}' +
      '::-webkit-scrollbar-corner{background:#111010}' +
      '::-webkit-scrollbar-button{display:none;width:0;height:0}' +
      // Firefox has no ::-webkit-scrollbar: use its standard properties instead
      '@supports not selector(::-webkit-scrollbar){html,body,*{scrollbar-color:#FF2E88 #111010;scrollbar-width:thin}}';
    (document.head || document.documentElement).appendChild(st);
  })();

  // ------------------------------------------------------------------ assets
  // Claude Design serves images as /_blob/<hash>. The same files live in frontend/_blob/.
  var PATCH = 'e77aeb3704217276da5f3b3a804391d5'; // torn yellow brick-wall patch the hero sprays onto
  var BASE = (function () {
    var s = document.currentScript && document.currentScript.src;
    return s ? s.slice(0, s.lastIndexOf('/') + 1) : '';
  })();
  function fixBlobs(src) {
    return src
      .replace(/\/_blob\/([a-f0-9]{32})/g, function (m, h) { return BASE + '_blob/' + h; })
      // Claude Design fills this placeholder with the hero patch image at export time.
      .replace(/'__PATCH__'/g, "'" + BASE + '_blob/' + PATCH + "'");
  }

  // iPhone/iPad Safari: 100vh is the height *without* the address bar, so a full-height app
  // hides its bottom nav behind the toolbar. Repeat each 100vh rule with 100dvh (the visible
  // height); browsers without dvh ignore the second declaration and keep the first.
  function fixVh(css) {
    return css.replace(/([a-z-]+)(\s*:\s*)([^;{}"<>]*?\b100vh\b[^;{}"<>]*)/g, function (m, prop, colon, val) {
      if (!/height$/.test(prop)) return m;
      return prop + colon + val + ';' + prop + ':' + val.replace(/\b100vh\b/g, '100dvh');
    });
  }

  // ------------------------------------------------------------------ boot
  // Swallow the rest of this document as raw text, so the browser never parses the template
  // (no stray requests for "{{…}}" URLs, no table fix-ups, no flash of unrendered markup).
  var booting = document.readyState === 'loading' && !window.__dcBooted;
  window.__dcBooted = true;
  if (booting) document.write('<plaintext id="__dcsrc" style="display:none">');

  // ------------------------------------------------------------------ HTML parser
  var VOID = { area: 1, base: 1, br: 1, col: 1, embed: 1, hr: 1, img: 1, input: 1, link: 1, meta: 1, source: 1, track: 1, wbr: 1 };
  var RAW = { script: 1, style: 1, textarea: 1, title: 1 };
  var decoder = document.createElement('textarea');
  function decode(s) {
    if (s.indexOf('&') < 0) return s;
    decoder.innerHTML = s;
    return decoder.value;
  }

  // Splits "a {{x.y}} b" into ['a ', {p:['x','y']}, ' b']; returns a plain string when there is no hole.
  function holes(s) {
    if (s.indexOf('{{') < 0) return s;
    var out = [], re = /\{\{\s*([^}]*?)\s*\}\}/g, last = 0, m;
    while ((m = re.exec(s))) {
      if (m.index > last) out.push(s.slice(last, m.index));
      out.push(parseExpr(m[1]));
      last = re.lastIndex;
    }
    if (last < s.length) out.push(s.slice(last));
    return out;
  }
  function parseExpr(e) {
    if (e === 'true') return { lit: true };
    if (e === 'false') return { lit: false };
    if (e === 'null') return { lit: null };
    if (/^-?\d+(\.\d+)?$/.test(e)) return { lit: Number(e) };
    if (/^(['"]).*\1$/.test(e)) return { lit: e.slice(1, -1) };
    return { p: e.split('.') };
  }

  function parse(src) {
    var root = { tag: '#root', attrs: [], kids: [] }, stack = [root], i = 0, n = src.length;
    function top() { return stack[stack.length - 1]; }
    function text(t) {
      if (!t) return;
      var cur = top();
      var raw = RAW[cur.tag];
      cur.kids.push({ text: raw ? t : holes(decode(t)) });
    }
    while (i < n) {
      var lt = src.indexOf('<', i);
      if (lt < 0) { text(src.slice(i)); break; }
      if (lt > i) text(src.slice(i, lt));
      var cur = top();
      if (RAW[cur.tag]) {
        var close = src.toLowerCase().indexOf('</' + cur.tag, lt);
        if (close < 0) close = n;
        if (close > lt) text(src.slice(lt, close));
        i = close;
        var gt0 = src.indexOf('>', i);
        stack.pop();
        i = gt0 < 0 ? n : gt0 + 1;
        continue;
      }
      if (src.startsWith('<!--', lt)) {
        var ce = src.indexOf('-->', lt + 4);
        i = ce < 0 ? n : ce + 3;
        continue;
      }
      if (src[lt + 1] === '!' || src[lt + 1] === '?') {
        var de = src.indexOf('>', lt);
        i = de < 0 ? n : de + 1;
        continue;
      }
      if (src[lt + 1] === '/') {
        var ge = src.indexOf('>', lt);
        var name = src.slice(lt + 2, ge).trim().toLowerCase();
        for (var k = stack.length - 1; k > 0; k--) {
          if (stack[k].tag === name) { stack.length = k; break; }
        }
        i = ge < 0 ? n : ge + 1;
        continue;
      }
      if (!/[A-Za-z]/.test(src[lt + 1] || '')) { text('<'); i = lt + 1; continue; }
      // opening tag
      var j = lt + 1;
      while (j < n && /[^\s/>]/.test(src[j])) j++;
      var tagRaw = src.slice(lt + 1, j), tag = tagRaw.toLowerCase();
      var attrs = [], selfClose = false;
      while (j < n) {
        while (j < n && /\s/.test(src[j])) j++;
        if (src[j] === '>') { j++; break; }
        if (src[j] === '/' && src[j + 1] === '>') { selfClose = true; j += 2; break; }
        if (src[j] === '/') { j++; continue; }
        var a0 = j;
        while (j < n && /[^\s=/>]/.test(src[j])) j++;
        var an = src.slice(a0, j), av = '';
        while (j < n && /\s/.test(src[j])) j++;
        if (src[j] === '=') {
          j++;
          while (j < n && /\s/.test(src[j])) j++;
          var q = src[j];
          if (q === '"' || q === "'") {
            var e2 = src.indexOf(q, j + 1);
            av = src.slice(j + 1, e2);
            j = e2 + 1;
          } else {
            var u0 = j;
            while (j < n && /[^\s>]/.test(src[j])) j++;
            av = src.slice(u0, j);
          }
        }
        if (an) attrs.push([an, holes(decode(av))]);
      }
      var parent = top();
      var ns = tag === 'svg' ? 'svg' : parent.ns;
      if (parent.tag === 'foreignobject') ns = null;
      var node = { tag: ns ? tagRaw : tag, ltag: tag, ns: ns, attrs: attrs, kids: [] };
      parent.kids.push(node);
      if (!selfClose && !VOID[tag]) stack.push(node);
      i = j;
    }
    return root;
  }

  function findTag(node, tag) {
    if (node.ltag === tag || node.tag === tag) return node;
    for (var i = 0; i < (node.kids || []).length; i++) {
      var f = node.kids[i].kids && findTag(node.kids[i], tag);
      if (f) return f;
    }
    return null;
  }

  // ------------------------------------------------------------------ component definitions
  var defs = {}, loading = {};
  function attr(node, name) {
    for (var i = 0; i < node.attrs.length; i++) if (node.attrs[i][0].toLowerCase() === name) return node.attrs[i][1];
    return null;
  }

  function define(name, src) {
    src = fixBlobs(src);
    var sm = /<script\b([^>]*\bdata-dc-script\b[^>]*)>([\s\S]*?)<\/script>/i.exec(src);
    var code = sm ? sm[2] : 'class Component extends DCLogic { renderVals() { return {}; } }';
    var defaults = {};
    if (sm) {
      var pm = /data-props='([^']*)'/.exec(sm[1]) || /data-props="([^"]*)"/.exec(sm[1]);
      if (pm) {
        try {
          var spec = JSON.parse(decode(pm[1]));
          Object.keys(spec).forEach(function (k) {
            if (k[0] !== '$' && spec[k] && 'default' in spec[k]) defaults[k] = spec[k].default;
          });
        } catch (e) { console.warn('[dc] bad data-props in ' + name, e); }
      }
    }
    var xs = src.indexOf('<x-dc'), xe = src.lastIndexOf('</x-dc>', sm ? sm.index : src.length);
    var body = xs >= 0 ? src.slice(src.indexOf('>', xs) + 1, xe < 0 ? undefined : xe) : '';
    var helmet = '';
    var hm = /<helmet>([\s\S]*?)<\/helmet>/i.exec(body);
    if (hm) { helmet = hm[1]; body = body.slice(0, hm.index) + body.slice(hm.index + hm[0].length); }
    var Cls;
    try {
      Cls = new Function('DCLogic', code + '\n;return Component;')(DCLogic);
    } catch (e) {
      console.error('[dc] could not compile ' + name, e);
      Cls = DCLogic;
    }
    var d = { name: name, tree: parse(fixVh(body)), Cls: Cls, defaults: defaults, helmet: fixVh(helmet) };
    defs[name] = d;
    return d;
  }

  var helmetsDone = {};
  function applyHelmet(d) {
    if (!d.helmet || helmetsDone[d.name]) return;
    helmetsDone[d.name] = true;
    var t = document.createElement('template');
    t.innerHTML = d.helmet;
    Array.prototype.forEach.call(t.content.childNodes, function (nd) {
      if (nd.nodeType !== 1) return;
      if (nd.tagName === 'LINK') {
        var href = nd.getAttribute('href');
        if (document.head.querySelector('link[href="' + (href || '').replace(/"/g, '\\"') + '"]')) return;
      }
      if (nd.tagName === 'STYLE') nd.setAttribute('data-dc', d.name);
      document.head.appendChild(nd.cloneNode(true));
    });
  }

  function load(name, cb) {
    if (defs[name]) return cb(defs[name]);
    if (loading[name]) return loading[name].push(cb);
    loading[name] = [cb];
    fetch(BASE + name + '.dc.html', { cache: 'no-cache' })
      .then(function (r) { if (!r.ok) throw new Error(r.status + ' ' + r.statusText); return r.text(); })
      .then(function (txt) {
        var d = define(name, txt);
        var cbs = loading[name]; delete loading[name];
        cbs.forEach(function (f) { f(d); });
      })
      .catch(function (e) { console.error('[dc] could not load ' + name + '.dc.html', e); });
  }

  // ------------------------------------------------------------------ DCLogic
  function DCLogic(props) {
    this.props = props || {};
    this.state = {};
  }
  DCLogic.prototype.setState = function (p, cb) {
    var inst = this.__inst;
    if (typeof p === 'function') p = p(this.state, this.props);
    if (p) this.state = Object.assign({}, this.state, p);
    if (inst) inst.schedule(cb); else if (cb) setTimeout(cb, 0);
  };
  DCLogic.prototype.forceUpdate = function (cb) { if (this.__inst) this.__inst.schedule(cb); };
  DCLogic.prototype.renderVals = function () { return {}; };
  window.DCLogic = DCLogic;

  // ------------------------------------------------------------------ evaluation
  function lookup(scope, ex) {
    if ('lit' in ex) return ex.lit;
    var p = ex.p, v = scope[p[0]];
    for (var i = 1; i < p.length && v != null; i++) v = v[p[i]];
    return v;
  }
  function str(v) { return v == null || v === false || v === true ? '' : String(v); }
  function evalStr(h, scope) {
    if (typeof h === 'string') return h;
    var s = '';
    for (var i = 0; i < h.length; i++) s += typeof h[i] === 'string' ? h[i] : str(lookup(scope, h[i]));
    return s;
  }
  function evalRaw(h, scope) {
    if (typeof h === 'string') return h;
    if (h.length === 1 && typeof h[0] !== 'string') return lookup(scope, h[0]);
    return evalStr(h, scope);
  }
  function child(scope, k, v) { var s = Object.create(scope); s[k] = v; return s; }

  var BOOL = { disabled: 1, checked: 1, selected: 1, hidden: 1, readonly: 1, required: 1, multiple: 1, autofocus: 1, open: 1, novalidate: 1, controls: 1, autoplay: 1, loop: 1, muted: 1, playsinline: 1, inert: 1 };
  var ALIAS = { classname: 'class', htmlfor: 'for', tabindex: 'tabindex', readonly: 'readonly' };

  // Builds a virtual tree from the template for one render.
  function build(nodes, scope, out) {
    for (var i = 0; i < nodes.length; i++) {
      var nd = nodes[i];
      if ('text' in nd) {
        var t = typeof nd.text === 'string' ? nd.text : evalStr(nd.text, scope);
        if (t) out.push({ t: 3, s: t });
        continue;
      }
      var tag = nd.ltag;
      if (tag === 'sc-if') {
        var cond = evalRaw(attr(nd, 'value') || '', scope);
        if (cond && !(Array.isArray(cond) && cond.length === 0 && false)) build(nd.kids, scope, out);
        continue;
      }
      if (tag === 'sc-for') {
        var list = evalRaw(attr(nd, 'list') || '', scope), as = attr(nd, 'as') || 'item';
        var idx = attr(nd, 'index');
        if (list && typeof list.length === 'number') {
          for (var j = 0; j < list.length; j++) {
            var sc = child(scope, as, list[j]);
            if (idx) sc[idx] = j;
            build(nd.kids, sc, out);
          }
        }
        continue;
      }
      if (tag === 'dc-import') {
        var props = {}, name = null;
        nd.attrs.forEach(function (a) {
          var k = a[0];
          if (k === 'name') { name = evalStr(a[1], scope); return; }
          if (/^hint-/i.test(k)) return;
          var v = evalRaw(a[1], scope);
          if (v === 'true') v = true; else if (v === 'false') v = false;
          props[k] = v;
        });
        out.push({ t: 'c', name: name, props: props });
        continue;
      }
      if (tag === 'helmet' || tag === 'x-dc') { build(nd.kids, scope, out); continue; }
      var v = { t: 1, tag: nd.tag, ns: nd.ns, attrs: {}, ev: {}, ref: null, kids: [] };
      for (var a = 0; a < nd.attrs.length; a++) {
        var an = nd.attrs[a][0], ah = nd.attrs[a][1];
        if (/^hint-/i.test(an)) continue;
        if (/^on[A-Z]/.test(an)) {
          var fn = evalRaw(ah, scope);
          if (typeof fn === 'function') v.ev[eventName(an, nd)] = fn;
          continue;
        }
        if (an === 'ref') { var rf = evalRaw(ah, scope); if (typeof rf === 'function') v.ref = rf; continue; }
        var key = nd.ns ? an : (ALIAS[an.toLowerCase()] || an.toLowerCase());
        var val = evalRaw(ah, scope);
        if (val == null || val === false) {
          if (/^(aria-|data-)/.test(key) && val === false) v.attrs[key] = 'false';
          continue;
        }
        if (val === true) { v.attrs[key] = BOOL[key] ? '' : 'true'; continue; }
        v.attrs[key] = typeof val === 'object' ? '' : String(val);
      }
      build(nd.kids, scope, v.kids);
      out.push(v);
    }
    return out;
  }

  function eventName(an, nd) {
    var e = an.slice(2).toLowerCase();
    if (e === 'change') {
      // React's onChange fires on every edit for text fields and sliders.
      var type = (attr(nd, 'type') || 'text');
      type = typeof type === 'string' ? type.toLowerCase() : 'text';
      if ((nd.ltag === 'input' && !/^(checkbox|radio|file)$/.test(type)) || nd.ltag === 'textarea') return 'input';
    }
    if (e === 'doubleclick') return 'dblclick';
    return e;
  }

  // ------------------------------------------------------------------ DOM patching
  var SVGNS = 'http://www.w3.org/2000/svg';
  var pendingRefs = [];

  function create(v, owner) {
    if (v.t === 3) return document.createTextNode(v.s);
    if (v.t === 'c') {
      var host = document.createElement('dc-host');
      host.style.display = 'contents';
      host.__c = new Instance(v.name, v.props, host);
      return host;
    }
    var el = v.ns ? document.createElementNS(SVGNS, v.tag) : document.createElement(v.tag);
    el.__tag = v.tag;
    el.__a = {};
    el.__ev = {};
    update(el, v, owner);
    return el;
  }

  function sameKind(dom, v) {
    if (!dom) return false;
    if (v.t === 3) return dom.nodeType === 3;
    if (v.t === 'c') return !!dom.__c && dom.__c.name === v.name;
    return dom.nodeType === 1 && dom.__tag === v.tag && !dom.__c;
  }

  function setProp(el, k, val) {
    if (k === 'value' && 'value' in el && el.tagName !== 'BUTTON' && el.tagName !== 'LI' && el.tagName !== 'OPTION' && el.tagName !== 'PROGRESS' && el.tagName !== 'METER') {
      if (el.value !== val) el.value = val;
      return true;
    }
    if (k === 'checked' && 'checked' in el) { el.checked = val !== null; el.setAttribute('checked', ''); return true; }
    return false;
  }

  function update(el, v, owner) {
    var old = el.__a, nw = v.attrs, k;
    for (k in old) if (!(k in nw)) {
      el.removeAttribute(k);
      if (k === 'value' && 'value' in el) el.value = '';
      if (k === 'checked' && 'checked' in el) el.checked = false;
    }
    var late = [];
    for (k in nw) {
      var val = nw[k];
      // value/checked go last, so a slider's min/max/step are in place first
      if (k === 'value' || k === 'checked') { late.push(k); continue; }
      if (old[k] !== val || el.getAttribute(k) !== val) el.setAttribute(k, val);
    }
    late.forEach(function (lk) {
      if (!setProp(el, lk, nw[lk]) && (old[lk] !== nw[lk] || el.getAttribute(lk) !== nw[lk])) el.setAttribute(lk, nw[lk]);
    });
    el.__a = nw;
    // events: one listener per type that calls the current handler
    var ev = el.__ev;
    for (k in v.ev) {
      if (!(k in ev)) {
        (function (type) {
          el.addEventListener(type, function (e) {
            var h = el.__ev[type];
            if (h) { batch(function () { h.call(null, e); }); }
          });
        })(k);
      }
      ev[k] = v.ev[k];
    }
    for (k in ev) if (!(k in v.ev)) ev[k] = null;
    if (v.ref !== el.__ref) {
      var oldRef = el.__ref;
      el.__ref = v.ref;
      if (oldRef) pendingRefs.push([oldRef, null]);
      if (v.ref) pendingRefs.push([v.ref, el]);
    }
    if (!(el.tagName === 'TEXTAREA' && v.kids.length === 1 && v.kids[0].t === 3 && (el.value = v.kids[0].s, true))) patchKids(el, v.kids, owner);
  }

  function patchKids(parent, vkids, owner) {
    var dom = parent.firstChild;
    for (var i = 0; i < vkids.length; i++) {
      var v = vkids[i];
      if (sameKind(dom, v)) {
        if (v.t === 3) { if (dom.data !== v.s) dom.data = v.s; }
        else if (v.t === 'c') dom.__c.setProps(v.props);
        else update(dom, v, owner);
        dom = dom.nextSibling;
      } else {
        var fresh = create(v, owner);
        parent.insertBefore(fresh, dom);
        if (fresh.__c) fresh.__c.mount();
      }
    }
    while (dom) { var nx = dom.nextSibling; unmountTree(dom); parent.removeChild(dom); dom = nx; }
  }

  function unmountTree(node) {
    if (node.nodeType !== 1) return;
    if (node.__ref) { try { node.__ref(null); } catch (e) {} }
    if (node.__c) node.__c.unmount();
    for (var c = node.firstChild; c; c = c.nextSibling) unmountTree(c);
  }

  function flushRefs() {
    var r = pendingRefs; pendingRefs = [];
    r.forEach(function (p) { try { p[0](p[1]); } catch (e) { console.error('[dc] ref', e); } });
  }

  // ------------------------------------------------------------------ batching
  var dirty = [], depth = 0, scheduled = false;
  function batch(fn) {
    depth++;
    try { fn(); } catch (e) { console.error(e); } finally { depth--; }
    if (!depth) flush();
  }
  function queue(inst) {
    if (dirty.indexOf(inst) < 0) dirty.push(inst);
    if (depth) return;
    if (!scheduled) { scheduled = true; Promise.resolve().then(flush); }
  }
  function flush() {
    scheduled = false;
    var guard = 0;
    while (dirty.length && guard++ < 50) {
      var list = dirty; dirty = [];
      // parents before children, so children render with fresh props once
      list.sort(function (a, b) { return a.level - b.level; });
      list.forEach(function (inst) { if (inst.alive) inst.render(); });
    }
  }

  // ------------------------------------------------------------------ component instance
  function Instance(name, props, host, level) {
    this.name = name;
    this.rawProps = props || {};
    this.host = host;
    this.alive = true;
    this.level = level || ((host.parentNode && host.parentNode.closest && host.parentNode.closest('dc-host') && 1) || 0);
    this.cbs = [];
  }
  Instance.prototype.mount = function () {
    var self = this;
    var p = this.host.parentNode, lvl = 0;
    while (p) { if (p.__c) lvl = Math.max(lvl, p.__c.level + 1); p = p.parentNode; }
    this.level = lvl;
    load(this.name, function (d) {
      if (!self.alive) return;
      self.def = d;
      applyHelmet(d);
      var props = Object.assign({}, d.defaults, self.rawProps);
      var obj;
      try {
        obj = new d.Cls(props);
      } catch (e) {
        console.error('[dc] ' + self.name + ' constructor failed', e);
        obj = new DCLogic(props);
      }
      obj.props = props;
      obj.__inst = self;
      self.obj = obj;
      self.render();
      if (obj.componentDidMount) batch(function () { obj.componentDidMount(); });
    });
  };
  Instance.prototype.schedule = function (cb) {
    if (cb) this.cbs.push(cb);
    queue(this);
  };
  Instance.prototype.setProps = function (props) {
    if (shallowEq(props, this.rawProps)) return;
    this.rawProps = props;
    if (!this.obj) return;
    this.obj.props = Object.assign({}, this.def.defaults, props);
    queue(this);
  };
  Instance.prototype.render = function () {
    if (!this.obj || !this.alive) return;
    var vals;
    try {
      vals = this.obj.renderVals() || {};
    } catch (e) {
      console.error('[dc] ' + this.name + '.renderVals failed', e);
      return;
    }
    var scope = Object.create(null);
    for (var k in vals) scope[k] = vals[k];
    var vk = build(this.def.tree.kids, scope, []);
    patchKids(this.host, vk, this);
    var first = this.host.firstElementChild;
    this.obj._root = first && first.tagName === 'DC-HOST' ? (first.firstElementChild || first) : first;
    flushRefs();
    var cbs = this.cbs; this.cbs = [];
    cbs.forEach(function (f) { try { f(); } catch (e) { console.error(e); } });
  };
  Instance.prototype.unmount = function () {
    this.alive = false;
    if (this.obj && this.obj.componentWillUnmount) { try { this.obj.componentWillUnmount(); } catch (e) { console.error(e); } }
  };
  function shallowEq(a, b) {
    var ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (var i = 0; i < ka.length; i++) if (a[ka[i]] !== b[ka[i]]) return false;
    return true;
  }

  // ------------------------------------------------------------------ start the page
  function start() {
    var holder = document.getElementById('__dcsrc');
    var src;
    if (holder) { src = holder.textContent; holder.parentNode.removeChild(holder); }
    else {
      var xd = document.querySelector('x-dc');
      var sc = document.querySelector('script[data-dc-script]');
      if (!xd) return;
      src = '<x-dc>' + xd.innerHTML + '</x-dc>' + (sc ? sc.outerHTML : '');
      xd.parentNode.removeChild(xd);
    }
    var file = decodeURIComponent(location.pathname.split('/').pop() || 'index.html');
    var name = '__page__' + file.replace(/\.dc\.html$|\.html$/, '');
    define(name, src);
    var host = document.createElement('dc-host');
    host.style.display = 'contents';
    document.body.appendChild(host);
    var inst = new Instance(name, {}, host, 0);
    host.__c = inst;
    inst.mount();
  }

  if (booting) document.addEventListener('DOMContentLoaded', start);
  else if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else setTimeout(start, 0);
})();
