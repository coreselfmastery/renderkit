'use strict';

/**
 * scene3d.js — RenderKit WebGL archetype library (D4 compact rebuild).
 *
 * 24 keyless animated GLSL "archetypes" (docs/llms.txt S6 ids). Node side
 * exports the SCENES table, the PARAM_KEYS union, clamped defaults and a
 * STRICT validator; the page side runs the String.raw program built by
 * scene3dRuntime(), injected into the rendered page exactly like timeline.js
 * buildRuntime(). The runtime defines ONE global:
 *
 *   window.__rkScene3DTick = function (t) {...}   // t = seconds (virtual clock)
 *
 * The host clock calls it once per frame — there is NO rAF loop of its own;
 * every frame is a PURE function of t (scrub/seek/loop-safe). Per canvas
 * [data-rk-scene3d] it lazily inits once (context + program, cached), then
 * reads params from data-rk-p (JSON object of numbers) and palette from
 * data-rk-c0/c1/c2 (hex strings), draws at the canvas width/height attrs the
 * host set. Uniforms: u_time (sec, mod 3600), u_res, u_c0..u_c2 (vec3),
 * u_intensity, u_speed, u_density, u_warp + one u_<param> per archetype extra.
 * Missing WebGL / unknown scene / bad JSON = silent skip, never a crash.
 *
 * All GLSL is ES 1.00 (WebGL1): precision mediump float, attribute/varying,
 * no in/out, no derivatives, bounded loops (< 64 steps). One shared vertex
 * shader draws a fullscreen triangle; archetypes differ only by fragment
 * shader (PRELUDE + body) and parameter table.
 *
 * Track JSON (validateScene is STRICT — unknowns are errors, never ignored):
 *   { "type": "scene3d", "scene": "nebula", "start": 0, "end": 8,
 *     "params": { "speed": 0.6, "warp": 1.2, "glow": 1.5 } }
 */

/* Shared GLSL prelude concatenated into every frag: uniform decls + cheap
 * deterministic hash/value-noise/fbm + 2D rotation + palette map. Comment-
 * free and brace-exact so textual hygiene checks stay meaningful. */
const PRELUDE = [
  'precision mediump float;',
  'varying vec2 v_uv;',
  'uniform float u_time;uniform vec2 u_res;',
  'uniform vec3 u_c0;uniform vec3 u_c1;uniform vec3 u_c2;',
  'uniform float u_intensity;uniform float u_speed;uniform float u_density;uniform float u_warp;',
  'const float PI=3.14159265;',
  'float hs(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}',
  'float vn(vec2 p){vec2 i=floor(p);vec2 f=fract(p);vec2 u=f*f*(3.0-2.0*f);',
  'return mix(mix(hs(i),hs(i+vec2(1.0,0.0)),u.x),mix(hs(i+vec2(0.0,1.0)),hs(i+vec2(1.0,1.0)),u.x),u.y);}',
  'float fbm(vec2 p){float a=0.5;float s=0.0;',
  'for(int i=0;i<3;i++){s+=a*vn(p);p=p*2.03+vec2(7.7,3.1);a*=0.5;}return s;}',
  'mat2 rt2(float a){float c=cos(a);float s=sin(a);return mat2(c,-s,s,c);}',
  'vec3 pal(float x){x=clamp(x,0.0,1.0);',
  'return x<0.5?mix(u_c0,u_c2,x*2.0):mix(u_c2,u_c1,x*2.0-1.0);}'
].join('\n') + '\n';

/* Standard params every archetype accepts; ranges are enforced by
 * validateScene (author side) AND clamped in the runtime (page side). */
const STD_ORDER = ['intensity', 'speed', 'density', 'warp'];
const STD = {
  intensity: { dflt: 1, min: 0, max: 2 },   // scene vs bg contribution (1 = as authored)
  speed: { dflt: 1, min: 0, max: 3 },      // time multiplier (u_time*u_speed)
  density: { dflt: 1, min: 0, max: 2 },    // detail/repetition multiplier
  warp: { dflt: 0.5, min: 0, max: 2 }      // domain-warp distortion strength
};
/* Archetype-specific params (uploaded as u_<name> by the runtime). */
const EXTRA = {
  zoom: { dflt: 1, min: 0.25, max: 3 },
  glow: { dflt: 1, min: 0, max: 2 },
  twist: { dflt: 1, min: 0, max: 3 },
  scale: { dflt: 1, min: 0.2, max: 4 },
  amp: { dflt: 1, min: 0, max: 2.5 },
  fade: { dflt: 1, min: 0, max: 2 },
  count: { dflt: 1, min: 0.25, max: 8 },
  height: { dflt: 1, min: 0, max: 2 },
  sides: { dflt: 6, min: 3, max: 16 },
  petals: { dflt: 8, min: 3, max: 24 },
  coils: { dflt: 6, min: 1, max: 16 }
};

const SCENES = {};
{
  const mk = (id, name, extras, over, body) => {
    over = over || {};
    const params = {};
    for (const k of STD_ORDER) params[k] = Object.assign({}, STD[k], over[k] || {});
    for (const k of extras) params[k] = Object.assign({}, EXTRA[k], over[k] || {});
    for (const k of Object.keys(over)) {
      if (!params[k]) throw new Error('scene3d: override "' + k + '" is not a param of ' + id);
    }
    SCENES[id] = { name, params, frag: PRELUDE + body.replace(/^\n/, '') };
  };

  mk('orb', 'molten orb — displaced-sphere raymarch', ['zoom', 'glow'], {}, `
uniform float u_zoom;uniform float u_glow;
float om(vec3 p){
  float n=vn(p.xy*(1.2+u_density)+p.z*vec2(1.7,-1.3)+vec2(u_time*u_speed*0.35,0.0))-0.5;
  return length(p)-(0.85+u_warp*0.4*n);
}
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;uv/=u_zoom;
  float t=u_time*u_speed;
  vec3 ro=vec3(cos(t*0.4)*2.7,sin(t*0.27)*1.1,sin(t*0.4)*2.7);
  vec3 fw=normalize(-ro);
  vec3 ri=normalize(cross(vec3(0.0,1.0,0.0),fw));
  vec3 up=cross(fw,ri);
  vec3 rd=normalize(fw+uv.x*ri*1.1+uv.y*up*1.1);
  float d=0.05;float hit=-1.0;vec3 p=ro;
  for(int i=0;i<44;i++){
    p=ro+rd*d;float m=om(p);
    if(m<0.012){hit=d;break;}
    d+=m;if(d>7.0)break;
  }
  vec3 col=u_c0*(0.6+0.25*(uv.y*0.5+0.5));col+=u_c2*0.05/(0.25+dot(uv,uv)*0.7);
  if(hit>0.0){
    vec2 e=vec2(0.02,0.0);
    vec3 n=normalize(vec3(om(p+e.xyy)-om(p-e.xyy),om(p+e.yxy)-om(p-e.yxy),om(p+e.yyx)-om(p-e.yyx)));
    float li=clamp(dot(n,normalize(vec3(0.5,0.8,0.4))),0.0,1.0);
    col=mix(col,mix(u_c1,u_c2,li)*(0.3+0.85*li),0.95);
    col+=u_c2*pow(1.0-clamp(dot(n,-rd),0.0,1.0),3.0)*(0.3+u_glow*0.5);
  }
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('strata', 'sediment strata — warped contour layers', ['scale', 'fade'], {}, `
uniform float u_scale;uniform float u_fade;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  vec2 q=uv*u_scale+vec2(t*0.05,0.0);
  q+=(vec2(fbm(q*0.7+vec2(0.0,t*0.04)),fbm(q*0.7+vec2(5.2,-t*0.03)))-0.5)*u_warp*1.8;
  float f=fbm(q);
  float lv=f*(4.0+u_density*8.0)-t*0.12;
  float line=1.0-smoothstep(0.0,0.08,abs(fract(lv)-0.5));
  vec3 col=mix(u_c0*0.85,pal(f*1.2),0.3+0.4*fbm(q*2.3));
  col=mix(col,u_c2,line*0.9);
  col*=1.0-u_fade*0.25*dot(uv*0.55,uv*0.55);
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('flow', 'liquid flow — drifting sine streamlines', ['count', 'glow'], {}, `
uniform float u_count;uniform float u_glow;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  float n=clamp(2.0+floor(u_count*4.0),2.0,8.0);
  vec3 col=u_c0*(0.88+0.12*fbm(uv*1.5+vec2(t*0.03,0.0)));
  for(int i=0;i<8;i++){
    if(float(i)>=n)break;
    float fi=float(i);
    float y0=(fi/max(n-1.0,1.0)-0.5)*1.7;
    float ph=fi*1.7+t*0.9;
    float y=y0+sin(uv.x*(1.8+fi*0.3)+ph)*0.24+sin(uv.x*4.3-ph*1.4)*0.09;
    y+=(fbm(vec2(uv.x*1.7,fi*7.3+t*0.35))-0.5)*u_warp*0.9;
    float d=abs(uv.y-y);
    float ln=exp(-d*d*(90.0-40.0*fbm(vec2(uv.x*2.0,fi*3.0+t*0.2))));
    vec3 c=mix(u_c1,u_c2,0.5+0.5*sin(fi*2.2+t*0.7));
    col+=c*(ln*(0.35+u_glow*0.4)+exp(-d*d*14.0)*0.08*u_glow);
  }
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('lattice', 'crystal lattice — pulsing node grid', ['glow', 'twist'], {}, `
uniform float u_glow;uniform float u_twist;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  uv=rt2(t*0.1*u_twist)*uv*(0.55+u_density*0.55);
  uv+=(vec2(fbm(uv*1.3+vec2(t*0.05,0.0)),fbm(uv*1.3+vec2(5.0,-t*0.04)))-0.5)*u_warp*0.8;
  vec2 id=floor(uv);vec2 f=fract(uv)-0.5;
  vec2 jit=(vec2(hs(id),hs(id+7.7))-0.5)*0.44;
  float d=length(f-jit);
  float pulse=0.5+0.5*sin(t*2.0+hs(id+3.3)*6.2831);
  float node=exp(-d*d*30.0)*(0.4+0.6*pulse);
  float link=max(1.0-smoothstep(0.02,0.05,abs(f.x)),1.0-smoothstep(0.02,0.05,abs(f.y)));
  link*=0.16+0.22*hs(id+9.1)*(0.5+0.5*pulse);
  vec3 col=u_c0+u_c1*link*0.7+u_c2*node*(0.6+u_glow*0.6);
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('waveform', 'oscilloscope — stacked live traces', ['amp', 'glow'], { warp: { dflt: 0.35 } }, `
uniform float u_amp;uniform float u_glow;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  float rows=clamp(2.0+floor(u_density*3.0),1.0,6.0);
  vec3 col=u_c0*0.92;
  for(int i=0;i<6;i++){
    if(float(i)>=rows)break;
    float fi=float(i);
    float x=uv.x*(1.6+0.6*sin(t*0.21+fi*2.0));
    float y=sin(x*(2.0+fi*1.3)+t*(1.0+fi*0.3))*0.4+sin(x*(4.7+fi*0.9)-t*(1.7-fi*0.2))*0.2;
    y+=(fbm(vec2(x*1.8,t*0.5+fi*3.1))-0.5)*u_warp*1.2;
    float yc=(fi-(rows-1.0)*0.5)*(1.6/max(rows,1.0));
    float band=(uv.y-yc-y*u_amp)/(0.02+0.02*u_glow);
    vec3 c=mix(u_c1,u_c2,0.5+0.5*sin(fi*2.1+t*0.4));
    col+=c*exp(-band*band)*(0.5+0.5*fbm(vec2(x*3.0,t)));
  }
  vec2 g=abs(fract(uv*3.0)-0.5);
  col+=u_c1*0.05*(1.0-smoothstep(0.0,0.07,min(g.x,g.y)));
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('particles', 'drifting particles — parallax dot layers', ['zoom', 'glow'], {}, `
uniform float u_zoom;uniform float u_glow;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  vec3 col=u_c0*(0.9+0.2*fbm(uv*2.0+vec2(t*0.02,0.0)));
  for(int i=0;i<4;i++){
    float fi=float(i)+1.0;
    vec2 p=uv*(0.9+fi*0.45*u_density)*u_zoom;
    p+=vec2(t*0.1*fi,t*0.06*(fi*0.5-1.0));
    p+=(vec2(fbm(p*0.6+vec2(fi*7.0,0.0)),fbm(p*0.6-fi*3.0))-0.5)*u_warp;
    vec2 id=floor(p);vec2 f=fract(p)-0.5;
    vec2 jit=(vec2(hs(id+fi*13.7),hs(id-fi*4.2))-0.5)*0.8;
    float d=length(f-jit);
    float twk=0.5+0.5*sin(t*2.4+hs(id)*6.2831+fi);
    float sz=0.05/fi;
    col+=mix(u_c2,u_c1,hs(id+2.2))*exp(-d*d/(sz*sz))*twk*(0.35+u_glow*0.5);
  }
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('tunnel', 'ring tunnel — log-polar layered rings', ['zoom', 'fade'], {}, `
uniform float u_zoom;uniform float u_fade;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  float r=max(length(uv),0.03);
  float a=atan(uv.y,uv.x);
  float lz=log(r)*u_zoom;
  float z=lz*(1.5+u_density*1.5)-t*0.9;
  float ring=fract(z);
  float rd=abs(ring-0.5);
  float ns=3.0+floor(u_warp*8.0);
  float seg=floor(a/6.2831*ns);
  float sg=0.5+0.5*sin(seg*2.4+t*1.3);
  vec3 col=mix(u_c0*0.35,pal(0.2+0.6*sg),exp(-rd*7.0)*(1.0-ring));
  col+=u_c2*exp(-rd*18.0)*0.5;
  col+=u_c1*exp(-r*9.0)*0.7;
  col*=exp(-max(lz,0.0)*0.4*u_fade);
  col=mix(col,u_c0,smoothstep(1.2,2.2,r));
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('nebula', 'nebula — warped fbm gas with stars', ['scale', 'glow'], { warp: { dflt: 0.7 } }, `
uniform float u_scale;uniform float u_glow;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  vec2 q=rt2(t*0.04)*uv*u_scale;
  vec2 w=(vec2(fbm(q*0.9+vec2(0.0,t*0.06)),fbm(q*0.9+vec2(4.7,-t*0.05)))-0.5)*u_warp*2.4;
  float f=fbm((q+w)*(0.8+u_density*0.9)+vec2(t*0.03,0.0));
  vec3 col=pal(f*1.5);
  col=mix(col*col*2.0,col,0.55);
  col+=u_c2*exp(-dot(uv,uv)*1.4)*(0.25+u_glow*0.3);
  vec2 sp=uv*(40.0+40.0*u_density);
  float st=hs(floor(sp));
  col+=vec3(step(0.995,st))*(0.4+0.4*sin(t*3.0+st*40.0));
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('rings', 'radial rings — breathing concentrics', ['zoom', 'twist'], {}, `
uniform float u_zoom;uniform float u_twist;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;uv/=u_zoom;
  float t=u_time*u_speed;
  float r=length(uv);
  float a=atan(uv.y,uv.x)+sin(r*3.0-t*0.7)*u_warp*0.6+0.2*u_twist*sin(t*0.3);
  float w=r*(4.0+u_density*8.0)-t*1.4;
  float ring=sin(w)+0.4*sin(w*2.3+u_twist);
  float band=smoothstep(0.15,0.65,ring*0.5+0.5);
  vec3 col=pal(band*0.85+0.06);
  col=mix(col,u_c2,exp(-r*r*0.5)*0.3);
  col*=0.75+0.45*fbm(uv*3.0+vec2(t*0.05,0.0));
  col*=1.0-0.35*smoothstep(1.2,2.0,r);
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('terrain', 'terrain — fbm heightmap relief', ['zoom', 'height'], {}, `
uniform float u_zoom;uniform float u_height;
float th(vec2 p){
  float t=u_time*u_speed;
  vec2 q=p*u_zoom+vec2(t*0.06,t*0.03);
  q+=(vec2(fbm(q*0.4+vec2(7.0,2.0)),fbm(q*0.4+vec2(3.0,9.0)))-0.5)*u_warp*1.4;
  return (fbm(q)*2.0-0.55)*u_height;
}
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;
  vec2 q=uv*1.4;
  float h=th(q);
  vec2 e=vec2(0.06,0.0);
  float hx=th(q+e.xy)-h;
  float hy=th(q+e.yx)-h;
  vec3 n=normalize(vec3(-hx*6.0,1.0,-hy*6.0));
  float li=clamp(dot(n,normalize(vec3(0.5,0.8,0.3))),0.0,1.0);
  vec3 col=mix(u_c0*0.6,pal(clamp(h*1.4+0.15,0.0,1.0)),0.35+0.65*li);
  float line=1.0-smoothstep(0.0,0.06,abs(fract(h*(3.0+u_density*5.0))-0.5));
  col=mix(col,u_c2,line*0.55);
  col*=1.0-0.5*smoothstep(0.5,1.6,length(uv));
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('grid', 'synth grid — horizon floor, pulsing nodes', ['zoom', 'glow', 'fade'], {}, `
uniform float u_zoom;uniform float u_glow;uniform float u_fade;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  vec3 col=u_c0*0.8;
  float hz=-0.18;
  if(uv.y>hz){
    float pr=1.0/max(uv.y-hz,0.025);
    vec2 q=vec2(uv.x*pr*(0.6+u_density*0.3),pr*u_zoom-t*u_zoom*0.5);
    vec2 g=abs(fract(q)-0.5);
    float ln=1.0-smoothstep(0.0,0.045*min(pr,4.0),min(g.x,g.y));
    ln*=exp(-pr*0.05*u_fade);
    col=mix(col,u_c1*0.45,ln*0.85);
    vec2 id=floor(q);
    vec2 f=fract(q)-0.5;
    float pulse=exp(-dot(f,f)*16.0)*(0.5+0.5*sin(t*2.2+id.x*0.6+id.y*0.8));
    col+=u_c2*pulse*exp(-pr*0.06)*u_glow*0.9;
  }else{
    col=u_c0*0.55+u_c1*0.08*(1.0-smoothstep(0.0,0.3,abs(uv.y-hz)));
  }
  col+=u_c2*0.04/(0.15+dot(uv,uv));
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('helix', 'double helix — woven polar strands', ['zoom', 'coils'], {}, `
uniform float u_zoom;uniform float u_coils;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;uv/=u_zoom;
  float t=u_time*u_speed;
  float r=max(length(uv),0.06);
  float a=atan(uv.y,uv.x);
  vec3 col=u_c0*0.92;
  for(int i=0;i<2;i++){
    float fi=float(i);
    float s=sin(a*u_coils+fi*PI+(1.5*u_warp)/r-t*1.4);
    float d=abs(s)*(0.3+0.45*r);
    vec3 c=mix(u_c1,u_c2,fi);
    col+=c*(exp(-d*d*90.0)*(0.65+0.35*sin(t*1.7+r*5.0+fi))+exp(-d*d*10.0)*0.12);
  }
  col*=1.0-0.4*smoothstep(0.45,1.2,r);
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('vortex', 'vortex — swirling polar warp', ['twist', 'glow'], {}, `
uniform float u_twist;uniform float u_glow;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  float r=max(length(uv),0.05);
  float a=atan(uv.y,uv.x)+(u_twist*2.0)/r+t*0.35;
  vec2 q=vec2(cos(a),sin(a))*r;
  float f=fbm(q*(1.2+u_density*1.6)+vec2(t*0.05,0.0));
  float band=0.5+0.5*sin(r*(7.0+u_density*6.0)-t*1.8+f*3.0);
  vec3 col=pal(f*1.25)*(0.45+0.55*band);
  col+=u_c2*exp(-r*2.2)*u_glow*0.55;
  col*=1.0-smoothstep(0.25,1.6,r);
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('bloom', 'bloom — polar petal flower', ['petals', 'glow'], {}, `
uniform float u_petals;uniform float u_glow;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  float r=length(uv);
  float a=atan(uv.y,uv.x);
  float n=floor(u_petals);
  float petal=abs(cos(a*n*0.5+sin(t*0.4)*u_warp*2.0));
  float rad=0.22+0.5*pow(petal,1.6)+0.05*sin(t*0.8);
  float inside=1.0-smoothstep(rad-0.05,rad+0.05,r);
  vec3 col=mix(u_c0,mix(u_c1,u_c2,0.3+0.7*petal),inside*(0.7+0.3*sin(t+r*4.0)));
  col+=u_c2*exp(-abs(r-rad)*16.0)*u_glow*0.7;
  col+=u_c1*exp(-r*r*30.0)*u_glow*0.6;
  col*=1.0-0.45*smoothstep(0.55,1.3,r);
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('starfield', 'starfield — twinkling drift layers', ['zoom', 'fade'], { fade: { dflt: 0.5 } }, `
uniform float u_zoom;uniform float u_fade;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  vec3 col=u_c0*0.25;
  float v=t*u_zoom*0.35;
  for(int i=0;i<3;i++){
    float fi=float(i)+1.0;
    vec2 sp=uv*(0.4+fi*0.45)+vec2(fi*13.7,v*0.25*fi);
    vec2 id=floor(sp);
    vec2 f=fract(sp)-0.5;
    float h=hs(id+fi*37.1);
    float br=step(0.9,h);
    vec2 jit=(vec2(hs(id+1.3),hs(id+2.7))-0.5)*0.6;
    float d=length(f-jit);
    float tw=0.55+0.45*sin(t*3.0+h*44.0);
    col+=mix(u_c1,u_c2,h)*exp(-d*d*(26.0-fi*4.0))*br*tw*(0.35+u_fade*0.45);
  }
  col+=u_c1*0.02/(0.08+dot(uv,uv));
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('plasma', 'plasma — sine interference field', ['scale', 'twist'], {}, `
uniform float u_scale;uniform float u_twist;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  vec2 q=uv*u_scale*2.0;
  vec2 w=(vec2(fbm(q+vec2(0.0,t*0.2)),fbm(q+vec2(5.0,-t*0.15)))-0.5)*u_warp;
  float v=sin(q.x*2.4+t*1.1);
  v+=sin((q.y+w.y)*2.1-t*0.7);
  v+=sin((q.x+q.y+w.x)*2.0+t*1.3);
  v+=sin(length(q+w)*2.6-t*1.6);
  vec3 col=pal(0.5+0.5*sin(v*1.5708+u_twist));
  col*=0.8+0.3*fbm(q*2.0+vec2(t*0.1,0.0));
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('crystal', 'crystal gem — faceted octahedron raymarch', ['glow', 'twist'], {}, `
uniform float u_glow;uniform float u_twist;
float cm(vec3 p){
  float t=u_time*u_speed;
  vec3 q=p;
  q.xz=rt2(t*0.5)*q.xz;
  q.xy=rt2(q.y*u_twist*0.35)*q.xy;
  vec3 a=abs(q);
  return (a.x+a.y+a.z-1.15)*0.577;
}
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  vec3 ro=vec3(cos(t*0.3)*2.4,sin(t*0.22)*1.1,sin(t*0.3)*2.4);
  vec3 fw=normalize(-ro);
  vec3 ri=normalize(cross(vec3(0.0,1.0,0.0),fw));
  vec3 up=cross(fw,ri);
  vec3 rd=normalize(fw+uv.x*ri+uv.y*up);
  float d=0.05;float hit=-1.0;vec3 p=ro;
  for(int i=0;i<44;i++){
    p=ro+rd*d;
    float m=cm(p);
    if(m<0.01){hit=d;break;}
    d+=max(m*0.9,0.004);
    if(d>7.0)break;
  }
  vec3 col=u_c0*(0.6+0.25*(uv.y*0.5+0.5));
  col+=u_c2*0.04/(0.25+dot(uv,uv)*0.7);
  if(hit>0.0){
    vec2 e=vec2(0.012,0.0);
    vec3 n=normalize(vec3(cm(p+e.xyy)-cm(p-e.xyy),cm(p+e.yxy)-cm(p-e.yxy),cm(p+e.yyx)-cm(p-e.yyx)));
    float li=clamp(dot(n,normalize(vec3(0.4,0.9,0.3))),0.0,1.0);
    float fr=pow(1.0-clamp(dot(n,-rd),0.0,1.0),2.5);
    col=mix(col,mix(u_c1,u_c2,0.25+0.75*li)*(0.3+0.9*li),0.92);
    col+=u_c2*fr*(0.4+u_glow*0.6);
  }
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('smoke', 'smoke — rising fbm column', ['scale', 'fade'], { speed: { dflt: 0.7 } }, `
uniform float u_scale;uniform float u_fade;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  vec2 q=uv*vec2(1.4,1.0)*u_scale;
  q.y-=t*0.4;
  vec2 w=(vec2(fbm(q*1.2+vec2(0.0,t*0.1)),fbm(q*1.2+vec2(4.6,-t*0.08)))-0.5)*u_warp*1.5;
  float f=fbm(q*1.4+w+vec2(t*0.04,0.0));
  float colm=exp(-uv.x*uv.x*2.6);
  vec3 col=u_c0;
  col=mix(col,u_c1*0.75,f*f*2.2*colm);
  col+=u_c2*pow(f,3.0)*colm*(0.3+u_fade*0.4);
  col*=1.0-smoothstep(0.6,1.5,length(uv))*u_fade*0.45;
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('ocean', 'ocean — crested fbm waves', ['zoom', 'fade'], { speed: { dflt: 0.8 } }, `
uniform float u_zoom;uniform float u_fade;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  vec2 q=uv*u_zoom*vec2(1.0,1.7);
  q+=vec2(t*0.07,0.0);
  vec2 w=(vec2(fbm(q*1.1+vec2(0.0,t*0.3)),fbm(q*1.1+vec2(5.1,-t*0.25)))-0.5)*u_warp*1.2;
  float f=fbm(q*2.0+w+t*0.1);
  float crest=smoothstep(0.52,0.72,f+0.12*sin(q.y*6.0+t*1.5));
  vec3 col=mix(u_c0*0.45,mix(u_c0,u_c1,0.55),f*0.9);
  col=mix(col,u_c2,crest*(0.4+0.4*sin(t*2.0+f*9.0)));
  col+=u_c1*pow(f,2.0)*0.15;
  col*=1.0-u_fade*0.35*smoothstep(0.1,1.1,uv.y);
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('fireflies', 'fireflies — blinking wander swarm', ['zoom', 'glow'], { density: { dflt: 1.5 } }, `
uniform float u_zoom;uniform float u_glow;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  vec3 col=u_c0*(0.88+0.12*fbm(uv*2.5+vec2(t*0.02,0.0)));
  for(int i=0;i<3;i++){
    float fi=float(i)+1.0;
    vec2 p=uv*(0.9+0.5*fi*u_density)*u_zoom+vec2(fi*11.0,fi*7.0-t*0.04);
    vec2 id=floor(p);
    vec2 f=fract(p)-0.5;
    vec2 jit=(vec2(hs(id+fi*31.0),hs(id+fi*57.0))-0.5)*0.5;
    jit.x+=sin(t*(0.7+hs(id+1.1))+id.y)*0.3;
    jit.y+=cos(t*(0.9+hs(id+2.2))+id.x)*0.3;
    float blink=pow(max(sin(t*1.8+hs(id+fi)*6.2831),0.0),5.0);
    float d=length(f-jit);
    col+=u_c2*exp(-d*d*80.0)*blink*(0.5+u_glow*0.5);
    col+=u_c1*exp(-d*d*14.0)*blink*0.1*u_glow;
  }
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('ribbons', 'ribbons — glowing core+halo bands', ['amp', 'glow'], {}, `
uniform float u_amp;uniform float u_glow;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  float n=clamp(3.0+floor(u_density*4.0),3.0,8.0);
  vec3 col=u_c0*0.92;
  for(int i=0;i<8;i++){
    if(float(i)>=n)break;
    float fi=float(i);
    float y=(fi/(n-1.0)-0.5)*1.75;
    float w=sin(uv.x*2.1+t*1.1+fi*1.3)*0.32+sin(uv.x*4.7-t*0.8+fi*2.1)*0.12;
    w*=u_amp;
    w+=(fbm(vec2(uv.x*2.2,fi*5.0+t*0.3))-0.5)*u_warp*0.6;
    float d=abs(uv.y-y-w);
    vec3 c=mix(u_c1,u_c2,0.5+0.5*sin(fi*1.4+t*0.6));
    col+=c*(exp(-d*d*240.0)*1.1+exp(-d*d*22.0)*0.22)*(0.6+u_glow*0.55);
  }
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('kaleido', 'kaleidoscope — mirrored sector fold', ['sides', 'glow'], {}, `
uniform float u_sides;uniform float u_glow;
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  uv=rt2(t*0.1)*uv;
  float n=floor(u_sides);
  float a=atan(uv.y,uv.x);
  float r=length(uv);
  float seg=6.28318/max(n,3.0);
  a=mod(a,seg)*2.0/seg-1.0;
  vec2 q=vec2(abs(a),r*(1.1+u_density*0.8));
  q+=(vec2(fbm(q*1.5+t*0.2),fbm(q*1.5-t*0.15))-0.5)*u_warp*0.9;
  float f=fbm(q*2.0+vec2(t*0.12,0.0));
  vec3 col=pal(f*1.25+0.1*sin(t*0.5+r*3.0));
  col+=u_c2*smoothstep(0.62,0.9,f)*u_glow*0.45;
  col*=1.0-0.4*smoothstep(0.55,1.45,r);
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('monolith', 'monolith — slab over glowing grid floor', ['glow', 'fade'], { speed: { dflt: 0.6 } }, `
uniform float u_glow;uniform float u_fade;
float mm(vec3 p){
  vec3 q=p-vec3(0.0,1.05,0.0);
  q.xz=rt2(0.35)*q.xz;
  vec3 b=abs(q)-vec3(0.26,1.05,0.14);
  float slab=min(max(b.x,max(b.y,b.z)),0.0)+length(max(b,vec3(0.0)))-0.015;
  return min(p.y+0.02,slab);
}
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  vec3 ro=vec3(cos(t*0.25)*3.4,1.35+sin(t*0.2)*0.3,sin(t*0.25)*3.4);
  vec3 fw=normalize(vec3(0.0,0.25,0.0)-ro);
  vec3 ri=normalize(cross(vec3(0.0,1.0,0.0),fw));
  vec3 up=cross(fw,ri);
  vec3 rd=normalize(fw*1.9+uv.x*ri+uv.y*up);
  float d=0.05;float hit=-1.0;vec3 p=ro;
  for(int i=0;i<44;i++){
    p=ro+rd*d;
    float m=mm(p);
    if(m<0.01){hit=d;break;}
    d+=m;
    if(d>16.0)break;
  }
  vec3 col=u_c0*0.5+u_c1*0.04*(1.0-smoothstep(0.0,0.4,abs(uv.y+0.22)));
  if(hit>0.0){
    float fogv=exp(-hit*0.12);
    vec3 base=u_c0*0.3;
    if(p.y<0.02){
      vec2 g=abs(fract(p.xz*0.8)-0.5);
      float line=1.0-smoothstep(0.0,0.05,min(g.x,g.y));
      float pulse=0.5+0.5*sin(t*2.0+p.x*0.5+p.z*0.5);
      base=u_c1*0.12+u_c2*line*(0.35+0.65*pulse)*u_glow*0.8;
    }else{
      vec2 e=vec2(0.02,0.0);
      vec3 nrm=normalize(vec3(mm(p+e.xyy)-mm(p-e.xyy),mm(p+e.yxy)-mm(p-e.yxy),mm(p+e.yyx)-mm(p-e.yyx)));
      float li=clamp(dot(nrm,normalize(vec3(0.4,0.8,0.3))),0.0,1.0);
      base=mix(u_c0*0.25,u_c1,li*0.55);
      base+=u_c2*pow(1.0-clamp(dot(nrm,-rd),0.0,1.0),4.0)*0.35;
    }
    col=mix(col,base,fogv*(1.0-0.25*u_fade));
  }
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);

  mk('tunnelRings', 'metro tunnel — corkscrew tube, ring frames', ['glow', 'twist'], {}, `
uniform float u_glow;uniform float u_twist;
float tm(vec3 p){
  vec2 q=rt2(p.z*u_twist*0.25)*p.xy;
  vec2 h=abs(q)-vec2(1.15,0.85);
  float d=length(max(h,vec2(0.0)))+min(max(h.x,h.y),0.0);
  return d-0.18;
}
void main(){
  vec2 uv=(v_uv-0.5)*2.0;uv.x*=u_res.x/u_res.y;float t=u_time*u_speed;
  vec3 ro=vec3(sin(t*0.3)*0.25,cos(t*0.24)*0.2,-t*1.1);
  vec3 rd=normalize(vec3(uv,1.3));
  float d=0.02;float hit=-1.0;vec3 p=ro;
  for(int i=0;i<48;i++){
    p=ro+rd*d;
    float m=tm(p);
    if(m<0.01){hit=d;break;}
    d+=max(m,0.02);
    if(d>22.0)break;
  }
  vec3 col=u_c0*0.2;
  if(hit>0.0){
    float ring=fract(p.z*0.5);
    float ringG=exp(-abs(ring-0.5)*6.0);
    float pan=0.5+0.5*sin(atan(p.y,p.x)*floor(3.0+u_density*5.0)+p.z*0.7);
    float fogv=exp(-d*0.09);
    vec3 base=mix(u_c1*0.1,u_c1*0.3,pan);
    base+=u_c2*ringG*(0.4+0.6*pan)*u_glow*0.9;
    col=mix(col,base,fogv);
  }
  col=u_c0+(col-u_c0)*clamp(u_intensity,0.0,2.0);
  gl_FragColor=vec4(col,1.0);
}`);
}

/* Union of every param name any archetype accepts (standard 4 first, then
 * archetype-specific extras in first-seen order). */
const PARAM_KEYS = (() => {
  const seen = new Map();
  for (const k of STD_ORDER) seen.set(k, 1);
  for (const sc of Object.values(SCENES)) for (const k of Object.keys(sc.params)) seen.set(k, 1);
  return [...seen.keys()];
})();

/**
 * Clamped defaults for one archetype: every param key mapped to a finite
 * number inside [min, max] — callers can never hand a shader a bad value.
 * Unknown scene ids throw (strict, same as validateScene).
 */
function defaultParams(sceneId) {
  const sc = SCENES[sceneId];
  if (!sc) throw new Error('scene3d: unknown scene "' + sceneId + '" (ids: ' + Object.keys(SCENES).join('/') + ')');
  const out = {};
  for (const [k, pd] of Object.entries(sc.params)) {
    let v = pd.dflt;
    if (typeof v !== 'number' || !isFinite(v)) v = pd.min;
    out[k] = v < pd.min ? pd.min : (v > pd.max ? pd.max : v);
  }
  return out;
}

/**
 * STRICT validation of one scene3d timeline track. Returns an array of
 * human-readable error strings ([] = track is good): unknown scene id,
 * unknown param key (per-archetype — a key another archetype takes is
 * still an error here), non-number values, and out-of-range numbers.
 */
function validateScene(tr, i) {
  const errs = [];
  const where = 'scene3d[' + i + ']';
  if (!tr || typeof tr !== 'object') { errs.push(where + ': track must be an object'); return errs; }
  const id = tr.scene;
  if (typeof id !== 'string' || !id) {
    errs.push(where + ': missing "scene" id (ids: ' + Object.keys(SCENES).join('/') + ')');
    return errs;
  }
  const def = SCENES[id];
  if (!def) { errs.push(where + ': unknown scene "' + id + '" (ids: ' + Object.keys(SCENES).join('/') + ')'); return errs; }
  if (tr.params == null) return errs;
  if (typeof tr.params !== 'object' || Array.isArray(tr.params)) {
    errs.push(where + ' "' + id + '": "params" must be an object of numbers');
    return errs;
  }
  for (const k of Object.keys(tr.params)) {
    const pd = def.params[k];
    if (!pd) {
      errs.push(where + ' "' + id + '": unknown param "' + k + '" (valid: ' + Object.keys(def.params).join('/') + ')');
      continue;
    }
    const v = tr.params[k];
    if (typeof v !== 'number' || !isFinite(v)) {
      errs.push(where + ' "' + id + '": param "' + k + '" must be a finite number');
      continue;
    }
    if (v < pd.min || v > pd.max) {
      errs.push(where + ' "' + id + '": param "' + k + '" = ' + v + ' out of range [' + pd.min + '..' + pd.max + ']');
    }
  }
  return errs;
}

/**
 * The page runtime (String.raw program, timeline.js buildRuntime() style).
 * Injected into the rendered page as <script>...</script>; defines exactly
 * window.__rkScene3DTick(t). The host virtual clock calls it once per
 * frame — NO rAF loop of its own; every draw is a pure function of t, so
 * scrubbing and seeking are exact.
 *   - first tick per canvas: lazy init (getContext('webgl'), compile shared
 *     fullscreen-triangle VS + this archetype's frag, cache on the element;
 *     silent skip when WebGL is unavailable or compilation fails)
 *   - every tick: re-read data-rk-p (JSON), data-rk-c0/c1/c2 (hex), draw at
 *     the canvas width/height attributes the host set; u_time is t mod 3600
 *   - params are clamped into [min, max] — data attributes can never blow
 *     up a shader, and the fallback palette is dark-navy/ivory/gold.
 */
function scene3dRuntime() {
  const payload = {};
  for (const [id, sc] of Object.entries(SCENES)) {
    const p = {};
    for (const [k, pd] of Object.entries(sc.params)) p[k] = [pd.dflt, pd.min, pd.max];
    payload[id] = { f: sc.frag, p: p };
  }
  const json = JSON.stringify(payload).replace(/</g, '\\u003c');
  return String.raw`(function () {
  'use strict';
  var SCENES = ` + json + String.raw`;
  var VS = 'attribute vec2 p;varying vec2 v_uv;void main(){v_uv=p*0.5+0.5;gl_Position=vec4(p,0.0,1.0);}';
  var FB = [[0.04, 0.05, 0.07], [0.95, 0.94, 0.91], [0.83, 0.69, 0.22]];
  function hex(h, fb) {
    if (h == null) return fb;
    h = String(h).replace(/^#/, '');
    if (h.length === 3) h = h.charAt(0) + h.charAt(0) + h.charAt(1) + h.charAt(1) + h.charAt(2) + h.charAt(2);
    if (!/^[0-9a-fA-F]{6}$/.test(h)) return fb;
    var n = parseInt(h, 16);
    return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
  }
  function init(el) {
    var def = SCENES[String(el.dataset.rkScene3d || '').trim()];
    if (!def) return null;
    var cv = el.tagName === 'CANVAS' ? el : el.querySelector('canvas');
    if (!cv) return null;
    var gl = null;
    try { gl = cv.getContext('webgl'); } catch (e) { gl = null; }
    if (!gl) return null;
    function sh(type, src) {
      var s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null;
    }
    var vs = sh(gl.VERTEX_SHADER, VS);
    var fs = sh(gl.FRAGMENT_SHADER, def.f);
    if (!vs || !fs) return null;
    var pr = gl.createProgram();
    gl.attachShader(pr, vs);
    gl.attachShader(pr, fs);
    gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) return null;
    gl.useProgram(pr);
    var buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    var ap = gl.getAttribLocation(pr, 'p');
    if (ap >= 0) { gl.enableVertexAttribArray(ap); gl.vertexAttribPointer(ap, 2, gl.FLOAT, false, 0, 0); }
    var loc = { tt: gl.getUniformLocation(pr, 'u_time'), rs: gl.getUniformLocation(pr, 'u_res'),
      c0: gl.getUniformLocation(pr, 'u_c0'), c1: gl.getUniformLocation(pr, 'u_c1'), c2: gl.getUniformLocation(pr, 'u_c2') };
    for (var k in def.p) loc[k] = gl.getUniformLocation(pr, 'u_' + k);
    return { gl: gl, cv: cv, def: def, loc: loc };
  }
  function draw(st, t) {
    var gl = st.gl, cv = st.cv, el = st.el, w = cv.width, h = cv.height;
    if (!w || !h) return;
    var P = null;
    try { P = JSON.parse(el.dataset.rkP || 'null'); } catch (e) { P = null; }
    if (!P || typeof P !== 'object') P = {};
    var up = {};
    for (var k in st.def.p) {
      var d = st.def.p[k], v = Number(P[k]);
      up[k] = isFinite(v) ? (v < d[1] ? d[1] : (v > d[2] ? d[2] : v)) : d[0];
    }
    var c0 = hex(el.dataset.rkC0, FB[0]), c1 = hex(el.dataset.rkC1, FB[1]), c2 = hex(el.dataset.rkC2, FB[2]);
    gl.viewport(0, 0, w, h);
    gl.uniform1f(st.loc.tt, t - Math.floor(t / 3600) * 3600);
    gl.uniform2f(st.loc.rs, w, h);
    gl.uniform3f(st.loc.c0, c0[0], c0[1], c0[2]);
    gl.uniform3f(st.loc.c1, c1[0], c1[1], c1[2]);
    gl.uniform3f(st.loc.c2, c2[0], c2[1], c2[2]);
    for (var u in up) if (st.loc[u]) gl.uniform1f(st.loc[u], up[u]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  window.__rkScene3DTick = function (t) {
    t = Number(t);
    if (!isFinite(t)) t = 0;
    var els = document.querySelectorAll('[data-rk-scene3d]');
    for (var i = 0; i < els.length; i++) {
      var el = els[i], st = el.__rkS3D;
      if (st === undefined) {
        st = init(el);
        if (st) { st.el = el; el.__rkS3D = st; } else { el.__rkS3D = null; }
      }
      if (st) draw(st, t);
    }
  };
})();`;
}

module.exports = { SCENES, PARAM_KEYS, defaultParams, validateScene, scene3dRuntime, PRELUDE };
