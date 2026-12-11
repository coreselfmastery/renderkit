#!/usr/bin/env node
'use strict';
/* v12.4 capture fast-path benchmark — same scene, three capture modes:
 *   1. screenshot loop (v11 default path, engine.screencast:false)
 *   2. screencast     (v12.4 default for pipe captures)
 *   3. canvasShot      (v12.4 opt-in — page serializes its own canvas)
 * Prints fps per mode; asserts frames + segments come out for every mode.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { captureFrames } = require('./src/render');

const SCENE = `<!doctype html><html><head><style>html,body{margin:0;padding:0;background:#000;width:100%;height:100%;overflow:hidden}canvas{display:block;width:100vw;height:100vh}</style></head><body>
<canvas id="c"></canvas><script>
(function(){
  var c = document.getElementById('c');
  var ctx = c.getContext('2d');
  function size(){ c.width = 1280; c.height = 720; }
  size();
  window.addEventListener('resize', size);
  (function draw(){
    var t = (window.renderkit && window.renderkit.time ? window.renderkit.time() : 0);
    var g = ctx.createLinearGradient(0, 0, 1280, 720);
    g.addColorStop(0, 'hsl(' + Math.floor((t * 60) % 360) + ',80%,45%)');
    g.addColorStop(1, 'hsl(' + Math.floor((t * 60 + 120) % 360) + ',80%,20%)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, 1280, 720);
    for (var i = 0; i < 24; i++) {
      var a = t * 1.7 + i * 0.26;
      var x = 640 + Math.cos(a) * (200 + 180 * Math.sin(t + i));
      var y = 360 + Math.sin(a) * (150 + 130 * Math.cos(t * 0.7 + i));
      var r = 12 + 26 * (0.5 + 0.5 * Math.sin(t * 3 + i));
      ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fillStyle = 'hsla(' + (i * 15 + t * 90) + ',90%,60%,0.92)'; ctx.fill();
    }
    ctx.fillStyle = '#fff'; ctx.font = '900 64px sans-serif';
    ctx.fillText('t=' + t.toFixed(2) + 's', 60, 90);
    requestAnimationFrame(draw);
  })();
})();
</script></body></html>`;

const jobBase = {
  id: 'bench-capture-' + Date.now().toString(36),
  duration: 6,
  fps: 30,
  html: SCENE,
  output: { aspect: '16:9', fps: 30 },
  background: '#000',
  publish: false,
  engine: { pipe: true }
};

(async () => {
  const outRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-bench-'));
  const results = [];
  for (const mode of [{ name: 'screenshot', screencast: false, canvasShot: undefined },
                      { name: 'screencast', screencast: true, canvasShot: undefined },
                      { name: 'canvasShot', screencast: false, canvasShot: true }]) {
    const job = JSON.parse(JSON.stringify(jobBase));
    job.id = 'bench-' + mode.name + '-' + Date.now().toString(36);
    job.engine = Object.assign({ pipe: true }, { screencast: mode.screencast });
    if (mode.canvasShot) job.engine.canvasShot = true;
    const outDir = path.join(outRoot, mode.name);
    fs.mkdirSync(outDir, { recursive: true });
    const lines = [];
    const log = (m) => { lines.push(m); if (process.env.VERBOSE) console.log('  ' + m); };
    const t0 = Date.now();
    try {
      const cap = await captureFrames({ job, framesDir: path.join(outDir, '.frames'), log, outDir, extra: { audio: null, viewport: { w: 1280, h: 720 } } });
      const secs = (Date.now() - t0) / 1000;
      const frames = cap.total;
      const fps = frames / secs;
      const seg = (cap.segments || [])[0];
      const segOk = seg && fs.existsSync(seg) && fs.statSync(seg).size > 10000;
      const stat = (lines.find((l) => /fast-path stats/.test(l)) || '');
      results.push({ mode: mode.name, secs: secs.toFixed(1), frames, fps: fps.toFixed(1), segOk, stat: stat.slice(0, 120) });
    } catch (e) {
      results.push({ mode: mode.name, error: e.message });
    }
  }
  console.table ? console.table(results) : console.log(results.map((r) => JSON.stringify(r)).join('\n'));
  const ok = results.every((r) => !r.error && r.segOk && r.frames >= 170);
  console.log(ok ? 'ALL CAPTURE MODES OK' : 'CAPTURE MODE FAILURES — inspect above');
  fs.rmSync(outRoot, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
})();
