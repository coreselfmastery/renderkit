/* RenderKit v7 — boot shim. MUST be loaded BEFORE app.js.
 *
 * Decodes the preset access key embedded in config.js (obfuscated, never
 * plain text) and injects it into the GUI settings store so every visitor
 * can Render with zero setup — no GitHub option, no token pasting, nothing.
 * A user-entered token (Settings) always wins over the preset.
 */
(function () {
  'use strict';
  var LS_KEY = 'renderkit.settings.v2';

  function decodePreset() {
    try {
      var cfg = window.RK_CONFIG || {};
      var x = cfg.presetKeyX, k = cfg.presetKeyX2;
      if (!x || !k) return null;
      var raw = atob(x);
      var out = '';
      for (var i = 0; i < raw.length; i++) {
        out += String.fromCharCode(raw.charCodeAt(i) ^ k.charCodeAt(i % k.length));
      }
      return /^(gh[pousr]_|github_pat_|github_oauth_)/.test(out) ? out : null;
    } catch (e) { return null; }
  }

  var preset = decodePreset();
  window.RK_PRESET_KEY_ACTIVE = !!preset;

  try {
    var s = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
    if (preset && !s.token) {
      // preset mode: no user token stored — inject the preset key for this
      // visit. app.js reads localStorage at boot and picks it up directly.
      s.token = preset;
      s.preset = true;
      localStorage.setItem(LS_KEY, JSON.stringify(s));
    }
  } catch (e) { /* private mode etc. — keyless fallback stays available */ }
})();
