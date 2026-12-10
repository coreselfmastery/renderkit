// RenderKit GUI configuration — deployed with the site. (v4)
//
// PRESET KEY MODE: an access token is embedded (obfuscated — never plain
// text) and injected automatically at boot (rk-boot.js). Anyone can open the
// site and hit Render with zero setup — no GitHub login, no pasting tokens,
// no Settings fiddling. The token only ever travels to api.github.com from
// the visitor's own browser. A user-entered token in Settings still
// overrides the preset.
window.RK_CONFIG = {
  owner: "coreselfmastery",
  repo: "renderkit",
  branch: "main",
  // obfuscated preset key — decoded at runtime by rk-boot.js (XOR + base64)
  presetKeyX: "FQJZHkFPLwIEBzpFHDE3Nis6GnMAB0QULxQEenk2NlA6OhtbHxYAFjpAZnFZbxkGdxpnTCcCEgUCOmU7Bi44Ixx6BFFREBxiOm1rHCotODIzZkQ0PFkcGQsAXg5F",
  presetKeyX2: "rk-v4-preset-relay-2026", // encoder key (keep in sync)
  // gallery: which aspects get their own shelf on gallery.html
  galleryAspects: ["9:16", "16:9", "1:1", "4:5", "21:9", "custom"]
};
