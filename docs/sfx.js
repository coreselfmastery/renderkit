/* RenderKit v7 — docs/sfx.js
 * Browser (WebAudio) synthesis for the engine's synth sound names, so the
 * GUI preview plays "sfx:whoosh" / "bgm:dark" exactly like the render farm.
 * Mirrors engine/src/sfx.js recipes (same names, same durations).
 */
window.RKSfx = (function () {
  'use strict';

  var ctx = null;
  function ac() {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }

  var DUR = {
    tick: 0.075, click: 0.06, pop: 0.14, snap: 0.09, blip: 0.09, typewriter: 0.09, hat: 0.07,
    whoosh: 0.55, whooshlong: 1.25, swoosh: 0.35, riser: 1.6, downer: 0.9,
    impact: 0.65, boom: 1.3, subdrop: 1.1, kick: 0.45, drumhit: 0.28, punch: 0.18,
    coin: 0.5, cash: 0.8, ding: 0.75, bell: 1.0, sparkle: 0.55, alarm: 0.5, shutter: 0.14,
    glitch: 0.2, zap: 0.18, laser: 0.3, heartbeat: 0.75, airhorn: 0.7, bass: 0.6,
    dark: 8, tense: 8, lofi: 8
  };

  function noiseBuffer(c, dur, seed) {
    // deterministic LCG noise (matches spirit of the ffmpeg seeded noise)
    var n = Math.floor(c.sampleRate * dur);
    var buf = c.createBuffer(1, n, c.sampleRate);
    var d = buf.getChannelData(0);
    var s = seed || 7;
    for (var i = 0; i < n; i++) {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      d[i] = (s / 0x3fffffff - 1);
    }
    return buf;
  }

  function env(g, t0, attack, dur) {
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(1, t0 + Math.max(0.001, attack));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  }

  function osc(c, type, freq, t0, dur, gain, freqEnd) {
    var o = c.createOscillator();
    var g = c.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t0);
    if (freqEnd) o.frequency.exponentialRampToValueAtTime(Math.max(20, freqEnd), t0 + dur * 0.7);
    env(g, t0, Math.min(0.02, dur / 4), dur);
    g.gain.value = 1;
    var master = c.createGain(); master.gain.value = gain;
    o.connect(g); g.connect(master); master.connect(c.destination);
    o.start(t0); o.stop(t0 + dur + 0.02);
    return o;
  }

  function noise(c, t0, dur, gain, hp, lp) {
    var src = c.createBufferSource();
    src.buffer = noiseBuffer(c, dur, 11);
    var f1 = c.createBiquadFilter(); f1.type = 'highpass'; f1.frequency.value = hp || 200;
    var f2 = c.createBiquadFilter(); f2.type = 'lowpass'; f2.frequency.value = lp || 5200;
    var g = c.createGain(); g.gain.value = gain;
    var fade = c.createGain();
    fade.gain.setValueAtTime(0.0001, t0);
    fade.gain.exponentialRampToValueAtTime(1, t0 + dur * 0.35);
    fade.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(f1); f1.connect(f2); f2.connect(g); g.connect(fade); fade.connect(c.destination);
    src.start(t0); src.stop(t0 + dur);
  }

  /* one-shot play — the browser mirror of each engine recipe */
  function play(name, volume, when) {
    var c = ac();
    var t0 = when != null ? when : c.currentTime + 0.01;
    var v = (volume == null ? 0.8 : volume);
    switch (String(name).toLowerCase()) {
      case 'tick': osc(c, 'sine', 1900, t0, 0.075, 0.7 * v); break;
      case 'click': osc(c, 'sine', 1100, t0, 0.06, 0.6 * v); break;
      case 'pop': osc(c, 'sine', 620, t0, 0.14, 0.8 * v, 380); break;
      case 'snap': noise(c, t0, 0.05, 0.5 * v, 800, 8000); osc(c, 'sine', 950, t0, 0.09, 0.4 * v); break;
      case 'blip': osc(c, 'sine', 880, t0, 0.09, 0.7 * v, 220); break;
      case 'typewriter': noise(c, t0, 0.06, 0.5 * v, 500, 6000); osc(c, 'square', 1400, t0, 0.05, 0.3 * v); break;
      case 'hat': noise(c, t0, 0.06, 0.5 * v, 6000, 12000); break;
      case 'whoosh': noise(c, t0, 0.55, 1.2 * v, 200, 5200); break;
      case 'whooshlong': noise(c, t0, 1.25, 1.1 * v, 120, 3400); break;
      case 'swoosh': noise(c, t0, 0.35, 1.4 * v, 900, 9000); break;
      case 'riser':
        osc(c, 'sawtooth', 300, t0, 1.6, 0.35 * v, 1800);
        noise(c, t0, 1.6, 0.12 * v, 300, 7000);
        break;
      case 'downer': osc(c, 'sawtooth', 1500, t0, 0.9, 0.5 * v, 120); break;
      case 'impact':
        osc(c, 'sine', 150, t0, 0.65, 0.95 * v, 40);
        noise(c, t0, 0.25, 0.18 * v, 40, 4000);
        break;
      case 'boom': osc(c, 'sine', 72, t0, 1.3, 0.9 * v, 30); break;
      case 'subdrop': osc(c, 'sine', 85, t0, 1.1, 0.85 * v, 30); break;
      case 'kick': osc(c, 'sine', 120, t0, 0.45, 0.85 * v, 40); break;
      case 'drumhit': osc(c, 'sine', 170, t0, 0.28, 0.75 * v, 50); noise(c, t0, 0.08, 0.2 * v, 100, 6000); break;
      case 'punch': osc(c, 'sine', 300, t0, 0.18, 0.7 * v, 60); noise(c, t0, 0.08, 0.25 * v, 200, 5000); break;
      case 'coin': osc(c, 'sine', 988, t0, 0.35, 0.6 * v); osc(c, 'sine', 1319, t0 + 0.07, 0.4, 0.6 * v); break;
      case 'cash':
        osc(c, 'sine', 1568, t0, 0.5, 0.5 * v);
        osc(c, 'sine', 2093, t0 + 0.05, 0.45, 0.4 * v);
        osc(c, 'sine', 2637, t0 + 0.1, 0.4, 0.25 * v);
        break;
      case 'ding': osc(c, 'sine', 1319, t0, 0.7, 0.55 * v); osc(c, 'sine', 2637, t0, 0.4, 0.22 * v); break;
      case 'bell': osc(c, 'sine', 880, t0, 0.95, 0.5 * v); osc(c, 'sine', 1760, t0, 0.6, 0.3 * v); osc(c, 'sine', 2640, t0, 0.4, 0.18 * v); break;
      case 'sparkle':
        osc(c, 'sine', 1760, t0, 0.4, 0.4 * v);
        osc(c, 'sine', 2217, t0 + 0.09, 0.35, 0.4 * v);
        osc(c, 'sine', 2637, t0 + 0.18, 0.3, 0.4 * v);
        osc(c, 'sine', 3520, t0 + 0.27, 0.25, 0.3 * v);
        break;
      case 'alarm': osc(c, 'square', 880, t0, 0.5, 0.35 * v); break;
      case 'shutter': noise(c, t0, 0.06, 0.8 * v, 100, 12000); noise(c, t0 + 0.05, 0.06, 0.5 * v, 100, 10000); break;
      case 'glitch': osc(c, 'square', 900, t0, 0.2, 0.3 * v, 1700); break;
      case 'zap': osc(c, 'sawtooth', 1500, t0, 0.18, 0.6 * v, 100); break;
      case 'laser': osc(c, 'sawtooth', 2300, t0, 0.3, 0.55 * v, 80); break;
      case 'heartbeat':
        osc(c, 'sine', 95, t0, 0.35, 0.7 * v, 40);
        osc(c, 'sine', 85, t0 + 0.28, 0.3, 0.55 * v, 40);
        break;
      case 'airhorn': osc(c, 'square', 440, t0, 0.7, 0.4 * v); osc(c, 'square', 660, t0, 0.7, 0.2 * v); break;
      case 'bass': osc(c, 'sine', 55, t0, 0.6, 0.7 * v); osc(c, 'sine', 110, t0, 0.5, 0.2 * v); break;
      default: return false;
    }
    return true;
  }

  /* bgm beds: schedule a loop of the pattern (simplified browser mirror) */
  var bgmNodes = {};
  function startBgm(name, volume) {
    var c = ac();
    var k = String(name).toLowerCase();
    if (bgmNodes[k]) return true;
    var master = c.createGain();
    master.gain.value = (volume == null ? 0.25 : volume);
    master.connect(c.destination);
    var timer = null;
    if (k === 'dark') {
      var beat = function () {
        var t = c.currentTime + 0.05;
        osc(c, 'sine', 95, t, 0.4, 0.5 * (volume == null ? 0.25 : volume) * 4, 40);
        noise(c, t, 0.05, 0.1 * (volume == null ? 0.25 : volume) * 4, 6000, 14000);
        if (Math.random() < 0.4) noise(c, t + 0.5, 0.15, 0.2, 200, 6000);
        osc(c, 'sine', 55, t, 0.9, 0.25 * (volume == null ? 0.25 : volume) * 4);
      };
      beat();
      timer = setInterval(beat, 1000);
    } else if (k === 'tense') {
      var beat2 = function () {
        var t = c.currentTime + 0.05;
        osc(c, 'sine', 80, t, 0.5, 0.45 * (volume == null ? 0.25 : volume) * 4, 40);
        osc(c, 'sawtooth', 110, t, 0.6, 0.15 * (volume == null ? 0.25 : volume) * 4);
        osc(c, 'sine', 440, t + 0.3, 0.3, 0.08 * (volume == null ? 0.25 : volume) * 4);
      };
      beat2();
      timer = setInterval(beat2, 1200);
    } else if (k === 'lofi') {
      var beat3 = function () {
        var t = c.currentTime + 0.05;
        osc(c, 'sine', 85, t, 0.5, 0.4 * (volume == null ? 0.25 : volume) * 4, 40);
        osc(c, 'sine', 174.6, t, 1.4, 0.16 * (volume == null ? 0.25 : volume) * 4);
        osc(c, 'sine', 220, t + 0.35, 1.0, 0.12 * (volume == null ? 0.25 : volume) * 4);
        noise(c, t, 0.4, 0.03 * (volume == null ? 0.25 : volume) * 4, 3000, 8000);
      };
      beat3();
      timer = setInterval(beat3, 1400);
    } else {
      return false;
    }
    bgmNodes[k] = { master: master, timer: timer };
    return true;
  }
  function stopBgm(name) {
    var k = String(name).toLowerCase();
    var n = bgmNodes[k];
    if (!n) return;
    if (n.timer) clearInterval(n.timer);
    try { n.master.gain.value = 0; } catch (e) {}
    delete bgmNodes[k];
  }
  function stopAll() { Object.keys(bgmNodes).forEach(stopBgm); }

  function isSynth(src) {
    return typeof src === 'string' && /^(sfx|synth|bgm):[a-z][a-z0-9-]*$/i.test(src.trim());
  }
  /* fire a synth src (returns duration or 0) */
  function fire(src, volume) {
    var m = /^(sfx|synth|bgm):([a-zA-Z][a-zA-Z0-9-]*)$/.exec(String(src).trim());
    if (!m) return 0;
    var name = m[2].toLowerCase();
    if (m[1].toLowerCase() === 'bgm') { startBgm(name, volume); return DUR[name] || 8; }
    return play(name, volume) ? (DUR[name] || 0.3) : 0;
  }
  function duration(src) {
    var m = /^(sfx|synth|bgm):([a-zA-Z][a-zA-Z0-9-]*)$/.exec(String(src).trim());
    if (!m) return 0;
    return DUR[m[2].toLowerCase()] || 0.3;
  }
  function names() { return Object.keys(DUR); }

  return { play, startBgm, stopBgm, stopAll, fire, isSynth, duration, names, DUR };
})();
