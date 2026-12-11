/* rk-bridge.js — RenderKit v12.4 sandboxed-iframe control bridge.
 *
 * WHY: the preview/studio/design iframes render UNTRUSTED job HTML via
 * srcdoc. Without a sandbox attribute they inherit the Pages origin, so any
 * scene script could read localStorage — including the user's GitHub PAT in
 * `renderkit.settings.v2` — and exfiltrate it with one fetch(). The iframes
 * now carry sandbox="allow-scripts" (opaque origin: no DOM access, no
 * localStorage, no cookies), and every parent<->iframe interaction moved to
 * this nonce-validated postMessage channel:
 *
 *   parent -> iframe : setTime / getRects / hitTest / applyStyle / ping
 *   iframe -> parent : ready {errors,innerW,innerH} / reply {id,data}
 *
 * The nonce is generated per load and embedded in the injected host snippet;
 * the parent only accepts messages whose `source` is the exact frame window
 * AND whose nonce matches. Scene JS inside the iframe shares the nonce (it
 * is in the same document), so a hostile scene can at worst confuse the
 * preview UI — it can never reach same-origin data, which is the point.
 * The iframe posts to an explicit parent origin (never '*') so bridge data
 * can't leak to a third party.
 *
 * USAGE (parent side):
 *   const bridge = RKBridge.mount(frame);            // before setting srcdoc
 *   frame.srcdoc = html + bridge.hostSnippet();      // inject the host
 *   bridge.ready((info) => { ... errors: info.errors });
 *   bridge.setTime(t, (ack) => { ... });             // ack on virtual seek
 *   bridge.rects().then((r) => { r.rects, r.innerW, r.innerH });
 *   bridge.hitTest(x, y).then((idx) => ...);         // iframe-px coords
 *   bridge.applyStyle(idx, type, props);             // live gizmo preview
 *   bridge.destroy();                                // before re-mount
 */
window.RKBridge = (function () {
  'use strict';

  function randNonce() {
    try {
      var a = new Uint8Array(18);
      (window.crypto || window.msCrypto).getRandomValues(a);
      return Array.prototype.map.call(a, function (b) { return b.toString(36); }).join('').slice(0, 24);
    } catch (e) { return 'rk' + String(Math.random()).slice(2) + String(Date.now()).slice(-6); }
  }

  function mount(frame, opts) {
    if (!frame) throw new Error('RKBridge.mount: frame required');
    if (frame.__rkBridge) { try { frame.__rkBridge.destroy(); } catch (e) {} }
    var settleMs = (opts && Number(opts.settleMs)) || 0;
    var st = {
      frame: frame,
      nonce: randNonce(),
      seq: 1,
      pending: new Map(),
      ready: false,
      readyInfo: null,
      readyCbs: [],
      rects: null,
      rectsAt: 0,
      innerW: 0,
      innerH: 0
    };
    st.handler = function (ev) {
      if (ev.source !== frame.contentWindow) return;
      var d = ev.data;
      if (!d || d.rkBridge !== st.nonce) return;
      if (d.evt === 'ready') {
        st.ready = true;
        st.readyInfo = d.data || {};
        if (st.readyInfo.innerW) { st.innerW = st.readyInfo.innerW; st.innerH = st.readyInfo.innerH; }
        var cbs = st.readyCbs.splice(0);
        cbs.forEach(function (cb) { try { cb(st.readyInfo); } catch (e) {} });
        return;
      }
      if (d.evt === 'reply' && d.data && d.data.id != null) {
        var p = st.pending.get(d.data.id);
        if (p) { st.pending.delete(d.data.id); p(d.data); }
      }
    };
    window.addEventListener('message', st.handler);
    frame.__rkBridge = api;
    function send(cmd, extra, cb) {
      var id = st.seq++;
      return new Promise(function (resolve) {
        var settled = false;
        var done = function (data) { if (settled) return; settled = true; if (cb) try { cb(data); } catch (e) {} resolve(data); };
        st.pending.set(id, done);
        try {
          frame.contentWindow.postMessage(Object.assign({ rkBridge: st.nonce, cmd: cmd, id: id }, extra || {}), '*');
        } catch (e) { st.pending.delete(id); done({ ok: false, error: 'post failed' }); return; }
        setTimeout(function () { if (st.pending.has(id)) { st.pending.delete(id); done({ ok: false, error: 'bridge timeout' }); } }, 3000);
      });
    }
    var api = {
      nonce: st.nonce,
      hostSnippet: function () { return snippet(st.nonce, window.location.origin, settleMs); },
      isReady: function () { return st.ready; },
      ready: function (cb) { if (st.ready) cb(st.readyInfo); else st.readyCbs.push(cb); },
      setTime: function (t, cb) { return send('setTime', { t: Number(t) || 0 }, cb); },
      ping: function () { return send('ping', {}); },
      rects: function () {
        return send('getRects', {}).then(function (r) {
          if (r && r.ok && r.data) { st.rects = r.data; st.rectsAt = Date.now(); st.innerW = r.data.innerW || st.innerW; st.innerH = r.data.innerH || st.innerH; }
          return r;
        });
      },
      rectsCached: function (maxAgeMs) {
        return (st.rects && Date.now() - st.rectsAt < (maxAgeMs == null ? 150 : maxAgeMs)) ? st.rects : null;
      },
      innerSize: function () { return { w: st.innerW || (parseFloat(st.frame.style.width) || 0), h: st.innerH || (parseFloat(st.frame.style.height) || 0) }; },
      hitTest: function (x, y) { return send('hitTest', { x: Number(x) || 0, y: Number(y) || 0 }).then(function (r) { return (r && r.ok && r.data) ? Number(r.data.idx) : -1; }); },
      applyStyle: function (idx, type, props) { return send('applyStyle', { idx: Number(idx), type: String(type || ''), props: props || {} }); },
      destroy: function () {
        window.removeEventListener('message', st.handler);
        st.pending.clear();
        if (frame.__rkBridge === api) frame.__rkBridge = null;
      }
    };
    return api;
  }

  /* The iframe-side host. Injected into the srcdoc boot so it runs after the
   * virtual runtime. Self-contained — no external references. */
  function snippet(nonce, parentOrigin, settleMs) {
    var host =
      '(function(){' +
      'var N=' + JSON.stringify(String(nonce)) + ',PO=' + JSON.stringify(String(parentOrigin || '*')) + ',SM=' + JSON.stringify(Number(settleMs) || 0) + ';' +
      'function post(evt,data){try{parent.postMessage({rkBridge:N,evt:evt,data:data},PO);}catch(e){}}' +
      /* live style nudge — port of the v8 studio's applyLiveElPreview so gizmo
       * drags still preview in real time inside the sandboxed frame */
      'function liveStyle(el,type,p){' +
      'if(!el||!p)return;' +
      'if(type==="text"){el.style.left=((p.x-(p.w==null?0.86:p.w)/2)*100)+"%";el.style.top=(p.y*100)+"%";el.style.width=((p.w==null?0.86:p.w)*100)+"%";el.style.fontSize=(p.size||8)+"rem";}' +
      'else if(type==="shape"){el.style.left=((p.x-(p.w==null?0.4:p.w)/2)*100)+"%";el.style.top=((p.y-(p.h==null?0.08:p.h)/2)*100)+"%";el.style.width=((p.w==null?0.4:p.w)*100)+"%";}' +
      'else if(type==="image"||type==="video"){el.style.left=((p.x-(p.w==null?1:p.w)/2)*100)+"%";el.style.top=((p.y-(p.h==null?1:p.h)/2)*100)+"%";el.style.width=((p.w==null?1:p.w)*100)+"%";}' +
      'else{el.style.left=(p.x*100)+"%";el.style.top=(p.y*100)+"%";if(type==="counter"){el.style.fontSize=(p.size||8)+"rem";}else{el.style.width=((p.w||0.4)*100)+"%";}}' +
      'var cur=String(el.style.transform||""),rot=Math.round(p.rotate||0),part=rot?(" rotate("+rot+"deg)"):"";' +
      'if(/\\s*rotate\\([^)]*\\)/.test(cur)){el.style.transform=cur.replace(/\\s*rotate\\([^)]*\\)/,part);}' +
      'else if(part){el.style.transform=cur?cur+part:part.trim();}' +
      '}' +
      'function reply(id,ok,data){post("reply",{id:id,ok:ok,data:data||null});}' +
      'window.addEventListener("message",function(ev){' +
      'var d=ev.data;if(!d||d.rkBridge!==N||d.cmd==null)return;' +
      'if(d.cmd==="setTime"){try{var pr=window.__RK__&&window.__RK__.setTime(Number(d.t)||0);' +
      'if(pr&&typeof pr.then==="function"){pr.then(function(){reply(d.id,true);},function(){reply(d.id,false);});}else{reply(d.id,true);}}catch(e){reply(d.id,false,String(e&&e.message||e));}return;}' +
      'if(d.cmd==="getRects"){var out={innerW:window.innerWidth,innerH:window.innerHeight,rects:[]};' +
      'var ns=document.querySelectorAll("[data-rk-i]");' +
      'for(var i=0;i<ns.length;i++){var el=ns[i],cs=getComputedStyle(el),r=el.getBoundingClientRect();' +
      'out.rects.push({i:Number(el.getAttribute("data-rk-i")),x:r.left,y:r.top,w:r.width,h:r.height,z:Number(cs.zIndex)||0,hidden:cs.display==="none"||el.style.display==="none"});}' +
      'reply(d.id,true,out);return;}' +
      'if(d.cmd==="hitTest"){var best=null;var ns2=document.querySelectorAll("[data-rk-i]");' +
      'for(var j=0;j<ns2.length;j++){var e2=ns2[j];if(e2.style.display==="none"||getComputedStyle(e2).display==="none")continue;' +
      'var r2=e2.getBoundingClientRect();' +
      'if(d.x>=r2.left-8&&d.x<=r2.right+8&&d.y>=r2.top-8&&d.y<=r2.bottom+8){var z2=Number(getComputedStyle(e2).zIndex)||0;if(!best||z2>best.z){best={idx:Number(e2.getAttribute("data-rk-i")),z:z2};}}}' +
      'reply(d.id,true,{idx:best?best.idx:-1});return;}' +
      'if(d.cmd==="applyStyle"){var el3=document.querySelector(\'[data-rk-i="\'+Number(d.idx)+\'"]\');if(el3){liveStyle(el3,d.type,d.props);}reply(d.id,!!el3);return;}' +
      'if(d.cmd==="ping"){reply(d.id,true,{t:window.__RK__?window.__RK__.time:0});return;}' +
      '});' +
      /* ready: announce after the runtime is up + a settle beat (real time —
       * __RK__.realTimeout is the pre-wrap setTimeout the old same-origin
       * path used for exactly this) */
      'function readyNow(){post("ready",{hasRuntime:!!window.__RK__,errors:(window.__RK__&&window.__RK__.errors)?window.__RK__.errors.slice(0,6):[],innerW:window.innerWidth,innerH:window.innerHeight});}' +
      'var SM2=Math.min(Number(SM||window.__RK_SETTLE_MS__||220),5000);' +
      'var rt=(window.__RK__&&window.__RK__.realTimeout)?window.__RK__.realTimeout.bind(window):setTimeout.bind(window);' +
      'if(document.readyState==="complete"||document.readyState==="interactive"){rt(readyNow,SM2);}' +
      'else{document.addEventListener("DOMContentLoaded",function(){rt(readyNow,SM2);});}' +
      '})();';
    return '<script>' + host + '</scr' + 'ipt>';
  }

  return { mount: mount, snippet: snippet };
})();
