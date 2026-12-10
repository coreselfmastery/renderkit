// RenderKit GUI configuration — deployed with the site. (v8)
//
// PRESET KEY MODE: an access token is embedded (obfuscated — never plain
// text) and injected automatically at boot (rk-boot.js). Anyone can open the
// site and hit Render with zero setup — no GitHub login, no pasting tokens,
// no Settings fiddling. The token only ever travels to api.github.com from
// the visitor's own browser (job commits + repo-storage uploads + dispatch).
// A user-entered token in Settings still overrides the preset.
//
// V6: the same key powers repo storage (uploads/ via RKStorage), the AI
// director stays keyless (Pollinations), and stock footage (wikimedia) +
// tts: voiceovers are keyless end-to-end.
// V7: graphic jobs (Design studio) + the Brand Kit + mobile-first UI.
// V8: CapCut-style canvas gizmo, 17+ sticker/graphic tracks, per-track keyframes,
//     Hormozi/karaoke viral captions, zero-queue parallel runner + live Actions HUD.
window.RK_CONFIG = {
  owner: "coreselfmastery",
  repo: "renderkit",
  branch: "main",
  version: "8",
  // obfuscated preset key — decoded at runtime by rk-boot.js (XOR + base64)
  presetKeyX: "FQJZHkFPLwIEBzpFHDE3Nis6GnMAB0QULxQEenk2NlA6OhtbHxYAFjpAZnFZbxkGdxpnTCcCEgUCOmU7Bi44Ixx6BFFREBxiOm1rHCotODIzZkQ0PFkcGQsAXg5F",
  presetKeyX2: "rk-v4-preset-relay-2026", // encoder key (keep in sync)
  // v5: optional zero-token submission relay (worker/relay.js on Cloudflare)
  // relayUrl: "https://renderkit-relay.<you>.workers.dev",
  // v6: gallery — 4 view modes + hover-autoplay; v7: real thumbnails + images
  galleryView: "shelves",
  galleryHoverPlay: true
};
