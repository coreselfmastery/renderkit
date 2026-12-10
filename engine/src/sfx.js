'use strict';

/**
 * sfx.js — RenderKit v3 SFX library: fully synthesized, keyless, offline.
 *
 * Anywhere an audio src is accepted (audio.vo/bgm/sfx entries, audio.autoSfx.src,
 * timeline audio tracks), you can write a synth name instead of a URL:
 *
 *    "sfx:whoosh"      one-shot sound effect (see SFX_ONE_SHOTS)
 *    "sfx:tick"        …
 *    "bgm:dark"        a synthesized loopable music bed (see BGM_LOOPS)
 *
 * The engine synthesizes the file locally with ffmpeg (deterministic — same
 * output every run), writes it to the job temp dir and swaps it in as a
 * normal audio file. The GUI plays the same names via WebAudio (docs/sfx.js).
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SR = 44100;

/* ---------------------------------------------------------------------------
 * One-shot SFX recipes.
 *   expr — the aevalsrc expression (built into: aevalsrc='<expr>':d=<d>:s=SR)
 *   chain — post filters appended after aevalsrc (comma separated)
 *   noise — for anoisesrc-based recipes: {src, chain} (src already a full filter)
 * Deterministic: fixed noise seeds / random() internal state.
 * NOTE: expression commas are safe because the expr is single-quoted when built.
 * ------------------------------------------------------------------------- */
const SFX_ONE_SHOTS = {

  // ticks & clicks — word/autoSfx heroes
  tick:       { d: 0.075, expr: '0.72*sin(2*PI*1900*t)*exp(-46*t)' },
  click:      { d: 0.06,  expr: '0.65*sin(2*PI*1100*t)*exp(-60*t)' },
  pop:        { d: 0.14,  expr: '0.8*sin(2*PI*(380+240*exp(-24*t))*t)*exp(-16*t)' },
  snap:       { d: 0.09,  expr: '(0.55*(random(0)*2-1)+0.4*sin(2*PI*950*t))*exp(-38*t)' },
  blip:       { d: 0.09,  expr: '0.7*sin(2*PI*(880+660*exp(-30*t))*t)*exp(-14*t)' },
  typewriter: { d: 0.09,  expr: '(0.5*(random(0)*2-1)+0.45*sin(2*PI*1400*t))*exp(-34*t)' },
  hat:        { d: 0.07,  expr: '0.55*(random(0)*2-1)*exp(-48*t)*0.9+0.12*sin(2*PI*8000*t)*exp(-48*t)' },

  // whooshes & risers (noise-based)
  whoosh:     { d: 0.55,  noise: 'anoisesrc=color=pink:duration={D}:seed=7:s=' + SR + ':a=0.8', chain: 'highpass=f=200,lowpass=f=5200,afade=t=in:st=0:d=0.18,afade=t=out:st=0.25:d=0.30,volume=1.35' },
  whooshlong: { d: 1.25,  noise: 'anoisesrc=color=pink:duration={D}:seed=11:s=' + SR + ':a=0.8', chain: 'highpass=f=120,lowpass=f=3400,afade=t=in:st=0:d=0.45,afade=t=out:st=0.55:d=0.7,volume=1.25' },
  swoosh:     { d: 0.35,  noise: 'anoisesrc=color=white:duration={D}:seed=23:s=' + SR + ':a=0.5', chain: 'highpass=f=900,lowpass=f=9000,afade=t=in:st=0:d=0.06,afade=t=out:st=0.12:d=0.22,volume=1.5' },
  riser:      { d: 1.6,   expr: '0.55*sin(2*PI*(300*t+(1500/(2*1.6))*t*t))*min(1,t/1.6)+0.16*(random(0)*2-1)*(t/1.6)', chain: 'lowpass=f=7000,afade=t=out:st=1.45:d=0.15,volume=1.1' },
  downer:     { d: 0.9,   expr: '0.55*sin(2*PI*(1500*t-(2100/(2*0.9))*t*t))*exp(-1.2*t)', chain: 'volume=1.2' },

  // impacts & booms
  impact:     { d: 0.65,  expr: '0.9*sin(2*PI*(150/9)*(1-exp(-9*t)))*exp(-7*t)+0.18*(random(0)*2-1)*exp(-42*t)', chain: 'lowpass=f=4000' },
  boom:       { d: 1.3,   expr: '0.85*sin(2*PI*(72/5.5)*(1-exp(-5.5*t)))*exp(-2.1*t)', chain: 'lowpass=f=1200' },
  subdrop:    { d: 1.1,   expr: '0.82*sin(2*PI*(85/7)*(1-exp(-7*t)))*exp(-2.4*t)', chain: 'lowpass=f=800' },
  kick:       { d: 0.45,  expr: '0.85*sin(2*PI*(120/10)*(1-exp(-10*t)))*exp(-9*t)', chain: 'lowpass=f=2500' },
  drumhit:    { d: 0.28,  expr: '0.75*sin(2*PI*(170/11)*(1-exp(-11*t)))*exp(-12*t)+0.2*(random(0)*2-1)*exp(-50*t)' },
  punch:      { d: 0.18,  expr: '(0.7*sin(2*PI*(300/16)*(1-exp(-16*t)))+0.25*(random(0)*2-1))*exp(-18*t)' },

  // money & brights
  coin:       { d: 0.5,   expr: 'if(lt(t,0.07),0.6*sin(2*PI*988*t)*exp(-9*t),0.6*sin(2*PI*1319*(t-0.07))*exp(-7*(t-0.07)))' },
  cash:       { d: 0.8,   expr: '0.5*sin(2*PI*1568*t)*exp(-4*t)+0.4*sin(2*PI*2093*t)*exp(-5*t)+0.25*sin(2*PI*2637*t)*exp(-6*t)' },
  ding:       { d: 0.75,  expr: '0.55*sin(2*PI*1319*t)*exp(-3.5*t)+0.22*sin(2*PI*2637*t)*exp(-6*t)' },
  bell:       { d: 1.0,   expr: '0.5*sin(2*PI*880*t)*exp(-2.6*t)+0.3*sin(2*PI*1760*t)*exp(-4*t)+0.18*sin(2*PI*2640*t)*exp(-6*t)' },
  sparkle:    { d: 0.55,  expr: '0.4*sin(2*PI*1760*t)*exp(-5*t)+0.4*sin(2*PI*2217*(t-0.09))*exp(-5*(t-0.09))*gt(t,0.09)+0.4*sin(2*PI*2637*(t-0.18))*exp(-5*(t-0.18))*gt(t,0.18)+0.3*sin(2*PI*3520*(t-0.27))*exp(-4*(t-0.27))*gt(t,0.27)' },
  alarm:      { d: 0.5,   expr: '0.5*(2*gt(sin(2*PI*880*t),0)-1)*exp(-2*t)*min(1,4*t)', chain: 'lowpass=f=6000' },
  shutter:    { d: 0.14,  expr: '0.8*(random(0)*2-1)*exp(-50*t)+0.5*(random(0)*2-1)*exp(-38*max(0,t-0.05))*gt(t,0.05)' },

  // glitch / tech
  glitch:     { d: 0.2,   expr: '0.5*sin(2*PI*(900+800*sin(2*PI*37*t))*t)*exp(-7*t)*(0.6+0.4*(2*gt(sin(2*PI*110*t),0)-1))' },
  zap:        { d: 0.18,  expr: '0.7*sin(2*PI*(1500*t-(2600/(2*0.18))*t*t))*exp(-8*t)' },
  laser:      { d: 0.3,   expr: '0.6*sin(2*PI*(2300*t-(3600/(2*0.3))*t*t))*(0.55+0.45*sin(2*PI*70*t))*exp(-6*t)' },
  heartbeat:  { d: 0.75,  expr: '0.7*sin(2*PI*(95/8)*(1-exp(-8*mod(t,0.75))))*exp(-9*mod(t,0.75))+0.55*sin(2*PI*(85/8)*(1-exp(-8*mod(t-0.28,0.75))))*exp(-9*max(0,mod(t-0.28,0.75)))*gt(t,0.28)' },
  airhorn:    { d: 0.7,   expr: '0.5*(2*gt(sin(2*PI*440*t),0)-1)*min(1,20*t)*exp(-1.5*t)+0.2*(2*gt(sin(2*PI*660*t),0)-1)', chain: 'lowpass=f=8000' },
  bass:       { d: 0.6,   expr: '0.7*sin(2*PI*55*t)*exp(-2.5*t)+0.2*sin(2*PI*110*t)*exp(-3*t)' }
};

/* ---------------------------------------------------------------------------
 * Loopable BGM beds (8s loops — the engine loops them for any duration).
 * ------------------------------------------------------------------------- */
const BGM_LOOPS = {
  // 120 BPM dark trap-lite: kick every 0.5s, hats every 0.25, snare on 2/4, A-minor wobble bass
  dark: { d: 8, bpm: 120, expr:
    '0.62*sin(2*PI*(95/9)*(1-exp(-9*mod(t,0.5))))*exp(-8*mod(t,0.5))' +
    '+0.16*(random(0)*2-1)*exp(-46*mod(t,0.25))' +
    '+0.34*(random(0)*2-1)*exp(-22*mod(t+0.5,1))*gt(mod(t+0.5,1),0.5)' +
    '+0.30*sin(2*PI*(55*(1+0.06*sin(2*PI*0.25*t)))*t)*(0.55+0.45*sin(2*PI*0.5*t))' +
    '+0.10*sin(2*PI*220*t)*(0.4+0.3*sin(2*PI*0.5*t))',
    chain: 'lowpass=f=9000,volume=0.85' },

  // 100 BPM cinematic pulse: heartbeat-ish kick, tense detuned strings
  tense: { d: 8, bpm: 100, expr:
    '0.5*sin(2*PI*(80/7)*(1-exp(-7*mod(t,0.6))))*exp(-6*mod(t,0.6))' +
    '+0.28*sin(2*PI*110*t)*(0.5+0.5*sin(2*PI*0.625*t))' +
    '+0.2*sin(2*PI*(440+2*sin(2*PI*0.625*t))*t)*(0.35+0.25*sin(2*PI*0.3125*t))' +
    '+0.12*(random(0)*2-1)*exp(-60*mod(t,1))*gt(t,0.001)',
    chain: 'lowpass=f=10000,volume=0.8' },

  // 85 BPM lofi: soft kick, brushed hats, vinyl crackle, warm F-A-C pad
  lofi: { d: 8, bpm: 85, expr:
    '0.4*sin(2*PI*(85/8)*(1-exp(-8*mod(t,0.7059))))*exp(-7*mod(t,0.7059))' +
    '+0.12*(random(0)*2-1)*exp(-40*mod(t,0.3529))' +
    '+0.09*(random(0)*2-1)*(0.5+0.5*sin(2*PI*0.125*t))' +
    '+0.22*sin(2*PI*174.6*t)*(0.4+0.3*sin(2*PI*0.3529*t))' +
    '+0.18*sin(2*PI*220*t)*(0.35+0.3*sin(2*PI*0.176*t))' +
    '+0.12*sin(2*PI*261.6*t)*(0.3+0.25*sin(2*PI*0.088*t))',
    chain: 'lowpass=f=7000,volume=0.8' }
};

function listNames() {
  return { sfx: Object.keys(SFX_ONE_SHOTS), bgm: Object.keys(BGM_LOOPS) };
}

function isSynthName(src) {
  return typeof src === 'string' && /^(sfx|synth|bgm):[a-z][a-z0-9-]*$/i.test(src.trim());
}

/** Parse "sfx:whoosh" | "bgm:dark" | "synth:tick" (case-insensitive, lowercase match). */
function parseSynthName(src) {
  if (!isSynthName(src)) return null;
  const m = /^(sfx|synth|bgm):([a-zA-Z][a-zA-Z0-9-]*)$/.exec(String(src).trim());
  if (!m) return null;
  const name = m[2].toLowerCase();
  if (m[1].toLowerCase() === 'bgm') {
    if (!BGM_LOOPS[name]) return null;
    return { kind: 'bgm', name };
  }
  if (!SFX_ONE_SHOTS[name]) return null;
  return { kind: 'sfx', name };
}

function buildFilter(recipe, dur) {
  const post = (recipe.chain ? ',' + recipe.chain : '');
  if (recipe.noise) {
    return recipe.noise.replace(/\{D\}/g, String(dur)) + post;
  }
  return "aevalsrc='" + recipe.expr + "':d=" + dur + ":s=" + SR + post;
}

/** Synthesize one sound to destFile (wav 44.1k stereo). Returns meta; throws on failure. */
function synthTo(destFile, src) {
  const parsed = parseSynthName(src);
  if (!parsed) {
    throw new Error('not a synthable name: ' + src +
      ' — available sfx: ' + Object.keys(SFX_ONE_SHOTS).join(', ') +
      ' / bgm: ' + Object.keys(BGM_LOOPS).join(', '));
  }
  const recipe = parsed.kind === 'bgm' ? BGM_LOOPS[parsed.name] : SFX_ONE_SHOTS[parsed.name];
  const dur = recipe.d;
  const filter = buildFilter(recipe, dur) + ',aformat=sample_fmts=fltp:sample_rates=' + SR + ':channel_layouts=stereo';
  const args = [
    '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 'lavfi', '-i', 'anullsrc=r=' + SR + ':cl=stereo',
    '-t', String(dur),
    '-filter_complex', filter + '[a]',
    '-map', '[a]', '-c:a', 'pcm_s16le', destFile
  ];
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 60000 });
  if (r.error || r.status !== 0) {
    throw new Error('sfx synth failed (' + parsed.name + '): ' + String(r.stderr || r.error || '').slice(0, 300));
  }
  if (!fs.existsSync(destFile) || fs.statSync(destFile).size < 100) {
    throw new Error('sfx synth produced empty file: ' + parsed.name);
  }
  return { name: parsed.name, kind: parsed.kind, duration: dur, file: destFile };
}

/**
 * Walk a job and replace every synth name in known audio src fields with a
 * synthesized file. Fields: audio.vo/bgm/sfx srcs, audio.autoSfx.src,
 * timeline audio track srcs.
 */
async function expandJobSynth(job, tmpDir, log) {
  const out = { synth: [] };
  const a = job.audio || {};
  const fields = [];
  (a.vo || []).forEach((t, i) => fields.push(['audio.vo.' + i, t, 'src']));
  (a.bgm || []).forEach((t, i) => fields.push(['audio.bgm.' + i, t, 'src']));
  (a.sfx || []).forEach((t, i) => fields.push(['audio.sfx.' + i, t, 'src']));
  if (a.autoSfx && a.autoSfx.src) fields.push(['audio.autoSfx', a.autoSfx, 'src']);
  if (job.timeline && Array.isArray(job.timeline.tracks)) {
    job.timeline.tracks.forEach((tr, i) => {
      if (tr && (tr.type === 'audio' || tr.type === 'bgm' || tr.type === 'vo') && tr.src) {
        fields.push(['timeline.tracks.' + i, tr, 'src']);
      }
    });
  }
  fs.mkdirSync(tmpDir, { recursive: true });
  const cache = new Map();
  for (const entry of fields) {
    const obj = entry[1]; const key = entry[2];
    const src = obj && obj[key];
    if (!isSynthName(src)) continue;
    if (!cache.has(src)) {
      const file = path.join(tmpDir, 'sfx-' + src.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '.wav');
      const made = synthTo(file, src);
      cache.set(src, made);
      out.synth.push(made);
      log('sfx: synthesized ' + src.toLowerCase() + ' (' + made.duration + 's)');
    }
    obj[key] = cache.get(src).file;
    obj.__synth = cache.get(src).name;
  }
  return out;
}

module.exports = { SFX_ONE_SHOTS, BGM_LOOPS, listNames, isSynthName, parseSynthName, synthTo, expandJobSynth };
